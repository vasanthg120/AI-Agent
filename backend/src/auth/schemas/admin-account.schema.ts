import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type AdminAccountDocument = AdminAccount & Document<Types.ObjectId>;

// A fully separate credential store from User — an admin account is never a
// repurposed customer account. No organizationId, no roles array: existing
// in this collection (with active:true) IS the credential. See
// AdminJwtStrategy for how this is validated on every request.
@Schema({ timestamps: true, collection: 'platform_admins' })
export class AdminAccount {
  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  email: string;

  @Prop({ required: true })
  passwordHash: string;

  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ default: true })
  active: boolean;

  // Absent on every account created before roles existed. Those accounts
  // already had unrestricted platform access, so absent is read as
  // 'super_admin' (see adminRoleOf) — no existing admin gains or loses access.
  @Prop({ enum: ['super_admin', 'support_admin'] })
  role?: AdminRole;

  // Every admin token carries the version it was issued under (`tv`);
  // AdminJwtStrategy refuses any other. Raising it signs the account out
  // everywhere at once: logout, deactivation, a role change. Absent (accounts
  // and tokens from before this existed) reads as 0 on both sides, so no one
  // was signed out by its introduction.
  @Prop({ default: 0 })
  tokenVersion?: number;
}

export type AdminRole = 'super_admin' | 'support_admin';

export function adminRoleOf(account: { role?: AdminRole | null }): AdminRole {
  return account.role === 'support_admin' ? 'support_admin' : 'super_admin';
}

export const AdminAccountSchema = SchemaFactory.createForClass(AdminAccount);
