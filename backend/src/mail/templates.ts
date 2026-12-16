// Every email HaiVE sends, built from one shared shell so they all look like
// the same product — without a template engine for what is a handful of short
// emails.
//
// Written for mail clients, not browsers: tables for layout, every style
// inline, system fonts, solid colours behind every gradient, no images and no
// scripts. A light design on purpose — dark emails are re-coloured unpredictably
// by Gmail and Outlook. The one <style> block only adjusts spacing on phones;
// the email reads correctly without it. Each email also carries a plain-text
// version (mail servers trust a message more when it has one).

import { EmailBrand, HAIVE_EMAIL_BRAND, isHaiveBrand } from './email-brand';

export interface EmailContent {
  subject: string;
  html: string;
  text: string;
}

const C = {
  page: '#F5F3EF',
  card: '#FFFFFF',
  line: '#ECE9E4',
  ink: '#1C1B1A',
  body: '#4B4A48',
  muted: '#8A8782',
  accent: '#D96F1F',
  accentSoft: '#F2994A',
  tint: '#FDF4EB',
  tintLine: '#F6DDC6',
  soft: '#F7F6F3',
  danger: '#C8372D',
  dangerTint: '#FDECEA',
  success: '#2E8B57',
};
/** The accent-dependent colours for one brand; HaiVE's own are exactly C above. */
interface Accent {
  accent: string;
  accentSoft: string;
  tint: string;
  tintLine: string;
  /** Text on the accent (buttons, the initial tile): white, or ink on a light brand colour. */
  onAccent: string;
}

const HAIVE_ACCENT: Accent = { accent: C.accent, accentSoft: C.accentSoft, tint: C.tint, tintLine: C.tintLine, onAccent: '#FFFFFF' };

/** #rrggbb mixed with white: `amount` 0 = white, 1 = the colour. */
function mixWithWhite(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (shift: number) => Math.round(255 - (255 - ((n >> shift) & 0xff)) * amount);
  return `#${[16, 8, 0].map((s) => ch(s).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}


/** White or the ink colour, whichever reads better on #rrggbb (WCAG contrast). */
function readableOn(hex: string): string {
  const lum = (h: string) => {
    const n = parseInt(h.slice(1), 16);
    const lin = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  };
  const bg = lum(hex);
  return 1.05 / (bg + 0.05) >= (bg + 0.05) / (lum(C.ink) + 0.05) ? '#FFFFFF' : C.ink;
}
function accentFor(brand: EmailBrand): Accent {
  if (isHaiveBrand(brand) || !/^#[0-9a-f]{6}$/i.test(brand.accent)) return HAIVE_ACCENT;
  return {
    accent: brand.accent,
    accentSoft: brand.accent,
    tint: mixWithWhite(brand.accent, 0.07),
    tintLine: mixWithWhite(brand.accent, 0.25),
    onAccent: readableOn(brand.accent),
  };
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace";

// Names, notification text and AI-written report text all come from outside
// this file — anything interpolated into the HTML goes through here first.
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Escaped, with the writer's own line breaks kept. */
function escapeMultiline(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, '<br>');
}

/** A link the reader can actually open: an http(s) address that isn't this machine. */
export function publicAppUrl(appUrl?: string): string | undefined {
  const url = (appUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(url)) return undefined;
  return /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url) ? undefined : url;
}

// ---- building blocks -----------------------------------------------------------------

const p = (html: string, extra = '') => `<p style="margin:0 0 14px 0;${extra}">${html}</p>`;

const eyebrow = (text: string, color: string = C.accent) =>
  `<div style="margin:0 0 8px 0;font-family:${FONT};font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${color};">${text}</div>`;

/** The main thing to do, as a button that also works in Outlook (a coloured table cell, not CSS alone). */
function button(label: string, url: string, a: Accent = HAIVE_ACCENT): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn" style="margin:22px 0 4px 0;">
      <tr>
        <td align="center" bgcolor="${a.accent}" style="border-radius:10px;background:${a.accent};background-image:linear-gradient(135deg,${a.accentSoft},${a.accent});">
          <a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:${a.onAccent};text-decoration:none;border-radius:10px;">${label}&nbsp;&rarr;</a>
        </td>
      </tr>
    </table>`;
}

