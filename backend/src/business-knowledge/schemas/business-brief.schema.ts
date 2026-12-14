import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type BusinessBriefDocument = BusinessBrief & Document<Types.ObjectId>;

/** The longest brief stored and given to the AI. */
export const BUSINESS_BRIEF_MAX_CHARS = 3000;

// A short description of the business — what it sells, to whom, how it works
// and how it talks — that every AI agent of the organization receives on every
// turn (branding/ai-config/org-context.ts, fenced as tenant material). Written
// by the AI from the organization's Business Knowledge (profile, documents,
// website links) and rewritten automatically when that knowledge changes,
// unless an administrator has edited it: their text is never overwritten, it
// is only flagged `stale` until they regenerate.
@Schema({ timestamps: true, collection: 'business_briefs' })
export class BusinessBrief {
  @Prop({ required: true, unique: true })
  organizationId: string;

  @Prop({ default: '' })
  text: string;

  // Off: agents don't receive it (the knowledge stays searchable).
  @Prop({ default: true })
  enabled: boolean;

  @Prop({ enum: ['auto', 'edited'], default: 'auto' })
  source: 'auto' | 'edited';

  @Prop({ enum: ['idle', 'generating', 'failed'], default: 'idle' })
  status: 'idle' | 'generating' | 'failed';

  @Prop()
  error?: string;

  // The knowledge changed after an administrator's edit: a regenerate would differ.
  @Prop({ default: false })
  stale: boolean;

  @Prop()
  generatedAt?: Date;

  @Prop()
  editedAt?: Date;

  @Prop()
  editedBy?: string;

  // How many profile/document/link sources the current text was written from.
  @Prop({ default: 0 })
  sourceCount: number;

  updatedAt?: Date;
}

export const BusinessBriefSchema = SchemaFactory.createForClass(BusinessBrief);
