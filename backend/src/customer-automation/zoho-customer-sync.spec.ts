import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { of } from 'rxjs';
import { zohoMessageRecord } from '../customer-intelligence/customer-mail-messages';
import { ZohoCustomerSyncService } from './zoho-customer-sync.service';

const PREFIX = `zsync${Date.now().toString(36)}`;
const customerKeys = new Set(['gary@cust.example']);
const base = { organizationId: 'o1', userId: 'u1', mailboxEmail: 'Sales@Acme.in', customerKeys };

describe('zohoMessageRecord (pure)', () => {
  const row = (extra = {}) => ({ messageId: 77, threadId: 'T9', fromAddress: '"Gary" &lt;Gary@Cust.example&gt;', toAddress: '&lt;sales@acme.in&gt;', ccAddress: '', subject: 'Re: Quote &amp; terms', receivedTime: '1760000000000', sentDateTime: '1760000000000', summary: 'SECRET BODY SNIPPET', ...extra });

  it('keeps a customer reply: provider zoho, thread preserved, metadata only', () => {
    const rec = zohoMessageRecord({ ...base, direction: 'received' }, row())!;
    expect(rec).toMatchObject({ provider: 'zoho', mailboxEmail: 'sales@acme.in', externalMessageId: '77', threadId: 'T9', direction: 'received', fromAddress: 'gary@cust.example', customerAddresses: ['gary@cust.example'], subject: 'Re: Quote & terms' });
    expect(rec.at.getTime()).toBe(1_760_000_000_000);
    expect(JSON.stringify(rec)).not.toContain('SECRET BODY SNIPPET');
  });

  it('sent mail is matched on the recipient side; unrelated mail and bad rows are dropped', () => {
    const sent = zohoMessageRecord({ ...base, direction: 'sent' }, row({ fromAddress: 'sales@acme.in', toAddress: '&lt;gary@cust.example&gt;' }))!;
    expect(sent).toMatchObject({ direction: 'sent', customerAddresses: ['gary@cust.example'] });
    expect(zohoMessageRecord({ ...base, direction: 'received' }, row({ fromAddress: 'news@else.example' }))).toBeNull();
    expect(zohoMessageRecord({ ...base, direction: 'received' }, row({ messageId: undefined }))).toBeNull();
    expect(zohoMessageRecord({ ...base, direction: 'received' }, row({ receivedTime: 'abc', sentDateTime: undefined }))).toBeNull();
  });
});

