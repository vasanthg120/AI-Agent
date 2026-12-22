import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';

type Doc = Record<string, unknown> & { _id: Types.ObjectId };

/** The customer a call is about, as the person picked them. */
export interface CallContextRef {
  dealId?: string;
  contactId?: string;
}

/** A picked customer that can't be used. Never answered with another customer's details instead. */
export class CallContextError extends BadRequestException {
  constructor(message: string) {
    super({ statusCode: 400, code: 'CALL_CONTEXT_INVALID', message });
  }
}

export interface CallContext {
  // What the AI is told about the customer: only records reached by id from the pick.
  text: string;
  // What to look for in Business Knowledge (what the deal is about — never a search for a customer).
  knowledgeQuery: string;
  refs: { dealId?: string; contactId?: string; accountId?: string };
  counts: { quotes: number; notes: number; calls: number; emails: number };
}

const MAX_QUOTES = 8;
const MAX_NOTES = 8;
const MAX_CALLS = 5;
const MAX_EMAILS = 5;

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v).replace(/\s+/g, ' ').trim());
const cut = (v: unknown, n: number): string => (str(v).length > n ? `${str(v).slice(0, n - 1)}…` : str(v));
const day = (v: unknown): string => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : str(v).slice(0, 10));
const line = (label: string, value: unknown): string | null => (str(value) ? `${label}: ${str(value)}` : null);

/**
 * The customer behind a live, uploaded or phone call. Everything is read by exact
 * id inside the caller's own business: the deal (or contact) picked, then only
 * records that point at it. Names are never searched, so two customers with
 * similar names can't be mixed up.
 */
@Injectable()
export class CallContextService {
  constructor(@InjectConnection() private connection: Connection) {}