/** A one-time code, large enough to read at a glance and easy to select. */
function codeBlock(code: string, caption: string, expires: string, a: Accent = HAIVE_ACCENT): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 20px 0;">
      <tr>
        <td align="center" bgcolor="${a.tint}" style="padding:22px 16px 20px 16px;background:${a.tint};border:1px solid ${a.tintLine};border-radius:14px;">
          <div style="font-family:${FONT};font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${C.muted};">${caption}</div>
          <div class="code" style="margin:8px 0 6px 0;font-family:${MONO};font-size:34px;line-height:42px;font-weight:700;letter-spacing:10px;color:${C.ink};">${escapeHtml(code)}</div>
          <div style="font-family:${FONT};font-size:13px;line-height:18px;color:${C.muted};">${expires}</div>
        </td>
      </tr>
    </table>`;
}

/** A quieter aside: the "wasn't you?" kind of note. */
function note(html: string, tone: 'neutral' | 'alert' = 'neutral'): string {
  const [background, edge] = tone === 'alert' ? [C.dangerTint, C.danger] : [C.soft, C.line];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 0 0;">
      <tr>
        <td bgcolor="${background}" style="padding:14px 16px;background:${background};border-left:3px solid ${edge};border-radius:8px;font-family:${FONT};font-size:13px;line-height:20px;color:${C.body};">${html}</td>
      </tr>
    </table>`;
}

