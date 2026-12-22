import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { PANTHERAS_POS_SYNC_STATE } from '../pantheras-pos-payments';

export type PantherasPosSyncStateDocument = PantherasPosSyncState & Document<Types.ObjectId>;

/** Which POS account an organization connected, and how its last sync went. Removed on disconnect. */
@Schema({ timestamps: true, collection: PANTHERAS_POS_SYNC_STATE })
export class PantherasPosSyncState {
  @Prop({ required: true, unique: true })
  organizationId: string;

  @Prop()
  tenantId?: string;

  @Prop()
  businessName?: string;

  @Prop()
  currency?: string;

  /** When the last fully successful run STARTED: the next one reads what changed since. */
  @Prop()
  lastSuccessAt?: Date;

  @Prop({ type: String, enum: ['ok', 'error'] })
  lastStatus?: 'ok' | 'error';

  @Prop()
  lastError?: string;
}

export const PantherasPosSyncStateSchema = SchemaFactory.createForClass(PantherasPosSyncState);
