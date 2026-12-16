import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { OrganizationsService } from '../../organizations/organizations.service';
import { isOrganizationBlocked } from '../../organizations/schemas/organization.schema';
import { UsersService } from '../../users/users.service';
import { JwtPayload } from '../jwt-payload.interface';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private usersService: UsersService,
    private organizationsService: OrganizationsService,
  ) {
    const secret = config.get<string>('jwt.secret');
    if (!secret) {
      throw new Error('JWT_SECRET is not set');
    }
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
      // Only the algorithm this app signs with (no algorithm confusion).
      algorithms: ['HS256'],
    });
  }

  // Re-reads the account on every request instead of trusting the JWT's own
  // roles/active claims, which were only ever a snapshot from login time —
  // previously a deactivated account or a just-changed role kept working
  // with its old permissions for the token's full TTL (up to a day). This
  // costs one indexed findById per request in exchange for deactivation/role
  // changes taking effect on the very next call. The session check below
  // piggybacks on this same fetch — free, since the array is already on the
  // document this call already had to load.
  async validate(payload: JwtPayload): Promise<JwtPayload> {
    if (!payload?.sub) {
      throw new UnauthorizedException();
    }
    // Special-purpose tokens (login-2FA challenge, OAuth's own `state`
    // token) must never authenticate a real request even though they carry
    // a valid `sub` — they're proof of an in-progress flow, not a session.
    if (payload.purpose) {
      throw new UnauthorizedException();
    }
    // Internal service-to-service bridge tokens (python-agent's
    // app/service_token.py::mint_service_token — used by
    // billing_client.reserve/settle/release, the CRM sync bridge, and the
    // Dynamic Executor bridge; see billing.controller.ts's own header
    // comment documenting this exact reliance) are signed with the same
    // shared JWT_SECRET but represent a trusted backend-to-backend call,
    // never a browser session — they carry no jti/session by design (there
    // is no session to revoke) and `sub` may be a real userId or the
    // literal "system", not always a resolvable User document. The
    // signature itself (only this app's own processes hold JWT_SECRET) is
    // the authorization proof here, exactly as python-agent's own
    // get_current_user() already trusts it. Without this exemption, the
    // unconditional jti check below 401s every one of these calls —
    // including every chat turn's credit reservation, since routes/chat.py
    // calls billing_client.reserve() via exactly this token shape.
    // A login session token carries a jti and a service token never does, so a
    // session can't be taken for a service call whatever its roles say.
    if (payload.roles?.includes('service') && !payload.jti) {
      return { ...payload, authMethod: 'service' };
    }
    // The actual revocation check — a session-backed token whose jti no
    // longer appears in the login's sessions array (revoked, or issued before
    // this check existed at all) is rejected here, not just when its own TTL
    // expires. For someone working in another business this also confirms
    // their member record there is still active and linked to their login.
    const session = await this.usersService.resolveSession(payload);
    if (!session) {
      throw new UnauthorizedException();
    }
    const { user, login } = session;
    // Organization-level kill switch — previously modeled on the schema
    // (Organization.status) but never actually enforced anywhere (confirmed
    // by a full search: nothing wrote 'suspended' and nothing checked it).
    // Checked here, the one place every normal customer request already
    // passes through, so a suspended org is blocked everywhere at once
    // rather than needing a guard added to each controller individually.
    // Platform admins are on a completely separate AdminJwtStrategy/
    // AdminAccount that never reaches this class, so they're never affected.
    const org = await this.organizationsService.findOrgStatus(user.organizationId);
    if (isOrganizationBlocked(org?.status)) {
      throw new UnauthorizedException();
    }
    void this.usersService.touchSessionIfStale(login._id.toString(), payload.jti!);
    return {
      sub: user._id.toString(),
      email: user.email,
      roles: user.roles,
      organizationId: user.organizationId,
      storeId: user.storeId,
      assignedAgentId: user.assignedAgentId,
      // Someone with their own permission list is held to that (ModulePermissionInterceptor);
      // older AI-role accounts to their role's features. Never both.
      permissions: user.permissions,
      features: user.permissions ? undefined : await this.usersService.resolveFeatures(user),
      department: user.department,
      voiceAccessEnabled: user.voiceAccessEnabled,
      aiAccessEnabled: user.aiAccessEnabled,
      jti: payload.jti,
      exp: payload.exp,
      isSubAccount: !!org?.parentOrganizationId,
      ...(payload.loginUserId ? { loginUserId: payload.loginUserId } : {}),
      authMethod: 'session',
    };
  }
}
