import { Transform } from 'class-transformer';
import { IsNotEmpty, IsNumber, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

export class UpsertFinanceExchangeRateDto {
  @Transform(upper)
  @Matches(/^[A-Z]{3}$/, { message: 'fromCurrency must be a 3-letter currency code' })
  fromCurrency: string;

  @Transform(upper)
  @Matches(/^[A-Z]{3}$/, { message: 'toCurrency must be a 3-letter currency code' })
  toCurrency: string;

  @IsNumber()
  @Min(0.000001)
  @Max(1_000_000)
  rate: number;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'asOf must be YYYY-MM-DD' })
  asOf: string;

  // Where the rate came from (a bank, a central bank, an invoice): shown with every converted figure.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  source: string;
}
