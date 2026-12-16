import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EMAIL_BRAND_RESOLVER, EmailBrand, EmailBrandResolver, HAIVE_EMAIL_BRAND, isHaiveBrand } from './email-brand';
import { dailyReportEmail, notificationEmail, passwordResetOtp, twoFactorEnabledEmail, verifyEmailOtp, welcomeEmail, invitationEmail } from './templates';
import type { DailyReportEmailTask, EmailContent } from './templates';

/** Whether an email left HaiVE: accepted by the mail server, or why not, in
 * words an administrator can act on (shown where the email was asked for). */
export type MailDelivery = { sent: true } | { sent: false; problem: string };

// A send someone is waiting on (an invitation) must not hang on a mail server
// that doesn't answer: give up and say so instead.
const SMTP_TIMEOUTS = { connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

type SenderHeaders = Pick<nodemailer.SendMailOptions, 'from' | 'replyTo'>;

/** The bare address out of MAIL_FROM ("HaiVE <no-reply@x.com>" or "no-reply@x.com"). */
export function senderAddress(from: string): string | undefined {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  const address = angle ? angle[1] : from.trim();
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(address) ? address : undefined;
}

// Fire-and-forget by design, same fail-open shape as RedisCacheService
// (see common/redis/redis-cache.service.ts): an unreachable/misconfigured
// SMTP server must never block or fail a request that merely triggers an
// email as a side effect (register, forgot-password, etc). Callers should
// not await these for anything response-critical.
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: nodemailer.Transporter | null;
  private readonly from: string;
  // Where the buttons in the emails lead (see config's mail.appUrl).
  private readonly appUrl: string;

  constructor(
    private config: ConfigService,
    // Provided by the branding module; without it (tests, or the module not
    // loaded) every email is HaiVE's own.
    @Optional() @Inject(EMAIL_BRAND_RESOLVER) private readonly brands?: EmailBrandResolver,
  ) {
    const host = this.config.get<string>('mail.host');
    this.from = this.config.get<string>('mail.from') ?? '';
    this.appUrl = this.config.get<string>('mail.appUrl') ?? '';

    if (!host) {
      this.logger.warn('SMTP_HOST not set — outgoing email is disabled (calls will be logged and skipped).');
      this.transporter = null;
      return;
    }

    const port = this.config.get<number>('mail.port') ?? 587;
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user: this.config.get<string>('mail.user'),
        pass: this.config.get<string>('mail.password'),
      },
      ...SMTP_TIMEOUTS,
    });
  }

  // Every email goes out with its plain-text version alongside the HTML.
  // Fire-and-forget callers: the outcome is only logged.
  private async send(to: string, content: EmailContent, brand?: EmailBrand): Promise<void> {
    await this.deliver(to, content, brand);
  }

  /** How an organization's emails look, as published. Never fails a send: HaiVE's own look instead. */
  private async brandFor(organizationId?: string | null): Promise<EmailBrand> {
    if (!organizationId || !this.brands) return HAIVE_EMAIL_BRAND;
    try {
      return await this.brands.emailBrand(organizationId);
    } catch (err) {
      this.logger.warn(`Email branding unavailable for org ${organizationId}, sending unbranded: ${(err as Error).message}`);
      return HAIVE_EMAIL_BRAND;
    }
  }

  /** From and Reply-To. The address is always MAIL_FROM's (the verified sender); a brand only changes the display name. */
  private senderHeaders(brand?: EmailBrand): SenderHeaders {
    if (!brand || isHaiveBrand(brand)) return { from: this.from };
    const address = senderAddress(this.from);
    const headers: SenderHeaders = { from: brand.senderName && address ? { name: brand.senderName, address } : this.from };
    if (brand.replyTo) headers.replyTo = brand.replyTo;
    return headers;
  }

  /** Sends one email and says what happened — never throws. Logged either way:
   * "accepted by SMTP server" means it left HaiVE (spam folders are then the
   * receiving side's business); anything else says why it didn't. */
  private async deliver(to: string, { subject, html, text }: EmailContent, brand?: EmailBrand, replyTo?: string): Promise<MailDelivery> {
    if (!this.transporter) {
      this.logger.warn(`Email suppressed (SMTP not configured): "${subject}" -> ${to}`);
      return { sent: false, problem: 'Email isn’t set up on this server (no SMTP_HOST), so nothing was sent.' };
    }
    try {
      const headers = this.senderHeaders(brand);
      if (replyTo) headers.replyTo = replyTo;
      const info = await this.transporter.sendMail({ ...headers, to, subject, html, text });
      this.logger.log(`Email "${subject}" -> ${to} accepted by SMTP server (${info.response})`);
      return { sent: true };
    } catch (err) {
      this.logger.error(`Failed to send email "${subject}" to ${to}: ${(err as Error).message}`);
      return { sent: false, problem: describeSmtpFailure(err, to) };
    }
  }

  /** Sends already-built content over the configured SMTP and says what happened (never throws). The fallback channel for work-automation EOD reports. */
  sendContent(to: string, content: EmailContent): Promise<MailDelivery> {
    return this.deliver(to, content);
  }

  /** An email to HaiVE's own team (a website enquiry) that a reply answers straight to the person who wrote in. Never throws. */
  sendInternalNotice(to: string, content: EmailContent, replyTo?: string): Promise<MailDelivery> {
    return this.deliver(to, content, undefined, replyTo);
  }

  sendWelcomeEmail(to: string, name: string): Promise<void> {
    return this.send(to, welcomeEmail(name, this.appUrl));
  }

  /** Where an invitation's link leads. Uses the app address as configured, even
   * localhost: unlike a convenience link in a welcome email, an invitation can't be
   * completed without it, and in development localhost is the right address.
   * With an organization, its working custom domain when it has one. */
  async invitationLink(token: string, organizationId?: string | null): Promise<string | undefined> {
    const brand = await this.brandFor(organizationId);
    return this.linkFor(token, brand);
  }

  private linkFor(token: string, brand: EmailBrand): string | undefined {
    const base = (brand.appUrl ?? this.appUrl).trim().replace(/\/+$/, '');
    return base ? `${base}/activate?token=${encodeURIComponent(token)}` : undefined;
  }

  /** Awaited by whoever invites (they are told whether it went — see invitations.service.ts). */
  async sendInvitationEmail(to: string, name: string, businessName: string, token: string, organizationId?: string | null): Promise<MailDelivery> {
    const brand = await this.brandFor(organizationId);
    return this.deliver(to, invitationEmail(name, businessName, this.linkFor(token, brand), brand), brand);
  }

  async sendVerificationOtp(to: string, code: string, organizationId?: string | null): Promise<void> {
    const brand = await this.brandFor(organizationId);
    return this.send(to, verifyEmailOtp(code, brand), brand);
  }

  async sendPasswordResetOtp(to: string, code: string, organizationId?: string | null): Promise<void> {
    const brand = await this.brandFor(organizationId);
    return this.send(to, passwordResetOtp(code, brand), brand);
  }

  // Real delivery for the "Email" notification channel — see
  // NotificationsService.dispatchExternalChannels, the single place this is
  // called from (checked against the target user's own preference and their
  // org's notificationPolicy ceiling first).
  async sendNotificationEmail(to: string, title: string, description: string, organizationId?: string | null): Promise<void> {
    const brand = await this.brandFor(organizationId);
    return this.send(to, notificationEmail(title, description, this.appUrl, brand), brand);
  }

  async sendTwoFactorEnabledEmail(to: string, organizationId?: string | null): Promise<void> {
    const brand = await this.brandFor(organizationId);
    return this.send(to, twoFactorEnabledEmail(this.appUrl, brand), brand);
  }

  // Unlike every sendXxx above (fire-and-forget, Promise<void>), the caller
  // here (store-settings.service.ts) needs to know whether the send actually
  // succeeded so it can set DailyReport.emailStatus correctly — hence a
  // separate boolean-returning method rather than changing the shared,
  // already-fire-and-forget send()'s contract for its 5 existing callers.
  async sendDailyReportEmail(
    to: string,
    storeName: string,
    reportType: 'morning' | 'eod',
    date: string,
    tasks: DailyReportEmailTask[],
    summary: string,
    organizationId?: string | null,
  ): Promise<boolean> {
    const brand = await this.brandFor(organizationId);
    const { subject, html, text } = dailyReportEmail(storeName, reportType, date, tasks, summary, this.appUrl, brand);
    if (!this.transporter) {
      this.logger.warn(`Email suppressed (SMTP not configured): "${subject}" -> ${to}`);
      return false;
    }
    try {
      const info = await this.transporter.sendMail({ ...this.senderHeaders(brand), to, subject, html, text });
      this.logger.log(`Email "${subject}" -> ${to} accepted by SMTP server (${info.response})`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send email "${subject}" to ${to}: ${(err as Error).message}`);
      return false;
    }
  }

  // SalesBoard's "Send" record action (quotes.service.ts's sendQuote, via
  // quote-documents.service.ts) — the one caller that needs a real file
  // attached, so it's its own method rather than extending the shared,
  // attachment-less send() above. Same boolean-returning contract as
  // sendDailyReportEmail just above, for the same reason: the caller needs
  // to know whether this specific send actually went out before it updates
  // quoteStatus.
  /** A document (quote, proof) an organization sends its own client: from its brand's sender name and reply-to when it has one. */
  async sendDocumentEmail(
    to: string,
    { subject, html, text, attachment }: { subject: string; html: string; text: string; attachment: { filename: string; content: Buffer } },
    organizationId?: string,
  ): Promise<boolean> {
    if (!this.transporter) {
      this.logger.warn(`Email suppressed (SMTP not configured): "${subject}" -> ${to}`);
      return false;
    }
    try {
      const sender = this.senderHeaders(await this.brandFor(organizationId));
      const info = await this.transporter.sendMail({ ...sender, to, subject, html, text, attachments: [attachment] });
      this.logger.log(`Email "${subject}" -> ${to} accepted by SMTP server (${info.response})`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send email "${subject}" to ${to}: ${(err as Error).message}`);
      return false;
    }
  }
}

/** Why the mail server didn't take an email, in words for the administrator who asked for it. */
export function describeSmtpFailure(err: unknown, to: string): string {
  const e = err as { code?: string; responseCode?: number; response?: string; message?: string };
  const detail = (e.response || e.message || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (e.code === 'EAUTH' || e.responseCode === 535 || e.responseCode === 534) {
    return 'The mail server refused HaiVE’s sign-in, so nothing was sent. The email account settings (SMTP_USER / SMTP_PASSWORD) need checking.';
  }
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code ?? '')) {
    return 'HaiVE couldn’t reach the mail server, so nothing was sent. Try again in a few minutes.';
  }
  if (e.code === 'EENVELOPE' || (e.responseCode !== undefined && e.responseCode >= 550 && e.responseCode < 560)) {
    return `The mail server wouldn’t send to ${to}${detail ? ` (${detail})` : ''}.`;
  }
  return `The mail server didn’t accept the email${detail ? ` (${detail})` : ''}.`;
}
