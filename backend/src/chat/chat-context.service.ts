import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { money } from '../common/money';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { TeamScopeService } from '../team-activity/team-scope.service';
import { hiddenInsightKinds } from '../intelligence/insight-access';

// What the person has open while they talk to Haive — a call, one of Haive's
// findings, a deal, a customer — as a few lines for the chat agent, so "why
// did this call score so low?" or "follow up with this customer" needs no
// explaining. Built here, from records the person may open (the same rules as
// the pages themselves), never from what the browser claims: the browser only
// says which record, and a record they can't see adds nothing.

export const PAGE_CONTEXT_KINDS = ['call', 'insight', 'deal', 'customer'] as const;
export type PageContextKind = (typeof PAGE_CONTEXT_KINDS)[number];

export interface PageContext {
  kind: PageContextKind;
  id: string;
  label?: string;
}

type Doc = Record<string, any>;

/** The context the socket message carries, if it is one (sockets skip the HTTP validation). */
export function cleanPageContext(raw: unknown): PageContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!PAGE_CONTEXT_KINDS.includes(r.kind as PageContextKind) || typeof r.id !== 'string' || !r.id.trim() || r.id.length > 200) return undefined;
  const label = typeof r.label === 'string' ? r.label.trim().slice(0, 120) : undefined;
  return { kind: r.kind as PageContextKind, id: r.id.trim(), ...(label ? { label } : {}) };
}

const day = (at: Date | string | undefined, timeZone = 'Asia/Kolkata') =>
  at ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(new Date(at)) : 'unknown date';
