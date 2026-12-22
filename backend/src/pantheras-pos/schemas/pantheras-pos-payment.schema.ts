import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { PANTHERAS_POS_PAYMENTS } from '../pantheras-pos-payments';

export type PantherasPosPaymentDocument = PantherasPosPayment & Document<Types.ObjectId>;

/** Money the POS says was received on one quotation. Always rewritten from what the POS last stated, never added to. */
@Schema({ timestamps: true, collection: PANTHERAS_POS_PAYMENTS })
export class PantherasPosPayment {
  @Prop({ required: true })
  organizationId: string;

  /** The POS's quotation id. */
  @Prop({ required: true })
  providerPaymentId: string;

  @Prop({ required: true })
  quotationNumber: string;

  @Prop()
  customerName?: string;

  @Prop()
  matchedEmailKey?: string;

  @Prop()
  matchedPhoneKey?: string;

  /** Minor units. */
  @Prop({ required: true })
  amount: number;

  @Prop()
  quotationTotal?: number;

  @Prop({ default: 0 })
  refundedAmount: number;

  @Prop({ required: true })
  currency: string;

  /** 'cancelled': the POS no longer reports any money received on this quotation. */
  @Prop({ required: true, enum: ['completed', 'refunded', 'cancelled'] })
  paymentStatus: 'completed' | 'refunded' | 'cancelled';

  @Prop()
  paymentMethodType?: string;

  @Prop({ required: true })
  paymentDate: Date;

  @Prop({ required: true })
  lastSyncedAt: Date;
}

export const PantherasPosPaymentSchema = SchemaFactory.createForClass(PantherasPosPayment);
PantherasPosPaymentSchema.index({ organizationId: 1, providerPaymentId: 1 }, { unique: true });
PantherasPosPaymentSchema.index({ organizationId: 1, paymentDate: -1 });
