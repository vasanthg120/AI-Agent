import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type TenantAiConfigurationDocument = TenantAiConfiguration & Document<Types.ObjectId>;

export const AI_TONES = ['professional', 'friendly', 'concise', 'formal', 'consultative'] as const;
export type AiTone = (typeof AI_TONES)[number];

export const AI_MODEL_TIERS = ['fast', 'standard'] as const;
export type AiModelTier = (typeof AI_MODEL_TIERS)[number];

export interface GlossaryEntry {
  term: string;
  meaning: string;
}

// How the organization's AI should sound and what it should know about the
// business. Read by python-agent (app/agent/org_context.py) on every chat turn,
// always by this organization's own id, and placed BELOW the platform's own
// instructions: nothing here can change tools, permissions, approvals or what
// data the AI may reach.
@Schema({ timestamps: true, collection: 'tenant_ai_configurations' })
export class TenantAiConfiguration {
  @Prop({ required: true, unique: true })
  organizationId: string;

  @Prop({ enum: AI_TONES, default: 'professional' })
  tone: AiTone;

  // Who the assistant presents itself as ("Aria, Acme's assistant"). Optional.
  @Prop()
  assistantName?: string;

  @Prop({ default: '' })
  instructions: string;

  @Prop({ type: [Object], default: [] })
  glossary: GlossaryEntry[];

  // Whether the industry and terminology from Industry Setup are given to the AI.
  @Prop({ default: true })
  useIndustryContext: boolean;

  // Used when the agent itself doesn't name a tier. null = the platform's routing.
  @Prop({ type: String, enum: [...AI_MODEL_TIERS, null], default: null })
  defaultModelTier: AiModelTier | null;

  // AI role slugs this organization has switched off. Enforced by python-agent.
  @Prop({ type: [String], default: [] })
  disabledAgents: string[];

  @Prop({ default: 0 })
  version: number;

  @Prop()
  updatedBy?: string;
}

export const TenantAiConfigurationSchema = SchemaFactory.createForClass(TenantAiConfiguration);
