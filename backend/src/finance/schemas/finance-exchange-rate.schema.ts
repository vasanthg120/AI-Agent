import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type FinanceExchangeRateDocument = FinanceExchangeRate & Document<Types.ObjectId>;

// A rate the organization itself entered: 1 fromCurrency = rate toCurrency, as
// of a day, and where they got it. Finance converts with nothing else: no
// rate, no conversion.
@Schema({ timestamps: true, collection: 'finance_exchange_rates' })
export class FinanceExchangeRate {
  @Prop({ required: true })
  organizationId: string;

  @Prop({ required: true })
  fromCurrency: string;

  @Prop({ required: true })
  toCurrency: string;

  @Prop({ required: true })
  rate: number;

  // "YYYY-MM-DD"
  @Prop({ required: true })
  asOf: string;

  @Prop({ required: true })
  source: string;

  @Prop()
  enteredBy?: string;
}

export const FinanceExchangeRateSchema = SchemaFactory.createForClass(FinanceExchangeRate);
FinanceExchangeRateSchema.index({ organizationId: 1, fromCurrency: 1, toCurrency: 1, asOf: -1 }, { unique: true });
