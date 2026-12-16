import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { Model } from 'mongoose';
import { AdminAccount, AdminAccountDocument, AdminRole, adminRoleOf } from './schemas/admin-account.schema';

const SALT_ROUNDS = 10;
// Platform admins can reach every tenant, so their tokens live shorter than a
// customer's (JWT_EXPIRES_IN, a day by default). ADMIN_JWT_EXPIRES_IN overrides.
const DEFAULT_ADMIN_TOKEN_TTL = '8h';
// A bcrypt hash of a random value, made once: an unknown email costs the same time
// as a wrong password, so response time doesn't reveal which admin emails exist.
let timingDummyHash: string | undefined;
function dummyHash(): string {
  timingDummyHash ??= bcrypt.hashSync(randomBytes(16).toString('hex'), SALT_ROUNDS);
  return timingDummyHash;
}

@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    @InjectModel(AdminAccount.name) private adminAccountModel: Model<AdminAccountDocument>,
    private jwtService: JwtService,
    private config: ConfigService,
  ) {}

  /** ADMIN_JWT_EXPIRES_IN when it is a plain duration ("30m", "8h", "3600"), else 8h. */
  private adminTokenTtl(): string {
    const configured = String(this.config.get<string>('adminJwtExpiresIn') ?? '').trim();
    return /^\d+[smhd]?$/.test(configured) ? configured : DEFAULT_ADMIN_TOKEN_TTL;
  }

  /** Signs the account out of every device: tokens issued before now stop working. */
  async revokeAllTokens(id: string): Promise<void> {
    await this.adminAccountModel.updateOne({ _id: id }, { $inc: { tokenVersion: 1 } }).exec();
  }

  private toPublic(account: AdminAccountDocument) {
    return { id: account._id.toString(), email: account.email, name: account.name, active: account.active, role: adminRoleOf(account) };
  }

  async login(email: string, password: string): Promise<{ accessToken: string; admin: ReturnType<AdminAuthService['toPublic']> }> {
    const account = await this.adminAccountModel.findOne({ email: email.toLowerCase().trim() }).exec();
    const passwordOk = await bcrypt.compare(password, account?.passwordHash ?? dummyHash());
    if (!account || !passwordOk) {
      // Never the password or the email typed: only which kind of failure it was.
      this.logger.warn(`Platform admin sign-in failed (${account ? 'wrong password' : 'unknown account'})`);
      throw new UnauthorizedException('Invalid credentials');
    }
    if (account.active === false) {
      this.logger.warn(`Platform admin sign-in refused: account ${account._id.toString()} is disabled`);
      throw new UnauthorizedException('Account disabled');
    }
    const accessToken = this.jwtService.sign(
      {
        sub: account._id.toString(),
        email: account.email,
        isAdminAccount: true,
        tv: account.tokenVersion ?? 0,
      },
      { expiresIn: this.adminTokenTtl() },
    );
    this.logger.log(`Platform admin signed in: account ${account._id.toString()}`);
    return { accessToken, admin: this.toPublic(account) };
  }

  async list() {
    const accounts = await this.adminAccountModel.find().sort({ createdAt: -1 }).exec();
    return accounts.map((a) => this.toPublic(a));
  }

  async create(dto: { email: string; password: string; name: string; role?: AdminRole }) {
    const existing = await this.adminAccountModel.findOne({ email: dto.email.toLowerCase().trim() }).exec();
    if (existing) throw new BadRequestException(`An admin account with email "${dto.email}" already exists.`);
    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);
    const created = await this.adminAccountModel.create({ email: dto.email, passwordHash, name: dto.name, role: dto.role ?? 'super_admin' });
    return this.toPublic(created);
  }

  async setRole(id: string, role: AdminRole, callerId: string) {
    const target = await this.adminAccountModel.findById(id).exec();
    if (!target) throw new NotFoundException('Admin account not found');
    if (adminRoleOf(target) === 'super_admin' && role !== 'super_admin') {
      if (id === callerId) throw new BadRequestException("Can't remove your own Super Admin role.");
      const others = await this.adminAccountModel.find({ _id: { $ne: target._id }, active: { $ne: false } }).select({ role: 1 }).lean().exec();
      if (!others.some((a) => adminRoleOf(a) === 'super_admin')) throw new BadRequestException('At least one active Super Admin must remain.');
    }
    const changed = adminRoleOf(target) !== role;
    target.role = role;
    // A changed role signs the account out, so its new limits apply to a fresh sign-in.
    if (changed) target.tokenVersion = (target.tokenVersion ?? 0) + 1;
    await target.save();
    this.logger.log(`Platform admin role changed: account ${id} is now ${role} (by ${callerId})`);
    return this.toPublic(target);
  }

  async setActive(id: string, active: boolean, callerId: string) {
    if (id === callerId && !active) {
      throw new BadRequestException("Can't deactivate your own admin account.");
    }
    const update = active ? { $set: { active } } : { $set: { active }, $inc: { tokenVersion: 1 } };
    const updated = await this.adminAccountModel.findByIdAndUpdate(id, update, { new: true }).exec();
    if (!updated) throw new NotFoundException('Admin account not found');
    this.logger.log(`Platform admin account ${id} ${active ? 'activated' : 'deactivated'} (by ${callerId})`);
    return this.toPublic(updated);
  }
}
