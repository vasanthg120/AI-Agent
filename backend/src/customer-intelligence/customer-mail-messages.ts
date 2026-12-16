// Gmail message METADATA → the customer mail record Customer Intelligence reads (collection `customer_mail_messages`).
// Pure: no I/O. Only headers are read (Gmail's format=metadata): no message body, snippet or attachment content is
// requested or stored. A message is kept only when the other party is a known customer address of the organization.

import { emailKey } from './customer-matching';

export const CUSTOMER_MAIL = 'customer_mail_messages';

export interface CustomerMailRecord {
  organizationId: string;
  userId: string;
  provider: 'gmail' | 'zoho';
  mailboxEmail: string;
  externalMessageId: string;
  threadId?: string;
  internetMessageId?: string;
  inReplyTo?: string;
  references?: string[];
  direction: 'received' | 'sent';
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  /** The customer addresses involved (the other party), as emailKey()s. */
  customerAddresses: string[];
  subject: string;
  at: Date;
}

type Header = { name?: string; value?: string };

/** "Ravi <ravi@x.in>, b@y.com" → ["ravi@x.in", "b@y.com"] (email keys). Quoted commas in names are handled. */
export function addressesIn(value: string | undefined): string[] {
  if (!value) return [];
  const found = value.match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  return [...new Set(found.map((a) => emailKey(a)).filter(Boolean))];
}

/**
 * One Gmail message (users.messages.get, format=metadata) → a record, or null when it does not involve a known customer
 * (or is a draft / chat / spam / trash). Direction: SENT label, or the mailbox itself as the sender.
 */
export function gmailMessageRecord(
  input: { organizationId: string; userId: string; mailboxEmail: string; customerKeys: Set<string> },
  message: { id?: string; threadId?: string; labelIds?: string[]; internalDate?: string; payload?: { headers?: Header[] } },
): CustomerMailRecord | null {
  const id = message.id;
  const labels = message.labelIds ?? [];
  if (!id || labels.some((l) => l === 'DRAFT' || l === 'SPAM' || l === 'TRASH' || l === 'CHAT')) return null;
  const header = (name: string) => (message.payload?.headers ?? []).find((h) => (h.name ?? '').toLowerCase() === name.toLowerCase())?.value?.trim();
  const mailbox = emailKey(input.mailboxEmail);
  const from = addressesIn(header('From'))[0] ?? '';
  const to = addressesIn(header('To'));
  const cc = addressesIn(header('Cc'));
  const sent = labels.includes('SENT') || (!!from && from === mailbox);
  const others = (sent ? [...to, ...cc] : [from]).filter((a) => a && a !== mailbox);
  const customerAddresses = others.filter((a) => input.customerKeys.has(a));
  if (customerAddresses.length === 0) return null;
  const ms = Number(message.internalDate);
  const at = Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date(header('Date') ?? '');
  if (Number.isNaN(at.getTime())) return null;
  const refs = (header('References') ?? '').split(/\s+/).filter((r) => /^<.+>$/.test(r));
  return {
    organizationId: input.organizationId,
    userId: input.userId,
    provider: 'gmail',
    mailboxEmail: mailbox,
    externalMessageId: id,
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(header('Message-ID') ? { internetMessageId: header('Message-ID') } : {}),
    ...(header('In-Reply-To') ? { inReplyTo: header('In-Reply-To') } : {}),
    ...(refs.length ? { references: refs.slice(-20) } : {}),
    direction: sent ? 'sent' : 'received',
    fromAddress: from,
    toAddresses: to,
    ccAddresses: cc,
    customerAddresses,
    subject: (header('Subject') ?? '').slice(0, 500),
    at,
  };
}

/** A received message is unanswered when no message of ours in the same thread comes after it. */
export function answeredAt(received: { threadId?: string; at: Date }, sent: { threadId?: string; at: Date }[]): Date | undefined {
  if (!received.threadId) return undefined;
  const replies = sent.filter((s) => s.threadId === received.threadId && s.at.getTime() > received.at.getTime()).map((s) => s.at.getTime());
  return replies.length ? new Date(Math.min(...replies)) : undefined;
}

/** One row of Zoho Mail's messages/view list (headers only — the list's `summary` snippet is deliberately ignored). */
export interface ZohoListMessage {
  messageId?: string | number;
  threadId?: string | number;
  fromAddress?: string;
  sender?: string;
  toAddress?: string;
  ccAddress?: string;
  subject?: string;
  receivedTime?: string | number;
  sentDateTime?: string | number;
}

/**
 * One Zoho Mail list row → the same customer mail record Gmail produces (provider 'zoho'), or null when it does not
 * involve a known customer. The folder the row was listed from decides the direction (Zoho's list has no label set).
 */
export function zohoMessageRecord(
  input: { organizationId: string; userId: string; mailboxEmail: string; customerKeys: Set<string>; direction: 'received' | 'sent' },
  message: ZohoListMessage,
): CustomerMailRecord | null {
  if (message.messageId === undefined || message.messageId === null || `${message.messageId}` === '') return null;
  const mailbox = emailKey(input.mailboxEmail);
  const from = addressesIn(message.fromAddress)[0] ?? '';
  const to = addressesIn(message.toAddress);
  const cc = addressesIn(message.ccAddress);
  const sent = input.direction === 'sent';
  const others = (sent ? [...to, ...cc] : [from]).filter((a) => a && a !== mailbox);
  const customerAddresses = others.filter((a) => input.customerKeys.has(a));
  if (customerAddresses.length === 0) return null;
  const ms = Number(sent ? (message.sentDateTime ?? message.receivedTime) : (message.receivedTime ?? message.sentDateTime));
  const at = new Date(ms);
  if (!Number.isFinite(ms) || ms <= 0 || Number.isNaN(at.getTime())) return null;
  return {
    organizationId: input.organizationId,
    userId: input.userId,
    provider: 'zoho',
    mailboxEmail: mailbox,
    externalMessageId: `${message.messageId}`,
    ...(message.threadId !== undefined && `${message.threadId}` ? { threadId: `${message.threadId}` } : {}),
    direction: input.direction,
    fromAddress: from,
    toAddresses: to,
    ccAddresses: cc,
    customerAddresses,
    subject: (message.subject ?? '').replace(/&amp;/g, '&').slice(0, 500),
    at,
  };
}
