import { randomUUID } from 'crypto';
import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { AxiosError } from 'axios';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { ReservationService } from '../billing/reservation.service';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { toSyncText } from './business-profile-text';
import { RESTRICTED_AUDIENCES } from './knowledge-access';
import { BUSINESS_BRIEF_MAX_CHARS, BusinessBrief, BusinessBriefDocument } from './schemas/business-brief.schema';
import { BusinessKnowledgeDocument, BusinessKnowledgeDocumentDocument } from './schemas/business-knowledge-document.schema';
import { BusinessKnowledgeGridFsService } from './business-knowledge-gridfs.service';
import { BusinessProfile, BusinessProfileDocument } from './schemas/business-profile.schema';

/** Changes arriving together (a batch of uploads) produce one rewrite. */
const DEBOUNCE_MS = 20_000;
const MAX_DOCUMENTS = 40;
/** Website text read for the company's own voice. */
const VOICE_EXCERPT_CHARS = 4000;
const MAX_SOURCE_CHARS = 60_000;

export interface BusinessBriefView {
  text: string;
  enabled: boolean;
  source: 'auto' | 'edited';
  status: 'idle' | 'generating' | 'failed';
  error?: string;
  stale: boolean;
  generatedAt?: Date;
  editedAt?: Date;
  sourceCount: number;
  maxLength: number;
}

async function readText(stream: NodeJS.ReadableStream, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size >= max * 2) break;
  }
  return Buffer.concat(chunks).toString('utf8').slice(0, max);
}

// The business brief: a short description of the organization that every one
// of its AI agents receives on every turn (TenantAiConfigurationService.runtime
// → org-context.ts), so they know the business and speak as part of it without
// searching first. Details stay in the knowledge base, retrieved on demand.
//
// Written by the AI from the Business Knowledge (profile, active documents,
// website pages) and rewritten automatically — debounced — whenever that
// knowledge changes. An administrator may edit it: from then on their text is
// kept and the brief is only marked stale when the knowledge changes, until
// they ask for a fresh one.
@Injectable()
export class BusinessBriefService implements OnModuleDestroy {
  private readonly logger = new Logger(BusinessBriefService.name);
  private readonly pythonAgentUrl: string;
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    @InjectModel(BusinessBrief.name) private briefModel: Model<BusinessBriefDocument>,
    @InjectModel(BusinessProfile.name) private profileModel: Model<BusinessProfileDocument>,
    @InjectModel(BusinessKnowledgeDocument.name) private documentModel: Model<BusinessKnowledgeDocumentDocument>,
    @InjectModel(Organization.name) private orgModel: Model<OrganizationDocument>,
    private gridFs: BusinessKnowledgeGridFsService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private reservations: ReservationService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  onModuleDestroy(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async get(organizationId: string): Promise<BusinessBriefView> {
    const doc = await this.briefModel.findOne({ organizationId }).lean().exec();
    return {
      text: doc?.text ?? '',
      enabled: doc?.enabled !== false,
      source: doc?.source ?? 'auto',
      status: doc?.status ?? 'idle',
      error: doc?.error,
      stale: !!doc?.stale,
      generatedAt: doc?.generatedAt,
      editedAt: doc?.editedAt,
      sourceCount: doc?.sourceCount ?? 0,
      maxLength: BUSINESS_BRIEF_MAX_CHARS,
    };
  }

  /** What the AI receives (null when there is none, or it is switched off). */
  async forAgents(organizationId: string): Promise<string | null> {
    const doc = await this.briefModel.findOne({ organizationId }).select({ text: 1, enabled: 1 }).lean().exec();
    return doc && doc.enabled !== false && doc.text?.trim() ? doc.text : null;
  }

  /**
   * The Business Knowledge changed. An automatic brief is rewritten shortly
   * (one rewrite for a burst of changes); an edited one is only marked stale.
   * Never throws: callers are saves and background jobs.
   */
  knowledgeChanged(organizationId: string, userId: string): void {
    void this.briefModel
      .findOne({ organizationId })
      .select({ source: 1 })
      .lean()
      .exec()
      .then(async (doc) => {
        if (doc?.source === 'edited') {
          await this.briefModel.updateOne({ organizationId }, { $set: { stale: true } }).exec();
          return;
        }
        const pending = this.timers.get(organizationId);
        if (pending) clearTimeout(pending);
        const timer = setTimeout(() => {
          this.timers.delete(organizationId);
          void this.regenerate(organizationId, userId).catch((err: Error) => this.logger.warn(`Business brief rewrite failed (org=${organizationId}): ${err.message}`));
        }, DEBOUNCE_MS);
        timer.unref?.();
        this.timers.set(organizationId, timer);
      })
      .catch((err: Error) => this.logger.warn(`Business brief scheduling failed (org=${organizationId}): ${err.message}`));
  }

  async update(organizationId: string, userId: string, patch: { text?: string; enabled?: boolean }): Promise<BusinessBriefView> {
    const set: Partial<BusinessBrief> = {};
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.text !== undefined) {
      Object.assign(set, { text: patch.text.trim().slice(0, BUSINESS_BRIEF_MAX_CHARS), source: 'edited', stale: false, editedAt: new Date(), editedBy: userId, status: 'idle' });
    }
    await this.briefModel.updateOne({ organizationId }, { $set: set, $unset: patch.text !== undefined ? { error: '' } : {} }, { upsert: true }).exec();
    return this.get(organizationId);
  }