  /** Throws CallContextError when the pick isn't one of this business's records. Null when nothing was picked. */
  async build(organizationId: string, userId: string, ref: CallContextRef): Promise<CallContext | null> {
    const { deal, contact, account } = await this.resolve(organizationId, ref);
    if (!deal && !contact) return null;

    const dealId = deal?._id.toString();
    const contactId = contact?._id.toString();
    const [quotes, notes, calls, emails] = await Promise.all([
      deal ? this.quotesOf(organizationId, deal) : Promise.resolve([]),
      this.find('crm_notes', { organizationId, $or: [...(dealId ? [{ dealId }] : []), ...(contactId ? [{ contactId }] : [])] }, { createdAt: -1 }, MAX_NOTES),
      // A call is private to who made it (the Call Library's rule), so only this person's earlier calls.
      this.find(
        'call_sessions',
        { organizationId, userId, status: 'ended', $or: [...(dealId ? [{ dealId }] : []), ...(contactId ? [{ contactId }] : [])] },
        { createdAt: -1 },
        MAX_CALLS,
        { headline: 1, outcome: 1, followUpActions: 1, concernsRaised: 1, createdAt: 1 },
      ),
      str(contact?.email)
        ? this.find('email_intelligence_items', { organizationId, userId, fromAddress: { $in: [str(contact!.email), str(contact!.email).toLowerCase()] } }, { receivedAt: -1 }, MAX_EMAILS, {
            subject: 1,
            bodyPreview: 1,
            receivedAt: 1,
            responseStatus: 1,
          })
        : Promise.resolve([]),
    ]);

    const contactName = str(contact?.name) || [str(contact?.firstName), str(contact?.lastName)].filter(Boolean).join(' ');
    const section = (title: string, rows: (string | null)[]): string => {
      const kept = rows.filter(Boolean);
      return kept.length ? `## ${title}\n${kept.join('\n')}` : '';
    };
    const text = [
      'This is the customer on the call, read by record id. Use only these records for facts about them.',
      section('Customer', [
        line('Contact', contactName),
        line('Company', account?.name),
        line('Email', contact?.email),
        line('Phone', contact?.phone),
        line('Industry', account?.industry),
        line('City', account?.city),
        Array.isArray(contact?.tags) ? line('Tags', (contact!.tags as unknown[]).map(str).join(', ')) : null,
      ]),
      deal
        ? section('Deal', [
            line('Name', deal.name),
            line('Status', deal.dealStatus),
            line('Stage', deal.stageId),
            line('Value', deal.monetaryValue ? String(deal.monetaryValue) : ''),
            line('Product', deal.product),
            line('Expected close', deal.expectedClosingDate),
            line('Lead source', deal.leadSource),
            line('Customer type', deal.customerType),
            line('Lost reason', deal.lostReason),
          ])
        : '',
      section(
        'Quotes',
        quotes.map((q) =>
          [
            `- ${str(q.quoteNumber) || str(q.quoteName) || 'Quote'}`,
            `${str(q.currency)} ${str(q.quoteAmount)}`.trim(),
            str(q.quoteStatus),
            str(q.clientApprovalStatus) ? `customer: ${str(q.clientApprovalStatus)}` : '',
            str(q.expirationDate) ? `expires ${day(q.expirationDate)}` : '',
            Array.isArray(q.items) && q.items.length ? `items: ${cut((q.items as Doc[]).map((i) => `${str(i.quantity)} x ${str(i.description)}`).join('; '), 240)}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      ),
      section('Notes', notes.map((n) => `- ${day(n.createdAt)}: ${cut(n.body, 300)}`)),
      section(
        'Your earlier calls with them',
        calls.map((c) => {
          const next = Array.isArray(c.followUpActions) ? (c.followUpActions as Doc[]).map((f) => str(f.text)).join('; ') : '';
          return `- ${day(c.createdAt)}: ${cut(c.headline, 200) || 'No summary'}${str(c.outcome) ? ` (${str(c.outcome).replace(/_/g, ' ')})` : ''}${next ? ` Agreed next: ${cut(next, 240)}` : ''}`;
        }),
      ),
      section('Their recent emails to you', emails.map((e) => `- ${day(e.receivedAt)}: ${cut(e.subject, 120)} — ${cut(e.bodyPreview, 240)}`)),
    ]
      .filter(Boolean)
      .join('\n\n');

    const itemNames = quotes.flatMap((q) => (Array.isArray(q.items) ? (q.items as Doc[]).map((i) => str(i.description)) : []));
    return {
      text,
      knowledgeQuery: cut([str(deal?.product), ...itemNames.slice(0, 5)].filter(Boolean).join(', '), 300) || 'products, pricing and sales process',
      refs: { dealId, contactId, accountId: account?._id.toString() },
      counts: { quotes: quotes.length, notes: notes.length, calls: calls.length, emails: emails.length },
    };
  }

  /** Checks the pick without building anything: for a recording that should be refused before it is stored. */
  async assertValid(organizationId: string, ref: CallContextRef): Promise<void> {
    await this.resolve(organizationId, ref);
  }

  private async resolve(organizationId: string, ref: CallContextRef): Promise<{ deal?: Doc; contact?: Doc; account?: Doc }> {
    // One wording whether it is missing or another business's: which of the two is nobody else's business.
    const deal = ref.dealId ? await this.byId('crm_deals', organizationId, ref.dealId, 'The selected deal could not be found in your business. Choose the customer again.') : undefined;
    const picked = ref.contactId
      ? await this.byId('crm_contacts', organizationId, ref.contactId, 'The selected contact could not be found in your business. Choose the customer again.')
      : undefined;
    if (deal && picked && str(deal.contactId) && str(deal.contactId) !== picked._id.toString() && str(deal.contactId) !== str(picked.externalId)) {
      throw new CallContextError('The selected contact doesn’t belong to the selected deal. Choose the customer again.');
    }
    const contact = picked ?? (deal ? await this.linked('crm_contacts', organizationId, deal.contactId, deal.dataSourceId) : undefined);
    const account = deal ? await this.linked('crm_accounts', organizationId, deal.accountId, deal.dataSourceId) : undefined;
    return { deal, contact, account };
  }

  private async byId(collection: string, organizationId: string, id: string, message: string): Promise<Doc> {
    const found = typeof id === 'string' && isValidObjectId(id) ? await this.connection.collection(collection).findOne({ _id: new Types.ObjectId(id), organizationId }) : null;
    if (!found) throw new CallContextError(message);
    return found as Doc;
  }

  /** A record the deal names: by HaiVE's id, or by its CRM's own id within the same connected CRM. Missing is fine — it is left out. */
  private async linked(collection: string, organizationId: string, id: unknown, dataSourceId: unknown): Promise<Doc | undefined> {
    const key = str(id);
    if (!key) return undefined;
    const found =
      (isValidObjectId(key) && key.length === 24 ? await this.connection.collection(collection).findOne({ _id: new Types.ObjectId(key), organizationId }) : null) ??
      (str(dataSourceId) ? await this.connection.collection(collection).findOne({ organizationId, dataSourceId, externalId: key }) : null);
    return (found as Doc | null) ?? undefined;
  }

  private quotesOf(organizationId: string, deal: Doc): Promise<Doc[]> {
    const or: Record<string, unknown>[] = [{ dealId: deal._id.toString() }];
    if (str(deal.externalId) && str(deal.dataSourceId)) or.push({ dealId: str(deal.externalId), dataSourceId: deal.dataSourceId });
    return this.find('crm_quotes', { organizationId, archived: { $ne: true }, $or: or }, { createdAt: -1 }, MAX_QUOTES);
  }

  private find(collection: string, filter: Record<string, unknown>, sort: Record<string, 1 | -1>, limit: number, projection?: Record<string, 1>): Promise<Doc[]> {
    return this.connection.collection(collection).find(filter, projection ? { projection } : {}).sort(sort).limit(limit).toArray() as Promise<Doc[]>;
  }
}
