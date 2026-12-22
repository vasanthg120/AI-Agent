import { leadFields, leadToContact, MetaEventProcessor, whatsappText } from './meta-event-processor.service';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Tiny in-memory stand-in for a Mongoose model: equality, $in, $lte filters; upsert with $setOnInsert/$set. */
function fakeModel(rows: Row[] = []) {
  const match = (r: Row, q: Row) =>
    Object.entries(q).every(([k, v]) => {
      if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(r[k]);
      if (v && typeof v === 'object' && '$lte' in v) return r[k] <= v.$lte;
      return r[k] === v;
    });
  const apply = (r: Row, u: Row) => {
    Object.assign(r, u.$set ?? {});
  };
  const model = {
    rows,
    exists: jest.fn(async (q: Row) => (rows.find((r) => match(r, q)) ? { _id: 1 } : null)),
    findOne: jest.fn(async (q: Row) => rows.find((r) => match(r, q)) ?? null),
    updateOne: jest.fn(async (q: Row, u: Row, o: Row = {}) => {
      const hit = rows.find((r) => match(r, q));
      if (hit) {
        apply(hit, u);
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
      }
      if (o.upsert) {
        const plain = Object.fromEntries(Object.entries(q).filter(([, v]) => !(v && typeof v === 'object')));
        rows.push({ ...plain, ...(u.$setOnInsert ?? {}), ...(u.$set ?? {}) });
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }),
    updateMany: jest.fn(async (q: Row, u: Row) => {
      const hits = rows.filter((r) => match(r, q));
      hits.forEach((h) => apply(h, u));
      return { matchedCount: hits.length, modifiedCount: hits.length };
    }),
    findOneAndUpdate: jest.fn(async (q: Row, u: Row, o: Row = {}) => {
      let hit: Row | undefined = rows.find((r) => match(r, q));
      if (!hit && o.upsert) {
        const created: Row = { ...q, ...(u.$setOnInsert ?? {}), save: async () => undefined };
        rows.push(created);
        hit = created;
      }
      if (hit && !hit.save) hit.save = async () => undefined;
      return hit;
    }),
  };
  return model;
}

function build(opts: { assets?: Row[]; detail?: Row; graphError?: Error } = {}) {
  const messages = fakeModel();
  const leads = fakeModel();
  const assets = fakeModel(opts.assets ?? []);
  const graph = { get: jest.fn(async () => { if (opts.graphError) throw opts.graphError; return opts.detail ?? { field_data: [{ name: 'full_name', values: ['Asha Rao'] }, { name: 'email', values: ['asha@example.test'] }, { name: 'phone_number', values: ['+911234'] }] }; }) };
  const crm = { upsertContact: jest.fn(async () => ({ contact: { _id: 'contact-1' } })) };
  const dataSources = { resolveScope: jest.fn(async (org: string) => ({ organizationId: org, mode: 'default', sourceIds: ['n'], nativeSourceId: 'n' })) };
  const metaConfig = { findUsable: jest.fn(async () => ({ graphApiVersion: 'v21.0' })) };
  const encryption = { decrypt: (v: string) => `dec:${v}` };
  const proc = new MetaEventProcessor(graph as never, metaConfig as never, encryption as never, crm as never, dataSources as never, messages as never, leads as never, assets as never);
  return { proc, messages, leads, assets, graph, crm, dataSources };
}

const waAsset = (org: string) => ({ organizationId: org, productKey: 'whatsapp', assetType: 'phone_number', assetId: 'PH1', selected: true });
const waItem = (raw: Row, eventType = 'message') => ({ assetType: 'phone_number' as const, assetId: 'PH1', eventType, raw, products: ['whatsapp'] });

describe('pure helpers', () => {
  it('extracts text from the WhatsApp message types', () => {
    expect(whatsappText({ type: 'text', text: { body: 'hi' } })).toBe('hi');
    expect(whatsappText({ type: 'interactive', interactive: { button_reply: { title: 'Yes' } } })).toBe('Yes');
    expect(whatsappText({ type: 'image', image: { caption: 'cap' } })).toBe('cap');
    expect(whatsappText({ type: 'sticker' })).toBeUndefined();
  });
  it('maps lead form fields to a CRM contact', () => {
    expect(leadToContact(leadFields([{ name: 'Full_Name', values: ['A B'] }, { name: 'email', values: ['a@b.test'] }]))).toEqual({ name: 'A B', email: 'a@b.test', tags: ['meta-lead'] });
    expect(leadToContact({ first_name: 'A', last_name: 'B', phone: '1' })).toMatchObject({ name: 'A B', phone: '1' });
  });
});

describe('MetaEventProcessor — WhatsApp', () => {
  const inbound = { entryId: 'W', metadata: { phone_number_id: 'PH1' }, contacts: [{ profile: { name: 'Ravi' } }], message: { id: 'wamid.1', from: '9199', type: 'text', text: { body: 'price?' }, timestamp: '1700000000' } };

  it('stores an inbound message once, queued for the AI agent, in the owning organization only', async () => {
    const { proc, messages } = build({ assets: [waAsset('org-a')] });
    expect(await proc.process(waItem(inbound), ['org-a'])).toBe('handled');
    expect(await proc.process(waItem(inbound), ['org-a'])).toBe('handled'); // redelivery
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0]).toMatchObject({ organizationId: 'org-a', direction: 'in', contactId: '9199', contactName: 'Ravi', text: 'price?', handoff: 'pending', assetId: 'PH1' });
  });

  it('never writes for an organization that does not own the asset', async () => {
    const { proc, messages } = build({ assets: [waAsset('org-a')] });
    expect(await proc.process(waItem(inbound), ['org-b'])).toBe('ignored');
    expect(messages.rows).toHaveLength(0);
  });

  it('applies delivery statuses forward only, and records failures with Meta\'s error', async () => {
    const { proc, messages } = build({ assets: [waAsset('org-a')] });
    messages.rows.push({ organizationId: 'org-a', productKey: 'whatsapp', externalId: 'wamid.out', direction: 'out', status: 'sent' });
    const st = (status: string, extra: Row = {}) => waItem({ status: { id: 'wamid.out', status, ...extra } }, `status.${status}`);
    await proc.process(st('read'), ['org-a']);
    expect(messages.rows[0].status).toBe('read');
    expect(await proc.process(st('delivered'), ['org-a'])).toBe('ignored'); // would be a downgrade
    expect(messages.rows[0].status).toBe('read');
    await proc.process(st('failed', { errors: [{ code: 131026, title: 'Undeliverable' }] }), ['org-a']);
    expect(messages.rows[0]).toMatchObject({ status: 'failed', error: '131026 Undeliverable' });
  });

  it('does not touch another organization\'s message with the same id', async () => {
    const { proc, messages } = build({ assets: [waAsset('org-a')] });
    messages.rows.push({ organizationId: 'org-b', productKey: 'whatsapp', externalId: 'wamid.x', direction: 'out', status: 'sent' });
    await proc.process(waItem({ status: { id: 'wamid.x', status: 'read' } }, 'status.read'), ['org-a']);
    expect(messages.rows[0].status).toBe('sent');
  });
});

