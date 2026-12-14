import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type OrganizationDocument = Organization & Document<Types.ObjectId>;

// The tenant boundary. Every org-scoped collection (User, Store,
// IntegrationCredential, AgentRole, DailyReport, ...) carries this id and
// every service-layer query must filter on it — this is what makes the
// deployment multi-tenant rather than a single shared business.
@Schema({ timestamps: true, collection: 'organizations' })
export class Organization {
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, unique: true, index: true, lowercase: true, trim: true })
  slug: string;

  // 'archived' is how a sub-account is "deleted": sign-in stops and it no longer
  // renews or syncs, but its data stays and its Main Account can restore it.
  @Prop({ enum: ['active', 'suspended', 'archived'], default: 'active' })
  status: OrganizationStatus;

  // --- Sub-accounts ---
  // The Main Account this business belongs to. Absent means this IS a Main
  // Account — every organization that predates sub-accounts reads that way
  // with no migration, and account type is always derived from this one field
  // (see accountTypeOf) so the two can never disagree. One level only: a
  // sub-account never has sub-accounts of its own.
  @Prop({ index: true })
  parentOrganizationId?: string;

  // The sub-account's own owner login. Unset on Main Accounts, where the owner
  // is simply the user holding the 'owner' role.
  @Prop()
  ownerUserId?: string;

  // Who suspended it. A Main Account may lift its own suspension of a
  // sub-account, but never one set by the HaiVE platform admin.
  @Prop({ default: false })
  suspendedByParent: boolean;

  // --- Partners ---
  // The partner (reseller) this business belongs to commercially. Optional:
  // direct HaiVE customers have none and behave exactly as before. It is an
  // ownership relationship only — organizationId stays the tenant boundary and
  // nothing reads other tenants' data through it. Only the platform admin API
  // (partner-admin) ever writes it; a sub-account copies its Main Account's.
  @Prop({ index: true })
  partnerId?: string;

  @Prop()
  archivedAt?: Date;

  // Only sub-accounts fill these in today; the Create Sub-Account form is what
  // collects them. Kept apart from Store.timezone, which times a store's daily
  // reports — this is the business's own default.
  @Prop()
  timezone?: string;

  @Prop()
  currency?: string;

  @Prop({ type: Object, default: {} })
  profile: OrganizationProfile;

  // Tenant-level ceiling on notification delivery, not a default — the
  // effective send decision is this AND the target user's own
  // notificationPreferences (see user.schema.ts). An owner/admin can hard-
  // disable a channel org-wide (no SMTP configured, compliance, etc.)
  // regardless of individual users' own toggles; neither side alone turns
  // a channel on.
  @Prop({ type: Object, default: { emailEnabled: true, pushEnabled: true } })
  notificationPolicy: { emailEnabled: boolean; pushEnabled: boolean };

  // Voice & Accent — the organization's part of the one central voice
  // configuration (the other part is User.voicePreferences; voice/
  // voice-config.service.ts resolve() is the only place they are combined).
  // Every field is optional: an org that never touched it has {} and speaks
  // with the system default voice. Ids are plain strings here — the voice
  // catalog owns what they mean and validates them; this schema stays free of
  // any dependency on it.
  @Prop({ type: Object, default: {} })
  voiceSettings: OrganizationVoiceSettings;

  // Dynamic Recursive Multi-Agent System (python-agent/app/agent/dynamic) —
  // per-organization overrides of the platform's own env-configured ceiling
  // (DYNAMIC_AGENTS_MAX_DEPTH/_MAX_PER_REQUEST/_MAX_EXECUTION_SECONDS, see
  // python-agent/app/agent/dynamic/limits.py). An org can only ever tighten
  // these, never loosen past the platform ceiling — enforced again, as the
  // real authority, by python-agent/app/agent/dynamic/org_limits.py, not
  // just by this schema's own DTO-level bounds. {} (the default) means "use
  // the platform default unmodified."
  @Prop({ type: Object, default: {} })
  dynamicAgentsSettings: OrganizationDynamicAgentsSettings;
}

export type OrganizationStatus = 'active' | 'suspended' | 'archived';

export interface OrganizationProfile {
  businessEmail?: string;
  phoneCountryCode?: string;
  phone?: string;
  website?: string;
  address?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  // A small image as a data URL (PNG, JPEG or WebP; see sub-accounts' logo check).
  logo?: string;
}

export type AccountType = 'main' | 'sub';

export function accountTypeOf(org: { parentOrganizationId?: string }): AccountType {
  return org.parentOrganizationId ? 'sub' : 'main';
}

/** Whether a business's status stops everyone in it from signing in or using it. */
export function isOrganizationBlocked(status: OrganizationStatus | undefined): boolean {
  return status === 'suspended' || status === 'archived';
}

export interface OrganizationVoiceSettings {
  defaultVoiceId?: string;
  defaultPersonality?: string;
  // Whether members may pick their own voice. Absent = allowed; only an
  // explicit false blocks (a saved personal choice is kept, just not applied,
  // so turning this back on restores it).
  allowUserOverride?: boolean;
  updatedBy?: string;
  updatedAt?: Date;
}

export interface OrganizationDynamicAgentsSettings {
  // The per-organization rollout gate — see
  // UpdateDynamicAgentsSettingsDto's own comment: required ALONGSIDE
  // python-agent's deployment-wide DYNAMIC_AGENTS_ENABLED env flag, not
  // instead of it. Absent/false means off.
  enabled?: boolean;
  // How many levels a sub-agent may itself delegate further.
  maxDepth?: number;
  // The hard ceiling on total dynamic agents created for one request,
  // regardless of how the delegation tree branches.
  maxAgentsPerRequest?: number;
  maxExecutionSeconds?: number;
  // Phase 2.5, Sub-step C's remaining execution-limit dimensions — see
  // UpdateDynamicAgentsSettingsDto's own field comments.
  maxRetries?: number;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  maxCostPerAgentUsd?: number;
  // Specialist and capability ids turned off here (python-agent's registries).
  disabledSpecialists?: string[];
  disabledCapabilities?: string[];
  // Phase 5 workflow preferences (python-agent's app/agent/autonomy/config.py).
  workflow?: OrganizationWorkflowSettings;
  updatedBy?: string;
  updatedAt?: Date;
}

export interface OrganizationWorkflowSettings {
  // Whether approved writes (email, CRM task) may be executed. Absent = no.
  actionsEnabled?: boolean;
  historyLearning?: boolean;
  requirePlanReview?: boolean;
  retentionDays?: number;
  maxParallelSteps?: number;
  preferredSpecialists?: string[];
  // All of one workflow's runs together, in provider USD. Can only lower the platform's.
  maxCostUsd?: number;
}

export const OrganizationSchema = SchemaFactory.createForClass(Organization);