/** A short list of things, each with a tick. */
function checklist(items: [string, string][], a: Accent = HAIVE_ACCENT): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 4px 0;">
      ${items
        .map(
          ([title, detail]) => `<tr>
        <td valign="top" width="30" style="padding:8px 0;">
          <div style="width:20px;height:20px;border-radius:10px;background:${a.tint};color:${a.accent};font-family:${FONT};font-size:12px;line-height:20px;font-weight:700;text-align:center;">&#10003;</div>
        </td>
        <td valign="top" style="padding:8px 0;font-family:${FONT};font-size:14px;line-height:21px;color:${C.body};"><strong style="color:${C.ink};">${title}</strong><br>${detail}</td>
      </tr>`,
        )
        .join('')}
    </table>`;
}

interface Shell {
  /** The first words shown next to the subject in an inbox list. Plain text: the shell escapes it. */
  preview: string;
  eyebrow?: string;
  title: string;
  body: string;
  /** Why the reader is getting this, under the card. */
  footer?: string;
  brand?: EmailBrand;
}

/** The header: the organization's published logo, or a tile with its initial, and its name. */
function brandHeader(brand: EmailBrand, a: Accent): string {
  const name = escapeHtml(brand.name);
  // https for real emails; an inline image only in the branding editor's preview.
  const mark = brand.logoUrl && /^(https:\/\/|data:image\/(png|jpeg|webp);base64,)/i.test(brand.logoUrl)
    ? `<td height="34" style="height:34px;"><img src="${escapeHtml(brand.logoUrl)}" alt="${name}" height="34" style="display:block;height:34px;width:auto;max-width:180px;border:0;"></td>`
    : `<td width="34" height="34" align="center" bgcolor="${a.accent}" style="width:34px;height:34px;border-radius:10px;background:${a.accent};background-image:linear-gradient(135deg,${a.accentSoft},${a.accent});font-family:${FONT};font-size:17px;line-height:34px;font-weight:800;color:${a.onAccent};">${escapeHtml((brand.name.trim()[0] ?? 'H').toUpperCase())}</td>`;
  // A logo usually carries the name already; the text is only added beside the initial tile.
  const label = brand.logoUrl ? '' : `<td style="padding-left:10px;font-family:${FONT};font-size:19px;line-height:34px;font-weight:800;letter-spacing:-0.3px;color:${C.ink};">${name}</td>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${mark}${label}</tr></table>`;
}

function brandFooter(brand: EmailBrand): string {
  if (isHaiveBrand(brand)) return 'HaiVE &middot; the AI workspace for your team';
  const lines = [brand.footerText ? escapeMultiline(brand.footerText) : escapeHtml(brand.name)];
  if (brand.showPoweredBy) lines.push('Powered by HaiVE');
  return lines.join('<br>');
}

function shell({ preview, eyebrow: kicker, title, body, footer, brand = HAIVE_EMAIL_BRAND }: Shell): string {
  const a = accentFor(brand);
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="x-apple-disable-message-reformatting">
    <meta name="color-scheme" content="light">
    <meta name="supported-color-schemes" content="light">
    <title>${title}</title>
    <style>
      @media only screen and (max-width: 600px) {
        .wrap { width: 100% !important; }
        .outer { padding: 20px 10px !important; }
        .pad { padding: 26px 22px 28px 22px !important; }
        .title { font-size: 21px !important; line-height: 28px !important; }
        .code { font-size: 30px !important; letter-spacing: 7px !important; }
        .btn { width: 100% !important; }
        .btn a { display: block !important; text-align: center !important; }
        .stat { padding: 12px 6px !important; }
      }
    </style>
  </head>
  <body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%;">
    <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${C.page};">${escapeHtml(preview)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
      <tr>
        <td align="center" class="outer" style="padding:36px 16px;">
          <table role="presentation" class="wrap" width="560" cellpadding="0" cellspacing="0" border="0" style="width:560px;max-width:560px;">
            <tr>
              <td style="padding:0 6px 16px 6px;">
                ${brandHeader(brand, a)}
              </td>
            </tr>
            <tr>
              <td bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.line};border-top:4px solid ${a.accent};border-radius:16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td class="pad" style="padding:32px 36px 34px 36px;font-family:${FONT};font-size:15px;line-height:24px;color:${C.body};">
                      ${kicker ? eyebrow(kicker, a.accent) : ''}
                      <h1 class="title" style="margin:0 0 14px 0;font-family:${FONT};font-size:23px;line-height:30px;font-weight:700;letter-spacing:-0.3px;color:${C.ink};">${title}</h1>
                      ${body}
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:20px 24px 0 24px;font-family:${FONT};font-size:12px;line-height:19px;color:${C.muted};">
                ${footer ? `${footer}<br>` : ''}${brandFooter(brand)}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/** The plain-text version: the same words, top to bottom. */
function plain(lines: (string | undefined | false)[], brand: EmailBrand = HAIVE_EMAIL_BRAND): string {
  const signature = isHaiveBrand(brand) ? '— HaiVE' : `— ${brand.name}${brand.showPoweredBy ? ' (powered by HaiVE)' : ''}`;
  return `${lines.filter((line): line is string => typeof line === 'string').join('\n')}\n\n${signature}`;
}

/** Where the email's buttons lead: the organization's own domain when it has a working one. */
function linkBase(brand: EmailBrand, appUrl?: string): string | undefined {
  return publicAppUrl(brand.appUrl) ?? publicAppUrl(appUrl);
}

// ---- the emails ------------------------------------------------------------------------

export function welcomeEmail(name: string, appUrl?: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const url = linkBase(brand, appUrl);
  const a = accentFor(brand);
  const product = escapeHtml(brand.name);
  const first = name.trim().split(/\s+/)[0] || 'there';
  return {
    subject: `Welcome to ${brand.name}`,
    html: shell({
      brand,
      preview: 'Your workspace is ready — here is how to get started.',
      eyebrow: 'Welcome',
      title: `Good to have you, ${escapeHtml(first)}`,
      body: `${p(`Your ${product} workspace is ready. Sign in and you can start working with your AI agents straight away.`)}
        ${checklist(
          [
            ['Chat with your AI agents', 'Ask a question, hand over a task, get an answer.'],
            ['Connect your tools', 'Mailbox and CRM, under Settings &rsaquo; Integrations.'],
            ['Stay on top of the day', 'Your dashboard and to-dos update as you work.'],
          ],
          a,
        )}
        ${url ? button(`Open ${product}`, url, a) : ''}`,
      footer: 'You received this because an account was created with this email address.',
    }),
    text: plain(
      [
        `Good to have you, ${first}.`,
        '',
        `Your ${brand.name} workspace is ready. Sign in and you can start working with your AI agents straight away.`,
        '',
        '- Chat with your AI agents: ask a question, hand over a task, get an answer.',
        '- Connect your tools: mailbox and CRM, under Settings > Integrations.',
        '- Stay on top of the day: your dashboard and to-dos update as you work.',
        url && `\nOpen ${brand.name}: ${url}`,
      ],
      brand,
    ),
  };
}

export function invitationEmail(name: string, businessName: string, link?: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const first = name.trim().split(/\s+/)[0] || 'there';
  const business = businessName.trim() || brand.name;
  const a = accentFor(brand);
  // "at Acme on HaiVE"; just "at Acme" when the product carries the business's own name.
  const on = business.toLowerCase() === brand.name.toLowerCase() ? '' : ` on ${brand.name}`;
  return {
    subject: `You've been invited to ${business}${on}`,
    html: shell({
      brand,
      preview: `Set your password to start using ${business}${on}.`,
      eyebrow: 'Invitation',
      title: `Welcome, ${escapeHtml(first)}`,
      body: `${p(`An account has been created for you at <strong>${escapeHtml(business)}</strong>${escapeHtml(on)}. Choose a password to activate it.`)}
        ${link ? button('Activate your account', link, a) : p('Ask the person who invited you to send the activation link again.')}
        ${p('This link works once and expires in 7 days.', `margin-top:14px;color:${C.muted};font-size:13px;`)}`,
      footer: 'If you were not expecting this, you can ignore this email. No account is active until the link is used.',
    }),
    text: plain(
      [
        `Welcome, ${first}.`,
        '',
        `An account has been created for you at ${business}${on}. Choose a password to activate it.`,
        link && `\nActivate your account: ${link}`,
        '',
        'This link works once and expires in 7 days.',
        'If you were not expecting this, you can ignore this email.',
      ],
      brand,
    ),
  };
}

