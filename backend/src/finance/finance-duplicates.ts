import { Model } from 'mongoose';
import { findDuplicates } from './finance-calculations';
import { FinanceDocument, FinanceDocumentDocument } from './schemas/finance-document.schema';

const FIELDS = ['vendorName', 'invoiceNumber', 'originalFilename', 'paymentAmount', 'documentKind', 'duplicateDismissed', 'createdAt'] as const;

/**
 * Every repeat in the organization → the upload it repeats. Always worked out
 * over all its documents, never from a stored flag: a repeat is one even when
 * the original is outside the filters in use, and stops being one when the
 * original is deleted or cancelled.
 */
export async function financeDuplicates(model: Model<FinanceDocumentDocument>, organizationId: string): Promise<Map<string, string>> {
  const docs = await model
    .find({ organizationId, paymentStatus: { $ne: 'cancelled' }, $or: [{ extractionStatus: 'completed' }, { reviewStatus: 'reviewed' }] })
    .select([...FIELDS])
    .lean<(Pick<FinanceDocument, Exclude<(typeof FIELDS)[number], 'createdAt'>> & { _id: { toString(): string }; createdAt?: Date })[]>()
    .exec();
  return findDuplicates(docs.map((d) => ({ ...d, id: d._id.toString() })));
}