const clip = (s: unknown, n = 220) => {
  const t = typeof s === 'string' ? s.trim() : '';
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

@Injectable()
export class ChatContextService {
  private readonly logger = new Logger(ChatContextService.name);

  constructor(
    @InjectConnection() private connection: Connection,
    private scopes: TeamScopeService,
  ) {}

  private col(name: string) {
    return this.connection.collection(name);
  }

  /** A few lines about the open record, or undefined (not found, not theirs, or anything went wrong). Never blocks the chat. */
  async describe(caller: JwtPayload, context: PageContext | undefined): Promise<string | undefined> {
    if (!context) return undefined;
    try {
      const text =
        context.kind === 'call'
          ? await this.call(caller, context.id)
          : context.kind === 'insight'
            ? await this.insight(caller, context.id)
            : context.kind === 'deal'
              ? await this.deal(caller, context.id)
              : await this.customer(caller, context);
      return text ? text.slice(0, 3800) : undefined;
    } catch (err) {
      this.logger.warn(`Page context ${context.kind} not added: ${(err as Error).message}`);
      return undefined;
    }
  }

  private async call(caller: JwtPayload, id: string): Promise<string | undefined> {
    if (!isValidObjectId(id)) return undefined;
    const s = await this.col('call_sessions').findOne(
      { _id: new Types.ObjectId(id) },
      {
        projection: {
          organizationId: 1,
          userId: 1,
          headline: 1,
          createdAt: 1,
          overallScore: 1,
          source: 1,
          summaryPoints: 1,
          'evaluation.bandLabel': 1,
          'evaluation.conclusion.verdict': 1,
          'evaluation.conclusion.strengths': 1,
          'evaluation.analysis.objections': 1,
          'evaluation.challenge.missedOpportunities': 1,
          whatToImprove: 1,
        },
      },
    );
    if (!s || !(await this.scopes.canSee(caller, s.organizationId, String(s.userId)))) return undefined;
    const { ownerName } = await this.scopes.describeOwner(s.organizationId, String(s.userId));
    const e: Doc = s.evaluation ?? {};
    const unhandled = (e.analysis?.objections ?? []).filter((o: Doc) => o.handling !== 'well').map((o: Doc) => clip(o.objection, 80));
    const missed = (e.challenge?.missedOpportunities ?? []).map((m: Doc) => clip(m.text, 100));
    const score = typeof s.overallScore === 'number' && s.overallScore > 0 ? `${Math.round(s.overallScore * 10) / 10}/10${e.bandLabel ? ` (${e.bandLabel})` : ''}` : 'not reviewed yet';
    return [
      `A call in Call Copilot (call id ${id}): "${clip(s.headline, 120) || 'Call'}", ${ownerName}'s ${s.source === 'live' ? 'live call' : 'recorded call'} on ${day(s.createdAt)}.`,
      `Score: ${score}.`,
      e.conclusion?.verdict ? `Verdict: ${clip(e.conclusion.verdict)}` : '',
      unhandled.length ? `Objections not fully handled: ${unhandled.join('; ')}.` : '',
      missed.length ? `Missed: ${missed.slice(0, 3).join('; ')}.` : '',
      (e.conclusion?.strengths ?? []).length ? `Did well: ${(e.conclusion.strengths as Doc[]).slice(0, 2).map((x) => clip(x.text, 100)).join('; ')}.` : '',
      (s.summaryPoints ?? []).length ? `What was discussed: ${(s.summaryPoints as string[]).slice(0, 3).map((p) => clip(p, 120)).join(' ')}` : '',
      'For questions about exact words in the call, the "Ask Haive" tab on this call answers from the transcript with quotes and times.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async insight(caller: JwtPayload, id: string): Promise<string | undefined> {
    if (!isValidObjectId(id)) return undefined;
    const i = await this.col('ai_insights').findOne({ _id: new Types.ObjectId(id) });
    if (!i) return undefined;
    const scope = await this.scopes.resolve(caller);
    const wholeBusiness =
      scope.team && !scope.storeId && scope.businesses.some((b) => b.id === i.organizationId) && !hiddenInsightKinds(caller).includes(i.kind);
    const aboutThem = !!i.subjectUserId && (await this.scopes.canSee(caller, i.organizationId, String(i.subjectUserId)));
    if (!wholeBusiness && !aboutThem) return undefined;
    return [
      `One of Haive's own findings (${i.status}, ${i.priority} priority, ${Math.round((i.confidence ?? 0) * 100)}% sure), at ${i.businessName}: ${i.title}`,
      `Why it matters: ${clip(i.whyItMatters, 600)}`,
      ...(i.evidence ?? []).slice(0, 6).map((e: Doc) => `- ${clip(e.label, 100)}: ${clip(e.value, 160)}`),
      `First found ${day(i.firstSeenAt)}; last confirmed ${day(i.lastSeenAt)}.${i.lastAction?.summary ? ` Action taken: ${clip(i.lastAction.summary, 160)}.` : ''}`,
      'These figures were counted from the records by a detector, not estimated.',
    ].join('\n');
  }

  private async deal(caller: JwtPayload, id: string): Promise<string | undefined> {
    if (!isValidObjectId(id)) return undefined;
    const scope = await this.scopes.resolve(caller);
    const d = await this.col('crm_deals').findOne({ _id: new Types.ObjectId(id), organizationId: { $in: scope.businesses.map((b) => b.id) } });
    if (!d) return undefined;
    const allowed = d.ownerId === caller.sub || (scope.team && (!scope.storeId || d.storeId === scope.storeId));
    if (!allowed) return undefined;
    const business = scope.businesses.find((b) => b.id === d.organizationId)!;
    const quotes = await this.col('crm_quotes')
      .find({ organizationId: d.organizationId, dealId: id }, { projection: { quoteNumber: 1, quoteName: 1, quoteAmount: 1, clientApprovalStatus: 1, createdAt: 1, clientDetails: 1 } })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    const customer = quotes.find((q) => q.clientDetails?.companyName || q.clientDetails?.contactName)?.clientDetails;
    const lastTouch = d.lastActivityAt ?? d.updatedAt;
    return [
      `A deal (deal id ${id}) at ${business.name}: "${clip(d.name, 120)}" — ${d.dealStatus}, ${money(Number(d.monetaryValue) || 0, business.currency)}.`,
      customer ? `Customer: ${clip(customer.companyName || customer.contactName, 100)}${customer.email ? ` (${customer.email})` : ''}.` : '',
      d.expectedClosingDate ? `Expected closing date: ${String(d.expectedClosingDate).slice(0, 10)}.` : 'No closing date set.',
      lastTouch ? `Last change recorded: ${day(lastTouch, business.timeZone)}.` : '',
      quotes.length
        ? `Quotations: ${quotes
            .map((q) => `${q.quoteNumber || q.quoteName || 'quote'} ${money(Number(q.quoteAmount) || 0, business.currency)} (${q.clientApprovalStatus || 'status unknown'}, ${day(q.createdAt, business.timeZone)})`)
            .join('; ')}.`
        : 'No quotations recorded for it.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async customer(caller: JwtPayload, context: PageContext): Promise<string | undefined> {
    const scope = await this.scopes.resolve(caller);
    // Customers are an owner, admin and manager page (enforced by its API too).
    if (!scope.team) return undefined;
    const lines = [`A customer record in Customers: ${context.label ?? context.id}.`];
    const email = context.id.includes('@') ? context.id.toLowerCase() : undefined;
    if (email) {
      const business = scope.businesses.find((b) => b.isCurrent) ?? scope.businesses[0];
      const quotes = await this.col('crm_quotes')
        .find({ organizationId: business.id, 'clientDetails.email': email }, { projection: { quoteNumber: 1, quoteAmount: 1, clientApprovalStatus: 1, createdAt: 1 } })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray();
      if (quotes.length)
        lines.push(
          `Recent quotations: ${quotes.map((q) => `${q.quoteNumber || 'quote'} ${money(Number(q.quoteAmount) || 0, business.currency)} (${q.clientApprovalStatus || 'unknown'}, ${day(q.createdAt, business.timeZone)})`).join('; ')}.`,
        );
    }
    return lines.join('\n');
  }
}
