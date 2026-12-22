import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { UpsertFinanceExchangeRateDto } from './dto/finance-exchange-rate.dto';
import { FinanceExchangeRate, FinanceExchangeRateDocument } from './schemas/finance-exchange-rate.schema';

export interface UsedRate {
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  asOf: string;
  source: string;
}

/** Converts with the organization's own rates only, and remembers which it used. */
export class RateBook {
  readonly used = new Map<string, UsedRate>();
  readonly missing = new Set<string>();
  // Newest first per currency.
  private readonly byCurrency = new Map<string, UsedRate[]>();

  constructor(
    readonly toCurrency: string,
    rates: UsedRate[],
  ) {
    for (const r of [...rates].sort((a, b) => b.asOf.localeCompare(a.asOf))) {
      if (r.toCurrency !== toCurrency) continue;
      this.byCurrency.set(r.fromCurrency, [...(this.byCurrency.get(r.fromCurrency) ?? []), r]);
    }
  }

  get empty(): boolean {
    return this.byCurrency.size === 0;
  }

  /**
   * The multiplier for an amount dated `on`: the latest rate entered for that
   * day or before it. null when there is none; a later rate is not used in its
   * place, because that is not what the amount was worth.
   */
  multiplier(currency: string, on: string): number | null {
    if (currency === this.toCurrency) return 1;
    const rate = this.byCurrency.get(currency)?.find((r) => r.asOf <= on);
    if (!rate) {
      this.missing.add(currency);
      return null;
    }
    this.used.set(`${rate.fromCurrency}:${rate.asOf}`, rate);
    return rate.rate;
  }
}

@Injectable()
export class FinanceExchangeRatesService {
  constructor(@InjectModel(FinanceExchangeRate.name) private rateModel: Model<FinanceExchangeRateDocument>) {}

  list(organizationId: string): Promise<FinanceExchangeRateDocument[]> {
    return this.rateModel.find({ organizationId }).sort({ asOf: -1, fromCurrency: 1 }).limit(500).exec();
  }

  async upsert(organizationId: string, userId: string, dto: UpsertFinanceExchangeRateDto): Promise<FinanceExchangeRateDocument> {
    const { fromCurrency, toCurrency, asOf, rate, source } = dto;
    if (fromCurrency === toCurrency) throw new BadRequestException('Choose two different currencies.');
    return this.rateModel
      .findOneAndUpdate({ organizationId, fromCurrency, toCurrency, asOf }, { $set: { rate, source, enteredBy: userId } }, { upsert: true, new: true })
      .exec();
  }

  async remove(organizationId: string, id: string): Promise<void> {
    const res = isValidObjectId(id) ? await this.rateModel.deleteOne({ _id: id, organizationId }).exec() : { deletedCount: 0 };
    if (!res.deletedCount) throw new NotFoundException('Exchange rate not found');
  }

  async bookFor(organizationId: string, toCurrency: string): Promise<RateBook> {
    const rates = await this.rateModel.find({ organizationId, toCurrency }).lean().exec();
    return new RateBook(toCurrency, rates);
  }
}
