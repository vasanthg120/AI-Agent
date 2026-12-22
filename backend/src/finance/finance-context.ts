import { Connection, Types } from 'mongoose';
import { businessDayOf, validTimeZone } from '../common/business-day';

export interface FinanceContext {
  timeZone: string;
  /** The organization's own calendar day, which is what "overdue" and "due today" are measured against. */
  today: string;
  /** Organization.currency; INR when the organization hasn't chosen one (the product's existing default). */
  reportingCurrency: string;
}

export async function financeContext(db: Pick<Connection, 'collection'> | undefined, organizationId: string, now = new Date()): Promise<FinanceContext> {
  const org =
    db?.collection && Types.ObjectId.isValid(organizationId)
      ? await db.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { timezone: 1, currency: 1 } })
      : null;
  const timeZone = validTimeZone(typeof org?.timezone === 'string' ? org.timezone : undefined);
  const currency = typeof org?.currency === 'string' && org.currency.trim() ? org.currency.trim().toUpperCase() : 'INR';
  return { timeZone, today: businessDayOf(timeZone, now), reportingCurrency: currency };
}