export function verifyEmailOtp(code: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const a = accentFor(brand);
  const product = escapeHtml(brand.name);
  return {
    subject: `Verify your email — ${brand.name}`,
    html: shell({
      brand,
      preview: `Your verification code is ${code}. It expires in 10 minutes.`,
      eyebrow: 'Verify your email',
      title: 'Confirm it’s you',
      body: `${p(`Enter this code in ${product} to verify your email address.`)}
        ${codeBlock(code, 'Verification code', 'Expires in 10 minutes', a)}
        ${note('<strong>Didn’t ask for this?</strong> You can ignore this email — nothing changes without the code.')}`,
      footer: `Never share this code. ${product} will never ask you for it.`,
    }),
    text: plain(
      [
        `Enter this code in ${brand.name} to verify your email address:`,
        '',
        `    ${code}`,
        '',
        'It expires in 10 minutes.',
        'Didn’t ask for this? You can ignore this email — nothing changes without the code.',
        `Never share this code. ${brand.name} will never ask you for it.`,
      ],
      brand,
    ),
  };
}

export function passwordResetOtp(code: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const a = accentFor(brand);
  const product = escapeHtml(brand.name);
  return {
    subject: `Reset your password — ${brand.name}`,
    html: shell({
      brand,
      preview: `Your password reset code is ${code}. It expires in 15 minutes.`,
      eyebrow: 'Password reset',
      title: 'Reset your password',
      body: `${p('Use this code to choose a new password.')}
        ${codeBlock(code, 'Reset code', 'Expires in 15 minutes', a)}
        ${note('<strong>Didn’t ask for this?</strong> Ignore this email and your password stays exactly as it is.')}`,
      footer: `Never share this code. ${product} will never ask you for it.`,
    }),
    text: plain(
      [
        'Use this code to choose a new password:',
        '',
        `    ${code}`,
        '',
        'It expires in 15 minutes.',
        'Didn’t ask for this? Ignore this email and your password stays exactly as it is.',
        `Never share this code. ${brand.name} will never ask you for it.`,
      ],
      brand,
    ),
  };
}