describe('MetaEventProcessor — Messenger / Instagram', () => {
  const pageAsset = { organizationId: 'org-a', productKey: 'messenger', assetType: 'page', assetId: 'PG1', selected: true };
  const item = (messaging: Row) => ({ assetType: 'page' as const, assetId: 'PG1', eventType: 'messaging', raw: { entryId: 'PG1', messaging }, products: ['messenger'] });

  it('records inbound messages and postbacks, ignores echoes', async () => {
    const { proc, messages } = build({ assets: [pageAsset] });
    await proc.process(item({ sender: { id: 'U1' }, timestamp: 1700000000000, message: { mid: 'm1', text: 'hello' } }), ['org-a']);
    await proc.process(item({ sender: { id: 'U1' }, timestamp: 1700000001000, postback: { mid: 'm2', title: 'Get started', payload: 'GS' } }), ['org-a']);
    expect(await proc.process(item({ sender: { id: 'PG1' }, message: { mid: 'm3', is_echo: true, text: 'ours' } }), ['org-a'])).toBe('ignored');
    expect(messages.rows.map((r) => [r.externalId, r.type, r.text])).toEqual([['m1', 'text', 'hello'], ['m2', 'postback', 'Get started']]);
  });

  it('turns delivery and read receipts into outbound message status', async () => {
    const { proc, messages } = build({ assets: [pageAsset] });
    messages.rows.push({ organizationId: 'org-a', productKey: 'messenger', externalId: 'out1', direction: 'out', status: 'sent', assetId: 'PG1', contactId: 'U1', occurredAt: new Date(1000) });
    await proc.process(item({ sender: { id: 'U1' }, delivery: { mids: ['out1'] } }), ['org-a']);
    expect(messages.rows[0].status).toBe('delivered');
    await proc.process(item({ sender: { id: 'U1' }, read: { watermark: 5000 } }), ['org-a']);
    expect(messages.rows[0].status).toBe('read');
  });
});

describe('MetaEventProcessor — Lead Ads', () => {
  const page = { organizationId: 'org-a', productKey: 'lead_ads', assetType: 'page', assetId: 'PG1', selected: true, encryptedAccessToken: 'tok' };
  const item = { assetType: 'page' as const, assetId: 'PG1', eventType: 'change.leadgen', products: ['lead_ads'], raw: { entryId: 'PG1', change: { field: 'leadgen', value: { leadgen_id: 'L1', page_id: 'PG1', form_id: 'F1', created_time: 1700000000 } } } };

  it('fetches the lead with the Page token, hands it to the CRM inside the workspace scope, and is idempotent', async () => {
    const { proc, leads, graph, crm } = build({ assets: [page] });
    expect(await proc.process(item, ['org-a'])).toBe('handled');
    expect(graph.get).toHaveBeenCalledWith(expect.stringContaining('/L1'), expect.anything(), 'dec:tok');
    expect(crm.upsertContact).toHaveBeenCalledWith('org-a', expect.objectContaining({ email: 'asha@example.test', tags: ['meta-lead'] }));
    expect(leads.rows[0]).toMatchObject({ status: 'handed_off', crmContactId: 'contact-1' });
    await proc.process(item, ['org-a']); // redelivery
    expect(leads.rows).toHaveLength(1);
    expect(crm.upsertContact).toHaveBeenCalledTimes(1);
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it('throws (so the event is retried) when Meta cannot be reached, and keeps the lead for the retry', async () => {
    const { proc, leads, crm } = build({ assets: [page], graphError: new Error('Meta down') });
    await expect(proc.process(item, ['org-a'])).rejects.toThrow('Meta down');
    expect(leads.rows[0]).toMatchObject({ status: 'new', error: 'Meta down' });
    expect(crm.upsertContact).not.toHaveBeenCalled();
  });

  it('does not process leads for an organization that did not select the page under Lead Ads', async () => {
    const { proc, leads } = build({ assets: [{ ...page, productKey: 'facebook_pages' }] });
    expect(await proc.process(item, ['org-a'])).toBe('ignored');
    expect(leads.rows).toHaveLength(0);
  });
});
