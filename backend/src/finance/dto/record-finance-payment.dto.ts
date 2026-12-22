import { IsIn, IsNumber, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { PAYMENT_METHODS } from './finance-filter-query.dto';

// Writes down a payment that was made or a credit the vendor gave, or takes
// back an entry recorded by mistake. It never moves money.
export class RecordFinancePaymentDto {
  @IsIn(['payment', 'credit', 'reversal'])
  kind: 'payment' | 'credit' | 'reversal';

  // Not used for a reversal, which always takes back the whole entry.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'paidOn must be YYYY-MM-DD' })
  paidOn?: string;

  @IsOptional()
  @IsIn(PAYMENT_METHODS)
  method?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  reversesPaymentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  idempotencyKey?: string;
}