// The title and description are whatever raised the notification — often the
// subject of a customer's email — so both are escaped.
export function notificationEmail(title: string, description: string, appUrl?: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const url = linkBase(brand, appUrl);
  const a = accentFor(brand);
  const product = escapeHtml(brand.name);
  return {
    subject: title,
    html: shell({
      brand,
      preview: description,
      eyebrow: 'Notification',
      title: escapeHtml(title),
      body: `${description.trim() ? p(escapeMultiline(description.trim())) : ''}
        ${url ? button(`Open ${product}`, `${url}/notifications`, a) : p(`Open ${product} to see the details.`, `color:${C.muted};font-size:13px;`)}`,
      footer: 'You get these because email notifications are on. Turn them off any time under Settings &rsaquo; Notifications.',
    }),
    text: plain(
      [
        title,
        '',
        description.trim(),
        url ? `\nOpen ${brand.name}: ${url}/notifications` : `\nOpen ${brand.name} to see the details.`,
        '',
        'You get these because email notifications are on. Turn them off any time under Settings > Notifications.',
      ],
      brand,
    ),
  };
}

export function twoFactorEnabledEmail(appUrl?: string, brand: EmailBrand = HAIVE_EMAIL_BRAND): EmailContent {
  const url = linkBase(brand, appUrl);
  const a = accentFor(brand);
  return {
    subject: `Two-factor authentication enabled — ${brand.name}`,
    html: shell({
      brand,
      preview: 'Your account now asks for a code from your authenticator app when you sign in.',
      eyebrow: 'Security',
      title: 'Two-factor authentication is on',
      body: `${p('From now on, signing in takes your password <strong>and</strong> a code from your authenticator app. Your account is harder to get into for anyone who isn’t you.')}
        ${note(
          '<strong>Wasn’t you?</strong> Secure your account now: sign in, change your password, then turn two-factor authentication off under Settings &rsaquo; Security.',
          'alert',
        )}
        ${url ? button('Review security settings', `${url}/settings/security`, a) : ''}`,
      footer: 'Security emails like this one are always sent.',
    }),
    text: plain(
      [
        'Two-factor authentication is on.',
        '',
        'From now on, signing in takes your password and a code from your authenticator app.',
        '',
        'Wasn’t you? Secure your account now: sign in, change your password, then turn two-factor authentication off under Settings > Security.',
        url && `\nReview security settings: ${url}/settings/security`,
      ],
      brand,
    ),
  };
}

const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low'] as const;
const PRIORITY_LABEL: Record<string, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
const PRIORITY_COLOR: Record<string, string> = { urgent: C.danger, high: C.accent, medium: '#C99A1A', low: C.muted };

export interface DailyReportEmailTask {
  title: string;
  priority: string;
  isOverdue: boolean;
  status: string;
}

/** "2026-10-06" → "Tuesday, 6 October 2026"; anything else is shown as it came. */
function longDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(parsed.getTime())
    ? date
    : parsed.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// The space between two numbers in the row below, as a cell of its own.
const STAT_GAP = '<td width="2%" style="font-size:0;line-height:0;">&nbsp;</td>';

function stat(value: number, label: string, color: string): string {
  return `<td class="stat" align="center" width="32%" bgcolor="${C.soft}" style="padding:14px 8px;background:${C.soft};border-radius:12px;">
          <div style="font-family:${FONT};font-size:24px;line-height:28px;font-weight:700;color:${color};">${value}</div>
          <div style="font-family:${FONT};font-size:11px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${C.muted};">${label}</div>
        </td>`;
}

