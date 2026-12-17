import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { isValidMetaSignature, redactSecrets } from './meta-graph.client';
import { eventKeyFor, extractWebhookItems, MetaWebhookService } from './meta-webhook.service';

const SECRET = 'app-secret-for-tests';
const sign = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const waBody = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    object: 'whatsapp_business_account',
    // A hostile payload tries to pick the organization — it must be ignored.
    organizationId: 'attacker-org',
    entry: [
      {
        id: 'WABA1',
        organizationId: 'attacker-org',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'PHONE1', display_phone_number: '1555' },
              messages: [{ id: 'wamid.1', from: '1666', type: 'text', text: { body: 'hi' } }],
              statuses: [{ id: 'wamid.0', status: 'delivered' }],
              ...extra,
            },
          },
        ],
      },
    ],
  });

describe('isValidMetaSignature', () => {
  const raw = Buffer.from('{"a":1}');
  it('accepts a correct HMAC of the raw body', () => expect(isValidMetaSignature(raw, sign('{"a":1}'), SECRET)).toBe(true));
  it('rejects a wrong secret, a tampered body, a missing or malformed header', () => {
    expect(isValidMetaSignature(raw, sign('{"a":1}', 'other'), SECRET)).toBe(false);
    expect(isValidMetaSignature(Buffer.from('{"a":2}'), sign('{"a":1}'), SECRET)).toBe(false);
    expect(isValidMetaSignature(raw, undefined, SECRET)).toBe(false);
    expect(isValidMetaSignature(raw, 'sha1=abcd', SECRET)).toBe(false);
    expect(isValidMetaSignature(raw, 'sha256=zz', SECRET)).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('removes tokens from text before it can be logged', () => {
    expect(redactSecrets('GET /x?access_token=EAABabc123&fields=id')).not.toContain('EAABabc123');
    expect(redactSecrets('bad token EAAGm0PX4ZCpsBAxxxxxxxxxxxxxxxxxxxx')).toContain('[redacted]');
  });
});

describe('extractWebhookItems', () => {
  it('splits a WhatsApp delivery into message and status items keyed by the phone number', () => {
    const items = extractWebhookItems(JSON.parse(waBody()));
    expect(items.map((i) => i.eventType)).toEqual(['message', 'status.delivered']);
    expect(items[0]).toMatchObject({ assetType: 'phone_number', assetId: 'PHONE1', fallback: { assetType: 'waba', assetId: 'WABA1' } });
  });
  it('never carries an organization id from the payload into a routing key', () => {
    for (const item of extractWebhookItems(JSON.parse(waBody()))) expect(JSON.stringify([item.assetType, item.assetId, item.fallback])).not.toContain('attacker');
  });
  it('handles Page messaging and Instagram events and ignores unknown objects', () => {
    expect(extractWebhookItems({ object: 'page', entry: [{ id: 'P1', messaging: [{ message: { mid: 'm' } }], changes: [{ field: 'leadgen' }] }] }).map((i) => i.eventType)).toEqual(['messaging', 'change.leadgen']);
    expect(extractWebhookItems({ object: 'instagram', entry: [{ id: 'IG1', changes: [{ field: 'comments' }] }] })[0]).toMatchObject({ assetType: 'instagram_account', assetId: 'IG1' });
    expect(extractWebhookItems({ object: 'user', entry: [{ id: '1' }] })).toEqual([]);
  });
  it('gives identical redeliveries the same event key and different events different keys', () => {
    const [a, b] = extractWebhookItems(JSON.parse(waBody()));
    expect(eventKeyFor('whatsapp_business_account', a)).toBe(eventKeyFor('whatsapp_business_account', extractWebhookItems(JSON.parse(waBody()))[0]));
    expect(eventKeyFor('whatsapp_business_account', a)).not.toBe(eventKeyFor('whatsapp_business_account', b));
  });
});

describe('MetaWebhookService', () => {
  function build(opts: { tokens?: string[]; secrets?: string[]; orgs?: Record<string, string[]>; seen?: Set<string> } = {}) {
    const seen = opts.seen ?? new Set<string>();
    const metaConfig = { allVerifyTokens: async () => opts.tokens ?? ['verify-me'], allAppSecrets: async () => opts.secrets ?? [SECRET] };
    const assetModel = { distinct: jest.fn(async (_f: string, q: { assetType: string; assetId: string; selected: boolean }) => opts.orgs?.[`${q.assetType}:${q.assetId}`] ?? []) };
    const connectionModel = { updateMany: jest.fn(async () => ({})) };
    const eventModel = {
      create: jest.fn(async (doc: { eventKey: string }) => {
        if (seen.has(doc.eventKey)) throw Object.assign(new Error('dup'), { code: 11000 });
        seen.add(doc.eventKey);
      }),
      findOne: jest.fn(async () => ({ status: 'processed' })),
      updateOne: jest.fn(async () => ({})),
    };
    const svc = new MetaWebhookService(metaConfig as never, assetModel as never, connectionModel as never, eventModel as never);
    return { svc, assetModel, connectionModel, eventModel };
  }

  describe('handshake', () => {
    it('echoes the challenge only for subscribe + a saved verify token', async () => {
      const { svc } = build();
      await expect(svc.verifyHandshake('subscribe', 'verify-me', '12345')).resolves.toBe('12345');
      await expect(svc.verifyHandshake('subscribe', 'wrong', '12345')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.verifyHandshake('unsubscribe', 'verify-me', '12345')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.verifyHandshake('subscribe', undefined, '12345')).rejects.toBeInstanceOf(ForbiddenException);
    });
    it('refuses everything when no verify token is configured', async () => {
      await expect(build({ tokens: [] }).svc.verifyHandshake('subscribe', '', 'c')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('ingest', () => {
    it('rejects a missing or invalid signature and writes nothing', async () => {
      const { svc, eventModel } = build();
      const raw = Buffer.from(waBody());
      await expect(svc.ingest(raw, undefined)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(svc.ingest(raw, sign(waBody(), 'nope'))).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(svc.ingest(undefined, sign(waBody()))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(eventModel.create).not.toHaveBeenCalled();
    });

    it('routes to the organization that selected the asset, not the one named in the body', async () => {
      const { svc, connectionModel, eventModel } = build({ orgs: { 'phone_number:PHONE1': ['org-real'] } });
      const res = await svc.ingest(Buffer.from(waBody()), sign(waBody()));
      expect(res).toEqual({ received: 2, processed: 2, duplicates: 0, unrouted: 0 });
      expect(connectionModel.updateMany).toHaveBeenCalledWith(expect.objectContaining({ organizationId: { $in: ['org-real'] } }), expect.anything());
      expect(JSON.stringify(eventModel.updateOne.mock.calls)).not.toContain('attacker-org');
    });

    it('falls back to the WhatsApp Business Account when the phone number is unknown', async () => {
      const { svc } = build({ orgs: { 'waba:WABA1': ['org-real'] } });
      expect((await svc.ingest(Buffer.from(waBody()), sign(waBody()))).processed).toBe(2);
    });

    it('marks events for unknown assets as unrouted', async () => {
      const { svc } = build();
      expect(await svc.ingest(Buffer.from(waBody()), sign(waBody()))).toEqual({ received: 2, processed: 0, duplicates: 0, unrouted: 2 });
    });

    it('drops a redelivered event instead of processing it twice', async () => {
      const seen = new Set<string>();
      const first = build({ orgs: { 'phone_number:PHONE1': ['o'] }, seen });
      await first.svc.ingest(Buffer.from(waBody()), sign(waBody()));
      const second = build({ orgs: { 'phone_number:PHONE1': ['o'] }, seen });
      expect(await second.svc.ingest(Buffer.from(waBody()), sign(waBody()))).toEqual({ received: 2, processed: 0, duplicates: 2, unrouted: 0 });
      expect(second.connectionModel.updateMany).not.toHaveBeenCalled();
    });
  });
});
