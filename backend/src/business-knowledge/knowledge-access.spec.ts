import { ServiceUnavailableException } from '@nestjs/common';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model } from 'mongoose';
import { of, throwError } from 'rxjs';
import { toSyncParts, toSyncText } from './business-profile-text';
import { BusinessKnowledgeDocumentsService } from './business-knowledge-documents.service';
import { BusinessProfileService } from './business-profile.service';
import { BusinessBriefService } from './business-brief.service';
import { readableBy } from './knowledge-access';
import { BusinessKnowledgeDocument, BusinessKnowledgeDocumentDocument, BusinessKnowledgeDocumentSchema } from './schemas/business-knowledge-document.schema';
import { BusinessProfile, BusinessProfileDocument, BusinessProfileSchema } from './schemas/business-profile.schema';

// Who may read which business knowledge. The AI's own search applies the same
// rule (python-agent/tests/test_knowledge_access.py); this is the app's side.
const ORG = `jest-knowledge-access-${Date.now()}`;
const OTHER = `${ORG}-other`;

describe('business knowledge audiences (real Mongo)', () => {
  let connection: Connection;
  let documents: Model<BusinessKnowledgeDocumentDocument>;
  let profiles: Model<BusinessProfileDocument>;
  let aiUp = true;
  const post = jest.fn((url: string, _body: Record<string, unknown>) =>
    aiUp ? of({ data: url.endsWith('/sync') ? { documentId: 'vec-profile', chunkCount: 2 } : {} }) : throwError(() => new Error('connect ECONNREFUSED')),
  );
  const jwt = { sign: () => 'token' };
  const config = { get: () => 'http://python' };
  const brief = { knowledgeChanged: jest.fn() };
  let service: BusinessKnowledgeDocumentsService;
  let profileService: BusinessProfileService;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const ref = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: BusinessKnowledgeDocument.name, schema: BusinessKnowledgeDocumentSchema },
          { name: BusinessProfile.name, schema: BusinessProfileSchema },
        ]),
      ],
    }).compile();
    documents = ref.get(getModelToken(BusinessKnowledgeDocument.name));
    profiles = ref.get(getModelToken(BusinessProfile.name));
    connection = documents.db;
    service = new BusinessKnowledgeDocumentsService(documents, {} as never, { post } as never, jwt as never, config as never, {} as never, brief as never, { log: async () => undefined } as never);
    profileService = new BusinessProfileService(profiles, { post } as never, jwt as never, config as never, { overallCompletenessPct: async () => 0 } as never, brief as never);
  });
  beforeEach(() => {
    aiUp = true;
    post.mockClear();
  });
  afterEach(async () => {
    await Promise.all([documents.deleteMany({ organizationId: { $in: [ORG, OTHER] } }), profiles.deleteMany({ organizationId: { $in: [ORG, OTHER] } })]);
  });
  afterAll(() => connection.close());

  const add = async (audience: string, over: Record<string, unknown> = {}): Promise<BusinessKnowledgeDocumentDocument> =>
    new documents({
      organizationId: ORG,
      title: `${audience} ${over.department ?? ''}`.trim(),
      originalFilename: `${audience}.pdf`,
      mimeType: 'application/pdf',
      fileFormat: 'pdf',
      fileSizeBytes: 10,
      gridFsFileId: 'f',
      uploadedBy: 'admin',
      assetType: 'sop',
      processingStage: 'active',
      status: 'active',
      vectorDocumentId: 'vec-1',
      audience,
      ...over,
    }).save();
  const titles = async (user: { roles: string[]; department?: string }) =>
    (await service.listFiltered(ORG, {}, readableBy(user as never))).items.map((d) => d.title).sort();

  it('an employee sees what everyone may, and only their own department’s restricted documents', async () => {
    for (const audience of ['internal', 'customer_facing', 'public', 'confidential']) await add(audience);
    await add('department_restricted', { department: 'Finance' });
    await add('department_restricted', { department: 'Sales' });
    await add('public', { organizationId: OTHER, title: 'another business' });

    expect(await titles({ roles: ['consultant'], department: ' finance ' })).toEqual(['customer_facing', 'department_restricted Finance', 'internal', 'public']);
    expect(await titles({ roles: ['consultant'] })).toEqual(['customer_facing', 'internal', 'public']);
    // A manager runs a team, not the business's confidential papers.
    expect(await titles({ roles: ['manager'], department: 'Sales' })).toEqual(['customer_facing', 'department_restricted Sales', 'internal', 'public']);
    expect(await titles({ roles: ['admin'] })).toHaveLength(6);
  });

  it('a search cannot widen what somebody may see, and neither can knowing a document’s id', async () => {
    const secret = await add('confidential', { title: 'Margins' });
    const employee = readableBy({ roles: ['consultant'], department: '.*' } as never);
    expect((await service.listFiltered(ORG, { search: 'Margins' } as never, employee)).items).toHaveLength(0);
    await expect(service.findOne(secret._id.toString(), ORG, employee)).rejects.toThrow(/not found/);
    await expect(service.findOne(secret._id.toString(), OTHER)).rejects.toThrow(/not found/);
    expect((await service.findOne(secret._id.toString(), ORG, readableBy({ roles: ['owner'] } as never))).title).toBe('Margins');
  });

  it('making a document confidential reaches the AI’s search first; if it cannot, nothing changes', async () => {
    const doc = await add('customer_facing', { title: 'Price list' });
    aiUp = false;
    await expect(service.update(doc._id.toString(), ORG, 'admin', { audience: 'confidential' } as never)).rejects.toThrow(ServiceUnavailableException);
    expect((await documents.findById(doc._id.toString()))!.audience).toBe('customer_facing');
    aiUp = true;
    await service.update(doc._id.toString(), ORG, 'admin', { audience: 'confidential' } as never);
    expect((await documents.findById(doc._id.toString()))!.audience).toBe('confidential');
    expect(post.mock.calls.at(-1)).toEqual([expect.stringMatching(/relabel$/), expect.objectContaining({ audience: 'confidential', documentId: 'vec-1' }), expect.anything()]);
  });

  it('a department-restricted document must say which department', async () => {
    const doc = await add('internal');
    await expect(service.update(doc._id.toString(), ORG, 'admin', { audience: 'department_restricted' } as never)).rejects.toThrow(/department/i);
    await service.update(doc._id.toString(), ORG, 'admin', { audience: 'department_restricted', department: 'Finance' } as never);
    expect(await documents.findById(doc._id.toString())).toMatchObject({ audience: 'department_restricted', department: 'Finance' });
  });

  it('the brief every employee’s AI reads is written without restricted documents', async () => {
    await add('internal', { title: 'Handbook' });
    await add('confidential', { title: 'Margins' });
    await add('department_restricted', { department: 'Finance', title: 'Payroll' });
    const nothing = {} as never;
    const briefs = new BusinessBriefService(nothing, nothing, nothing, nothing, nothing, nothing, nothing, config as never, nothing);
    Object.assign(briefs, { profileModel: profiles, documentModel: documents });
    const sources = (await briefs.collectSources(ORG)).text;
    expect(sources).toContain('Handbook');
    expect(sources).not.toMatch(/Margins|Payroll/);
  });

  describe('the business profile', () => {
    const profile = { businessName: 'Voltech', refundPolicy: '14 days', pricingPolicies: 'Floor margin 18%', internalPolicies: 'Never mention Acme', aiInstructions: 'Offer at most 10% off', salesGuidelines: 'Push the premium range' };

    it('is split: nothing about margins, rules or AI instructions is in the customer half', () => {
      const { customer, internal } = toSyncParts(profile as never);
      expect(customer).toContain('Voltech');
      expect(customer).toContain('14 days');
      for (const secret of ['18%', 'Acme', '10% off', 'premium']) {
        expect(customer).not.toContain(secret);
        expect(internal).toContain(secret);
      }
      expect(toSyncText(profile as never)).toBe(`${customer}\n${internal}`);
    });

    it('is sent in two halves, and one saved while the AI service was down is sent later', async () => {
      aiUp = false;
      await profileService.upsert({ sub: 'admin', organizationId: ORG } as never, profile as never);
      expect((await profiles.findOne({ organizationId: ORG }))!.audienceSyncedAt).toBeUndefined();
      aiUp = true;
      post.mockClear();
      // Other businesses in this database may be waiting too; only ours is looked at here.
      jest.spyOn(profiles, 'find').mockReturnValueOnce({ sort: () => ({ limit: () => ({ exec: () => profiles.where({ organizationId: ORG, audienceSyncedAt: { $exists: false } }).find().exec() }) }) } as never);
      expect(await profileService.syncPending()).toBe(1);
      const body = post.mock.calls[0][1] as { customerText: string; internalText: string };
      expect(body.customerText).not.toContain('18%');
      expect(body.internalText).toContain('18%');
      expect((await profiles.findOne({ organizationId: ORG }))!.audienceSyncedAt).toBeInstanceOf(Date);
    });
  });
});
