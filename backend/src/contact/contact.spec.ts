import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { ContactService } from './contact.service';
import { CreateContactInquiryDto } from './dto/create-contact-inquiry.dto';
import { contactInquiryEmail } from '../mail/templates';

const valid = {
  fullName: 'Asha Rao',
  email: '  Asha@Example.com ',
  companyName: 'Example Pty Ltd',
  phone: '+61 2 9876 5432',
  companyWebsite: 'example.com',
  industry: 'Retail & e-commerce',
  employees: '11–50',
  subject: 'Demo request',
  message: 'We would like to see how Haive handles our sales follow-ups.',
  elapsedMs: 12_000,
};

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(CreateContactInquiryDto, input);
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return { dto, fields: errors.map((e) => e.property) };
}

function makeService(notifyTo: string[], sent = true) {
  const created: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const model = {
    create: jest.fn(async (doc: Record<string, unknown>) => {
      created.push(doc);
      return { ...doc, _id: { toString: () => '65a1b2c3d4e5f6a7b8c9d0e1' } };
    }),
    updateOne: jest.fn(async (_q: unknown, u: Record<string, unknown>) => {
      updates.push(u);
    }),
  };
  const mail = { sendInternalNotice: jest.fn(async () => (sent ? { sent: true } : { sent: false, problem: 'no smtp' })) };
  const config = { get: (key: string) => (key === 'contact.notifyTo' ? notifyTo : undefined) } as unknown as ConfigService;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const service = new ContactService(model as any, mail as any, config);
  return { service, model, mail, created, updates };
}

describe('CreateContactInquiryDto', () => {
  it('accepts a complete enquiry and normalises the email', async () => {
    const { dto, fields } = await errorsFor(valid);
    expect(fields).toEqual([]);
    expect(dto.email).toBe('asha@example.com');
  });

  it('treats blank optional fields as absent', async () => {
    const { dto, fields } = await errorsFor({ ...valid, companyWebsite: '  ', employees: '' });
    expect(fields).toEqual([]);
    expect(dto.companyWebsite).toBeUndefined();
  });

  it.each([
    ['email', 'not-an-email'],
    ['phone', 'call me'],
    ['industry', 'Space piracy'],
    ['employees', 'lots'],
    ['message', 'short'],
    ['fullName', ''],
    ['companyWebsite', 'javascript:alert(1)'],
  ])('refuses an invalid %s', async (field, value) => {
    const { fields } = await errorsFor({ ...valid, [field]: value });
    expect(fields).toContain(field);
  });

  it('refuses fields it does not know', async () => {
    const { fields } = await errorsFor({ ...valid, role: 'admin' });
    expect(fields).toContain('role');
  });
});

describe('ContactService', () => {
  const meta = { ip: '203.0.113.7', userAgent: 'jest' };

  it('stores the enquiry and emails every recipient, replying to the sender', async () => {
    const { service, mail, created, updates } = makeService(['sales@haive.test', 'ops@haive.test']);
    const dto = plainToInstance(CreateContactInquiryDto, valid);
    const result = await service.submit(dto, meta);
    expect(result).toEqual({ ok: true, reference: 'B8C9D0E1' });
    expect(created).toHaveLength(1);
    expect(created[0]).not.toHaveProperty('nickname');
    expect(created[0]).not.toHaveProperty('elapsedMs');
    expect(mail.sendInternalNotice).toHaveBeenCalledTimes(2);
    expect(mail.sendInternalNotice).toHaveBeenCalledWith('sales@haive.test', expect.anything(), 'asha@example.com');
    expect(updates[0]).toMatchObject({ notified: true, notifyProblem: undefined });
  });

  it('still stores the enquiry when nobody is configured to receive it', async () => {
    const { service, mail, created, updates } = makeService([]);
    await service.submit(plainToInstance(CreateContactInquiryDto, valid), meta);
    expect(created).toHaveLength(1);
    expect(mail.sendInternalNotice).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({ notifyProblem: expect.stringContaining('CONTACT_NOTIFY_TO') });
  });

  it('records why the notification did not go out', async () => {
    const { service, updates } = makeService(['sales@haive.test'], false);
    await service.submit(plainToInstance(CreateContactInquiryDto, valid), meta);
    expect(updates[0]).toMatchObject({ notified: false, notifyProblem: 'no smtp' });
  });

  it.each([
    ['the hidden field is filled', { nickname: 'bot' }],
    ['the form was sent too fast', { elapsedMs: 400 }],
  ])('silently discards a submission when %s', async (_why, extra) => {
    const { service, created, mail } = makeService(['sales@haive.test']);
    const result = await service.submit(plainToInstance(CreateContactInquiryDto, { ...valid, ...extra }), meta);
    expect(result.ok).toBe(true);
    expect(created).toHaveLength(0);
    expect(mail.sendInternalNotice).not.toHaveBeenCalled();
  });
});

describe('contactInquiryEmail', () => {
  it('escapes everything the visitor wrote and keeps the subject on one line', () => {
    const email = contactInquiryEmail({
      ...valid,
      fullName: '<script>alert(1)</script>',
      subject: 'Hello\r\nBcc: victim@example.com',
      message: '<img src=x onerror=alert(1)>',
      reference: 'ABC',
    });
    expect(email.html).not.toContain('<script>');
    expect(email.html).not.toContain('<img src=x');
    expect(email.subject).not.toMatch(/[\r\n]/);
  });
});
