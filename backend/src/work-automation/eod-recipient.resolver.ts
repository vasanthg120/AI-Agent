import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { GmailConnection, GmailConnectionDocument } from '../gmail/schemas/gmail-connection.schema';
import { OutlookConnection, OutlookConnectionDocument } from '../outlook/schemas/outlook-connection.schema';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { User, UserDocument } from '../users/schemas/user.schema';

export type MailProvider = 'gmail' | 'outlook';

export type AdminRecipientSkip = 'employee_not_in_organization' | 'organization_not_found' | 'no_admin_found' | 'employee_is_admin' | 'admin_has_no_email';

export type AdminRecipient =
  | {
      ok: true;
      admin: { id: string; name: string; accountEmail: string };
      /** The address the report goes to: the admin's connected mailbox address when there is one. */
      recipientEmail: string;
      /** The connected mailbox that carries it; null when the admin has none connected (SMTP fallback only). */
      provider: MailProvider | null;
      /** How the admin was found, for the delivery log. */
      via: 'reporting_chain' | 'organization_owner_field' | 'organization_owner_role';
      /** Set when the admin needs to act, e.g. connect a mailbox. Shown on the delivery row. */
      warning?: string;
    }
  | { ok: false; reason: AdminRecipientSkip };

const MAX_CHAIN = 10;
export const ADMIN_MAILBOX_NOT_CONNECTED = 'admin_mailbox_not_connected: the organization admin has no connected Gmail or Outlook mailbox, so the report can only go out through the configured SMTP fallback. Connect a mailbox in Integrations.';
export const ADMIN_MAILBOX_SHARED =
  "admin_mailbox_shared: the organization admin's connected mailbox is shared with other people (several Haive accounts connected it), so the report goes to the admin's own sign-in address through the SMTP fallback instead of to, or from, the shared inbox. Connect the admin's personal mailbox to send it from there.";

/**
 * Who receives an employee's EOD report: the responsible admin of the EMPLOYEE'S OWN organization,
 * found from existing records only — nothing is configured or guessed.
 *
 *  1. The employee's reporting chain (User.reportingManagerId, same organization, active): the first
 *     person up the chain holding the 'owner' role.
 *  2. Organization.ownerUserId, the authoritative owner of a sub-account.
 *  3. The organization's active user with the 'owner' role (a Main Account's owner); if several, the
 *     earliest-created login account, so the choice is stable rather than "whoever the query returned first".
 *
 * Exactly one admin is returned, so a report is never fanned out to every admin. Every lookup is scoped
 * by the employee's organizationId, which is what keeps one organization's reports away from another's admin.
 */
@Injectable()
export class EodRecipientResolver {
  constructor(
    @InjectModel(User.name) private users: Model<UserDocument>,
    @InjectModel(Organization.name) private organizations: Model<OrganizationDocument>,
    @InjectModel(GmailConnection.name) private gmail: Model<GmailConnectionDocument>,
    @InjectModel(OutlookConnection.name) private outlook: Model<OutlookConnectionDocument>,
  ) {}

  /** `channels` is the organization's delivery order (e.g. gmail, outlook, smtp); it decides which connected mailbox is preferred. */
  async resolveAdmin(organizationId: string, employeeId: string, channels: string[] = ['gmail', 'outlook']): Promise<AdminRecipient> {
    const employee = await this.users.findOne({ _id: employeeId, organizationId }).select('reportingManagerId').lean().exec();
    if (!employee) return { ok: false, reason: 'employee_not_in_organization' };
    const org = await this.organizations.findOne({ _id: organizationId }).select('ownerUserId').lean().exec();
    if (!org) return { ok: false, reason: 'organization_not_found' };

    const found = await this.findAdmin(organizationId, employeeId, employee.reportingManagerId, org.ownerUserId);
    if (!found) return { ok: false, reason: 'no_admin_found' };
    if (found.user._id.toString() === employeeId) return { ok: false, reason: 'employee_is_admin' };

    const adminId = found.user._id.toString();
    const accountEmail = (found.user.email ?? '').trim();
    const { mailbox, sharedSkipped } = await this.connectedMailbox(organizationId, adminId, channels, accountEmail);
    const recipientEmail = mailbox?.email ?? accountEmail;
    if (!recipientEmail) return { ok: false, reason: 'admin_has_no_email' };
    return {
      ok: true,
      admin: { id: adminId, name: found.user.name, accountEmail },
      recipientEmail,
      provider: mailbox?.provider ?? null,
      via: found.via,
      ...(mailbox ? {} : { warning: sharedSkipped ? ADMIN_MAILBOX_SHARED : ADMIN_MAILBOX_NOT_CONNECTED }),
    };
  }

