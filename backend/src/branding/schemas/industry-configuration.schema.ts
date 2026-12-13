import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type IndustryConfigurationDocument = IndustryConfiguration & Document<Types.ObjectId>;

// The industry an organization works in and what it took from that industry's
// template. Templates (industry/industry-templates.ts) are starting points: every
// field here is the organization's own copy, changed freely afterwards.
@Schema({ timestamps: true, collection: 'industry_configurations' })
export class IndustryConfiguration {
  @Prop({ required: true, unique: true })
  organizationId: string;

  @Prop({ required: true })
  industryId: string;

  // Workflow template ids the organization has switched on.
  @Prop({ type: [String], default: [] })
  enabledWorkflows: string[];

  // Agent template ids the organization uses (see appliedAgentRoles for what was created).
  @Prop({ type: [String], default: [] })
  enabledAgents: string[];

  // Term key ("customer", "deal"…) → the organization's word for it.
  @Prop({ type: Object, default: {} })
  terminology: Record<string, string>;

  // KPI ids shown first on dashboards, in order.
  @Prop({ type: [String], default: [] })
  kpis: string[];

  @Prop({ type: [String], default: [] })
  reportingTemplates: string[];

  // Template agent id → the AI role (agent_roles) created from it, so applying
  // a template twice never makes duplicates.
  @Prop({ type: Object, default: {} })
  appliedAgentRoles: Record<string, string>;

  // Platform-set for regulated industries; an organization may turn it on, never off.
  @Prop({ default: false })
  humanReviewRequired: boolean;

  @Prop({ type: [String], default: [] })
  completedOnboardingSteps: string[];

  @Prop()
  updatedBy?: string;
}

export const IndustryConfigurationSchema = SchemaFactory.createForClass(IndustryConfiguration);