describe('ZohoCustomerSyncService (real Mongo, mocked Zoho)', () => {
  let connection: Connection;
  let service: ZohoCustomerSyncService;
  const accessTokenFor = jest.fn();
  const recordSync = jest.fn();
  const invalidate = jest.fn();
  const http = { get: jest.fn() };
  const orgId = `${PREFIX}-org`;
  const now = new Date('2026-12-10T10:00:00Z');
  const ms = (d: string) => String(new Date(d).getTime());
  let connId: string;

  const rows = {
    inbox: [
      { messageId: 'm2', threadId: 'T1', fromAddress: '&lt;gary@cust.example&gt;', toAddress: '&lt;sales@acme.in&gt;', subject: 'Re: Quote', receivedTime: ms('2026-12-09T09:00:00Z'), summary: 'body' },
      { messageId: 'm3', threadId: 'T2', fromAddress: '&lt;spam@else.example&gt;', toAddress: '&lt;sales@acme.in&gt;', subject: 'Newsletter', receivedTime: ms('2026-12-09T08:00:00Z') },
    ],
    sent: [{ messageId: 'm1', threadId: 'T1', fromAddress: '&lt;sales@acme.in&gt;', toAddress: '&lt;gary@cust.example&gt;', subject: 'Quote', sentDateTime: ms('2026-12-08T09:00:00Z') }],
  };

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    const directory = { automationIndex: async () => ({ emailKeys: new Set(['gary@cust.example']) }), invalidate };
    service = new ZohoCustomerSyncService(connection, http as never, directory as never, { accessTokenFor, recordSync } as never);
    connId = (
      await connection.collection('zoho_mail_connections').insertOne({
        userId: `${PREFIX}-user`, organizationId: orgId, email: 'sales@acme.in', zohoAccountId: '555', accountsBaseUrl: 'https://accounts.zoho.in', mailBaseUrl: 'https://mail.zoho.in', status: 'connected', isActive: true,
      })
    ).insertedId.toString();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    accessTokenFor.mockResolvedValue('TOKEN');
    http.get.mockImplementation((url: string, opts: { params?: { folderId?: string; start?: number } }) => {
      if (url.endsWith('/folders')) return of({ data: { data: [{ folderId: '10', folderType: 'Inbox' }, { folderId: '20', folderType: 'Sent' }, { folderId: '30', folderType: 'Spam' }] } });
      const folder = opts.params?.folderId === '10' ? rows.inbox : opts.params?.folderId === '20' ? rows.sent : [];
      return of({ data: { data: opts.params?.start === 1 ? folder : [] } });
    });
  });

  afterAll(async () => {
    await connection.collection('zoho_mail_connections').deleteMany({ organizationId: orgId });
    await connection.collection('customer_mail_messages').deleteMany({ organizationId: orgId });
    await connection.collection('customer_zoho_mail_sync_state').deleteMany({ organizationId: orgId });
    await connection.close();
  });

  it('syncs only customer mail, from the mailbox’s own regional host, with the Zoho-oauthtoken header, without bodies', async () => {
    const res = await service.syncConnection(connId, now);
    expect(res).toMatchObject({ status: 'ok', seen: 3, stored: 2 });
    const calls = http.get.mock.calls;
    expect(calls.every(([url]) => String(url).startsWith('https://mail.zoho.in/api/accounts/555/'))).toBe(true);
    expect(calls.every(([, o]) => o.headers.Authorization === 'Zoho-oauthtoken TOKEN')).toBe(true);
    expect(calls.some(([url]) => /\/content|attachments|\/send/.test(String(url)))).toBe(false);
    const stored = await connection.collection('customer_mail_messages').find({ organizationId: orgId }).toArray();
    expect(stored.map((s) => s.externalMessageId).sort()).toEqual(['m1', 'm2']);
    expect(stored.every((s) => s.provider === 'zoho' && s.mailboxEmail === 'sales@acme.in')).toBe(true);
    expect(stored.find((s) => s.externalMessageId === 'm2')).toMatchObject({ direction: 'received', threadId: 'T1' });
    expect(JSON.stringify(stored)).not.toContain('body');
    expect(invalidate).toHaveBeenCalledWith(orgId);
    expect(recordSync).toHaveBeenCalledWith(connId, { ok: true, error: undefined });
  });

  it('re-running never duplicates (upsert on the Zoho message id), and the checkpoint advances', async () => {
    await service.syncConnection(connId, new Date(now.getTime() + 20 * 60_000));
    await service.syncConnection(connId, new Date(now.getTime() + 40 * 60_000));
    expect(await connection.collection('customer_mail_messages').countDocuments({ organizationId: orgId })).toBe(2);
    const state = await connection.collection('customer_zoho_mail_sync_state').findOne({ connectionId: connId });
    expect(state).toMatchObject({ organizationId: orgId, lastStatus: 'ok' });
    expect(state!.checkpointMs).toBeGreaterThan(now.getTime());
  });

  it('a revoked mailbox is reported needs_reauth and Zoho is never called', async () => {
    accessTokenFor.mockResolvedValueOnce(null);
    await connection.collection('customer_zoho_mail_sync_state').updateOne({ connectionId: connId }, { $unset: { leaseUntil: '' } });
    const res = await service.syncConnection(connId, new Date(now.getTime() + 60 * 60_000));
    expect(res.status).toBe('needs_reauth');
    expect(http.get).not.toHaveBeenCalled();
  });

  it('a mailbox whose saved region was tampered with is not synced', async () => {
    const bad = (await connection.collection('zoho_mail_connections').insertOne({ userId: `${PREFIX}-user`, organizationId: orgId, email: 'evil@acme.in', zohoAccountId: '666', accountsBaseUrl: 'https://accounts.evil.com', mailBaseUrl: 'https://mail.evil.com', status: 'connected' })).insertedId.toString();
    const res = await service.syncConnection(bad, now);
    expect(res.status).toBe('error');
    expect(http.get).not.toHaveBeenCalled();
  });

  it('syncUser only touches that user’s own mailboxes; an unknown user syncs nothing', async () => {
    expect(await service.syncUser(`${PREFIX}-nobody`)).toEqual([]);
    expect(http.get).not.toHaveBeenCalled();
  });

  it('a mailbox with no organization is skipped, never attributed to a guess', async () => {
    const orphan = (await connection.collection('zoho_mail_connections').insertOne({ userId: new Types.ObjectId().toString(), email: 'o@acme.in', zohoAccountId: '777', accountsBaseUrl: 'https://accounts.zoho.in', mailBaseUrl: 'https://mail.zoho.in', status: 'connected' })).insertedId.toString();
    expect((await service.syncConnection(orphan, now)).status).toBe('no_organization');
    await connection.collection('zoho_mail_connections').deleteOne({ _id: new Types.ObjectId(orphan) });
  });

  it('a Zoho 401 mid-sync marks the run needs_reauth', async () => {
    await connection.collection('customer_zoho_mail_sync_state').updateOne({ connectionId: connId }, { $unset: { leaseUntil: '' } });
    http.get.mockImplementation(() => { throw Object.assign(new Error('Unauthorized'), { response: { status: 401 } }); });
    expect((await service.syncConnection(connId, new Date(now.getTime() + 120 * 60_000))).status).toBe('needs_reauth');
  });
});
