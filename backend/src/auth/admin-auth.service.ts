import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Model } from 'mongoose';
import { AdminAccount, AdminAccountDocument, AdminRole, adminRoleOf } from './schemas/admin-account.schema';

const SALT_ROUNDS = 10;

@Injectable()
export class AdminAuthService {
  constructor(
    @InjectModel(AdminAccount.name) private adminAccountModel: Model<AdminAccountDocument>,
    private jwtService: JwtService,
  ) {}

  private toPublic(account: AdminAccountDocument) {
    return { id: account._id.toString(), email: account.email, name: account.name, active: account.active, role: adminRoleOf(account) };
  }

  async login(email: string, password: string): Promise<{ accessToken: string; admin: ReturnType<AdminAuthService['toPublic']> }> {
    const account = await this.adminAccountModel.findOne({ email: email.toLowerCase().trim() }).exec();
    if (!account || !(await bcrypt.compare(password, account.passwordHash))) {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (account.active === false) {
      throw new UnauthorizedException('Account disabled');
    }
    const accessToken = this.jwtService.sign({
      sub: account._id.toString(),
      email: account.email,
      isAdminAccount: true,
    });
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
    target.role = role;
    await target.save();
    return this.toPublic(target);
  }

  async setActive(id: string, active: boolean, callerId: string) {
    if (id === callerId && !active) {
      throw new BadRequestException("Can't deactivate your own admin account.");
    }
    const updated = await this.adminAccountModel.findByIdAndUpdate(id, { $set: { active } }, { new: true }).exec();
    if (!updated) throw new NotFoundException('Admin account not found');
    return this.toPublic(updated);
  }
}