// Renders the actual EOD/morning report — the numbers, the AI summary and the
// task list grouped by priority — not a generic "your report is ready" notice
// (that's what notificationEmail above already covers for every other alert).
// Task titles and the summary are AI-written text, escaped like anything else
// from outside.
export function dailyReportEmail(
  storeName: string,
  reportType: 'morning' | 'eod',
  date: string,
  tasks: DailyReportEmailTask[],
  summary: string,
  appUrl?: string,
  brand: EmailBrand = HAIVE_EMAIL_BRAND,
): EmailContent {
  const url = linkBase(brand, appUrl);
  const a = accentFor(brand);
  const product = escapeHtml(brand.name);
  const priorityColor = (priority: string) => (priority === 'high' ? a.accent : PRIORITY_COLOR[priority]);
  const label = reportType === 'eod' ? 'End-of-Day Report' : 'Morning Briefing';
  const subject = `${storeName} — ${label} (${date})`;
  const done = tasks.filter((t) => t.status === 'done');
  const open = tasks.filter((t) => t.status !== 'done');
  const overdue = open.filter((t) => t.isOverdue);

  const groups = PRIORITY_ORDER.map((priority) => ({ priority, items: tasks.filter((t) => t.priority === priority) })).filter((g) => g.items.length > 0);

  const taskRow = (task: DailyReportEmailTask, last: boolean) => {
    const finished = task.status === 'done';
    const box = finished
      ? `<div style="width:18px;height:18px;border-radius:5px;background:${C.success};color:#FFFFFF;font-family:${FONT};font-size:12px;line-height:18px;font-weight:700;text-align:center;">&#10003;</div>`
      : `<div style="width:16px;height:16px;border:1px solid #CFCBC4;border-radius:5px;font-size:0;line-height:0;">&nbsp;</div>`;
    return `<tr>
          <td valign="top" width="30" style="padding:10px 0;${last ? '' : `border-bottom:1px solid ${C.line};`}">${box}</td>
          <td valign="top" style="padding:8px 0 9px 0;${last ? '' : `border-bottom:1px solid ${C.line};`}font-family:${FONT};font-size:14px;line-height:21px;color:${finished ? C.muted : C.ink};${finished ? 'text-decoration:line-through;' : ''}">${escapeHtml(task.title)}${
            task.isOverdue && !finished
              ? ` <span style="display:inline-block;margin-left:4px;padding:0 8px;border-radius:9px;background:${C.dangerTint};color:${C.danger};font-size:11px;line-height:18px;font-weight:700;text-decoration:none;white-space:nowrap;">Overdue</span>`
              : ''
          }</td>
        </tr>`;
  };

  const tasksHtml =
    groups.length === 0
      ? note('No actionable items in this report.')
      : groups
          .map(
            (group) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 0 0;">
        <tr>
          <td colspan="2" style="padding:0 0 4px 0;font-family:${FONT};font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${priorityColor(group.priority)};">
            <span style="display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:4px;background:${priorityColor(group.priority)};"></span>${PRIORITY_LABEL[group.priority]} &middot; ${group.items.length}
          </td>
        </tr>
        ${group.items.map((task, index) => taskRow(task, index === group.items.length - 1)).join('')}
      </table>`,
          )
          .join('');

  const html = shell({
    brand,
    preview: `${open.length} open, ${overdue.length} overdue, ${done.length} done. ${summary}`.slice(0, 160),
    eyebrow: label,
    title: escapeHtml(storeName),
    body: `${p(escapeHtml(longDate(date)), `margin-top:-8px;color:${C.muted};font-size:13px;`)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 0 0;">
        <tr>
          ${stat(open.length, 'Open', C.ink)}
          ${STAT_GAP}
          ${stat(overdue.length, 'Overdue', overdue.length > 0 ? C.danger : C.ink)}
          ${STAT_GAP}
          ${stat(done.length, 'Done', done.length > 0 ? C.success : C.ink)}
        </tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0 0 0;">
        <tr>
          <td bgcolor="${a.tint}" style="padding:16px 18px;background:${a.tint};border:1px solid ${a.tintLine};border-radius:12px;">
            ${eyebrow('Summary', a.accent)}
            <div style="font-family:${FONT};font-size:14px;line-height:22px;color:${C.ink};">${escapeMultiline(summary)}</div>
          </td>
        </tr>
      </table>
      ${tasksHtml}
      ${url ? button('Open the To-Do board', `${url}/todo-eod`, a) : p(`Open ${product}’s To-Do / EOD page for the full board and task history.`, `margin-top:22px;margin-bottom:0;color:${C.muted};font-size:13px;`)}`,
    footer: `Sent to the people who get ${reportType === 'eod' ? 'end-of-day' : 'morning'} reports for ${escapeHtml(storeName)}.`,
  });

  const text = plain(
    [
    `${storeName} — ${label}`,
    longDate(date),
    '',
    `${open.length} open · ${overdue.length} overdue · ${done.length} done`,
    '',
    'Summary',
    summary,
    ...(groups.length === 0
      ? ['', 'No actionable items in this report.']
      : groups.flatMap((group) => [
          '',
          `${PRIORITY_LABEL[group.priority].toUpperCase()} (${group.items.length})`,
          ...group.items.map(
            (task) => `${task.status === 'done' ? '[x]' : '[ ]'} ${task.title}${task.isOverdue && task.status !== 'done' ? ' (overdue)' : ''}`,
          ),
        ])),
    url ? `\nOpen the To-Do board: ${url}/todo-eod` : `\nOpen ${brand.name}’s To-Do / EOD page for the full board and task history.`,
    ],
    brand,
  );

  return { subject, html, text };
}

/** A website "Contact us" enquiry, sent to HaiVE's own team. Every field is visitor input, so all of it is escaped. */
export interface ContactInquiryEmailFields {
  fullName: string;
  email: string;
  companyName: string;
  phone: string;
  companyWebsite?: string;
  industry: string;
  employees?: string;
  subject: string;
  message: string;
  reference: string;
}

export function contactInquiryEmail(f: ContactInquiryEmailFields): EmailContent {
  const rows = (
    [
      ['Name', f.fullName],
      ['Business email', f.email],
      ['Company', f.companyName],
      ['Phone', f.phone],
      ['Website', f.companyWebsite],
      ['Industry', f.industry],
      ['Employees', f.employees],
      ['Reference', f.reference],
    ] as [string, string | undefined][]
  ).filter((row): row is [string, string] => !!row[1] && !!row[1].trim());
  const table = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px 0;">
      ${rows
        .map(
          ([k, v]) => `<tr>
        <td valign="top" width="130" style="padding:6px 0;font-family:${FONT};font-size:13px;line-height:20px;color:${C.muted};">${k}</td>
        <td valign="top" style="padding:6px 0;font-family:${FONT};font-size:14px;line-height:20px;color:${C.ink};">${escapeHtml(v.trim())}</td>
      </tr>`,
        )
        .join('')}
    </table>`;
  return {
    // Header-safe: no line breaks from the visitor's subject.
    subject: `Website enquiry: ${f.subject.replace(/[\r\n]+/g, ' ')}`.slice(0, 160),
    html: shell({
      preview: `${f.fullName} at ${f.companyName}: ${f.message.slice(0, 120)}`,
      eyebrow: 'Website enquiry',
      title: escapeHtml(f.subject),
      body: `${table}${note(escapeMultiline(f.message.trim()))}`,
      footer: 'Sent from the Contact Us form on the HaiVE website. Reply to this email to answer the sender directly.',
    }),
    text: plain([`Website enquiry: ${f.subject}`, '', ...rows.map(([k, v]) => `${k}: ${v.trim()}`), '', f.message.trim()]),
  };
}