  /** Writes the brief again from the current knowledge (also discards an administrator's edit). */
  async regenerate(organizationId: string, userId: string): Promise<BusinessBriefView> {
    const { text: sources, count } = await this.collectSources(organizationId);
    if (!count) {
      await this.briefModel
        .updateOne({ organizationId }, { $set: { text: '', source: 'auto', stale: false, status: 'idle', sourceCount: 0 }, $unset: { error: '' } }, { upsert: true })
        .exec();
      return this.get(organizationId);
    }
    await this.briefModel.updateOne({ organizationId }, { $set: { status: 'generating' } }, { upsert: true }).exec();

    const requestId = randomUUID();
    try {
      await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, userId), userId, requestId, 'business-brief');
    } catch (err) {
      await this.briefModel.updateOne({ organizationId }, { $set: { status: 'failed', error: (err as Error).message.slice(0, 300) } }).exec();
      throw err;
    }
    try {
      const org = await this.orgModel.findById(organizationId).select({ name: 1 }).lean().exec();
      const token = this.jwt.sign({ sub: userId, organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<{ brief: string }>(
          `${this.pythonAgentUrl}/business-knowledge/brief`,
          { organizationName: org?.name ?? '', sources, requestId },
          { headers: { Authorization: `Bearer ${token}` }, timeout: 120_000 },
        ),
      );
      await this.reservations.settle(requestId);
      await this.briefModel
        .updateOne(
          { organizationId },
          { $set: { text: (data.brief ?? '').trim().slice(0, BUSINESS_BRIEF_MAX_CHARS), source: 'auto', stale: false, status: 'idle', generatedAt: new Date(), sourceCount: count }, $unset: { error: '', editedAt: '', editedBy: '' } },
        )
        .exec();
    } catch (err) {
      await this.reservations.release(requestId).catch(() => undefined);
      const detail = (err as AxiosError<{ detail?: unknown }>)?.response?.data?.detail;
      const message = typeof detail === 'string' ? detail : (err as Error).message;
      this.logger.error(`Business brief generation failed (org=${organizationId}): ${message}`);
      await this.briefModel.updateOne({ organizationId }, { $set: { status: 'failed', error: 'The brief couldn’t be written. Try again.' } }).exec();
    }
    return this.get(organizationId);
  }

  /** The material the brief is written from: the profile, each active document's summary, and website text for the company's voice. */
  async collectSources(organizationId: string): Promise<{ text: string; count: number }> {
    const [profile, docs] = await Promise.all([
      this.profileModel.findOne({ organizationId }).lean().exec(),
      this.documentModel
        // Every employee's AI reads the brief, so nothing only some of them may see goes into it.
        .find({ organizationId, status: { $ne: 'archived' }, processingStage: 'active', audience: { $nin: [...RESTRICTED_AUDIENCES] } })
        .sort({ updatedAt: -1 })
        .limit(MAX_DOCUMENTS)
        .select({ title: 1, originalFilename: 1, assetType: 1, audience: 1, department: 1, aiSummary: 1, keyTopics: 1, extractedEntities: 1, sourceKind: 1, gridFsFileId: 1, sourceUrl: 1 })
        .lean()
        .exec(),
    ]);
    const parts: string[] = [];
    let count = 0;
    const profileText = profile ? toSyncText(profile as BusinessProfile) : '';
    if (profileText.trim()) {
      parts.push(`BUSINESS PROFILE\n${profileText}`);
      count += 1;
    }
    for (const doc of docs) {
      const lines = [`DOCUMENT: ${doc.title ?? doc.originalFilename} (${String(doc.assetType).replace(/_/g, ' ')}${doc.audience === 'internal' ? ', internal' : ''}${doc.department ? `, ${doc.department}` : ''})`];
      if (doc.aiSummary) lines.push(`Summary: ${doc.aiSummary}`);
      if (doc.keyTopics?.length) lines.push(`Topics: ${doc.keyTopics.join(', ')}`);
      const entities = doc.extractedEntities && Object.keys(doc.extractedEntities).length ? JSON.stringify(doc.extractedEntities).slice(0, 800) : '';
      if (entities) lines.push(`Facts: ${entities}`);
      parts.push(lines.join('\n'));
      count += 1;
    }
    // The company's own writing, for its tone of voice.
    for (const doc of docs.filter((d) => d.sourceKind === 'link').slice(0, 2)) {
      try {
        const excerpt = await readText(this.gridFs.openDownloadStream(doc.gridFsFileId), VOICE_EXCERPT_CHARS);
        if (excerpt.trim()) parts.push(`WEBSITE TEXT (${doc.sourceUrl ?? doc.title})\n${excerpt}`);
      } catch (err) {
        this.logger.warn(`Website excerpt unreadable for brief: ${(err as Error).message}`);
      }
    }
    return { text: parts.join('\n\n').slice(0, MAX_SOURCE_CHARS), count };
  }
}
