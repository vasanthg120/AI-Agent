import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { MailService } from '../mail/mail.service';
import { contactInquiryEmail } from '../mail/templates';
import { MIN_FILL_TIME_MS } from './contact.constants';
import { CreateContactInquiryDto } from './dto/create-contact-inquiry.dto';
import { ContactInquiry, ContactInquiryDocument } from './schemas/contact-inquiry.schema';

export interface ContactRequestMeta {
  ip?: string;
  userAgent?: string;
}

export interface ContactSubmissionResult {
  ok: true;
  /** A short reference the visitor can quote back. */
  reference: string;
}

@Injectable()
export class ContactService {
  private readonly logger = new Logger(ContactService.name);

  constructor(
    @InjectModel(ContactInquiry.name) private readonly inquiries: Model<ContactInquiryDocument>,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  /** A bot's submission: the hidden field is filled, or the form was sent faster than a person could. */
  static looksAutomated(dto: Pick<CreateContactInquiryDto, 'nickname' | 'elapsedMs'>): boolean {
    if (dto.nickname && dto.nickname.trim() !== '') return true;
    return typeof dto.elapsedMs === 'number' && dto.elapsedMs < MIN_FILL_TIME_MS;
  }

  async submit(dto: CreateContactInquiryDto, meta: ContactRequestMeta): Promise<ContactSubmissionResult> {
    // Spam gets the same answer as a real enquiry, so a bot learns nothing from it.
    if (ContactService.looksAutomated(dto)) {
      this.logger.warn(`Contact form submission discarded as automated (ip ${meta.ip ?? 'unknown'})`);
      return { ok: true, reference: randomReference() };
    }

    const { nickname: _hp, elapsedMs: _elapsed, ...fields } = dto;
    const doc = await this.inquiries.create({
      ...fields,
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 300),
    });
    const reference = doc._id.toString().slice(-8).toUpperCase();

    const recipients = this.config.get<string[]>('contact.notifyTo') ?? [];
    if (recipients.length === 0) {
      this.logger.warn('CONTACT_NOTIFY_TO not set — website enquiry stored but nobody was emailed.');
      await this.inquiries.updateOne({ _id: doc._id }, { notifyProblem: 'CONTACT_NOTIFY_TO is not set.' });
      return { ok: true, reference };
    }

    const content = contactInquiryEmail({ ...fields, reference });
    const results = await Promise.all(recipients.map((to) => this.mail.sendInternalNotice(to, content, fields.email)));
    const failed = results.find((r) => !r.sent);
    await this.inquiries.updateOne(
      { _id: doc._id },
      { notified: results.some((r) => r.sent), notifyProblem: failed && !failed.sent ? failed.problem : undefined },
    );
    return { ok: true, reference };
  }
}

function randomReference(): string {
  return Math.random().toString(16).slice(2, 10).toUpperCase().padEnd(8, '0');
}