  /**
   * The delivery channels `senderUserId` may send through: a Gmail / Outlook channel is dropped when that
   * person's connected mailbox of that provider is shared (a store or team inbox), so an EOD report is never
   * sent from a shared inbox as if it were one person's. Other channels (SMTP) and the order are kept.
   */
  async sendableChannels(senderUserId: string, channels: string[]): Promise<string[]> {
    const sender = await this.users.findOne({ _id: senderUserId }).select('email').lean().exec();
    const accountEmail = ((sender as { email?: string } | null)?.email ?? '').trim();
    const out: string[] = [];
    for (const channel of channels) {
      if (channel === 'gmail' || channel === 'outlook') {
        const filter = { userId: senderUserId, isActive: true, status: { $ne: 'needs_reauth' } };
        const conn =
          channel === 'gmail' ? await this.gmail.findOne(filter).select('email').lean().exec() : await this.outlook.findOne(filter).select('email').lean().exec();
        if (conn?.email && (await this.isSharedMailbox(channel, conn.email, accountEmail))) continue;
      }
      out.push(channel);
    }
    return out;
  }

  /**
   * Whether a connected mailbox is shared — evidence only, never a guess from its name: people with different
   * Haive sign-in addresses have each connected the same mailbox. A mailbox whose address is the person's own
   * sign-in address is always theirs. (One person with accounts in several organizations has one sign-in
   * address, so that alone never makes their mailbox "shared".)
   */
  private async isSharedMailbox(provider: MailProvider, mailboxEmail: string, ownerAccountEmail: string): Promise<boolean> {
    const address = mailboxEmail.trim().toLowerCase();
    if (!address || address === ownerAccountEmail.trim().toLowerCase()) return false;
    const filter = { email: { $in: [...new Set([mailboxEmail, mailboxEmail.trim(), address])] } };
    const conns =
      provider === 'gmail'
        ? await this.gmail.find(filter).select('userId').limit(50).lean().exec()
        : await this.outlook.find(filter).select('userId').limit(50).lean().exec();
    const userIds = [...new Set(conns.map((c) => String((c as { userId?: unknown }).userId ?? '')).filter(Boolean))];
    if (userIds.length < 2) return false;
    const people = await this.users.find({ _id: { $in: userIds } }).select('email').lean().exec();
    const signIns = new Set(people.map((p) => ((p as { email?: string }).email ?? '').trim().toLowerCase()).filter(Boolean));
    return signIns.size > 1;
  }

  private async findAdmin(organizationId: string, employeeId: string, managerId: string | undefined, ownerUserId: string | undefined) {
    // 1. up the reporting chain, to the first owner
    const seen = new Set<string>([employeeId]);
    let next = managerId;
    for (let i = 0; next && i < MAX_CHAIN && !seen.has(next); i += 1) {
      seen.add(next);
      const person = await this.users.findOne({ _id: next, organizationId, active: true }).select('email name roles reportingManagerId').lean().exec();
      if (!person) break;
      if ((person.roles ?? []).includes('owner')) return { user: person, via: 'reporting_chain' as const };
      next = person.reportingManagerId;
    }
    // 2. the organization's explicit owner field
    if (ownerUserId) {
      const owner = await this.users.findOne({ _id: ownerUserId, organizationId, active: true }).select('email name roles').lean().exec();
      if (owner) return { user: owner, via: 'organization_owner_field' as const };
    }
    // 3. the owner-role account(s): oldest login account first
    const owners = await this.users.find({ organizationId, active: true, roles: 'owner' }).select('email name roles isLogin createdAt').sort({ createdAt: 1 }).exec();
    const pick = owners.find((u) => u.isLogin !== false) ?? owners[0];
    return pick ? { user: pick, via: 'organization_owner_role' as const } : null;
  }

  /** The admin's active, not-needs-reauth, personal (not shared) mailbox, trying providers in the organization's channel order. */
  private async connectedMailbox(
    organizationId: string,
    adminId: string,
    channels: string[],
    accountEmail: string,
  ): Promise<{ mailbox: { provider: MailProvider; email: string } | null; sharedSkipped: boolean }> {
    const order = channels.filter((c): c is MailProvider => c === 'gmail' || c === 'outlook');
    let sharedSkipped = false;
    for (const provider of order) {
      const conn =
        provider === 'gmail'
          ? await this.gmail.findOne({ userId: adminId, isActive: true, status: { $ne: 'needs_reauth' } }).select('email').lean().exec()
          : await this.outlook.findOne({ userId: adminId, isActive: true, status: { $ne: 'needs_reauth' } }).select('email organizationId').lean().exec();
      // A mailbox recorded against another organization is never used for this one.
      const connOrg = (conn as { organizationId?: string } | null)?.organizationId;
      if (!conn?.email || (connOrg && connOrg !== organizationId)) continue;
      // A shared inbox (a store's enquiry mailbox, ...) is not the admin's own address: never deliver to it.
      if (await this.isSharedMailbox(provider, conn.email, accountEmail)) {
        sharedSkipped = true;
        continue;
      }
      return { mailbox: { provider, email: conn.email.trim().toLowerCase() }, sharedSkipped };
    }
    return { mailbox: null, sharedSkipped };
  }
}
