import { HttpService } from '@nestjs/axios';
import { Cron } from '@nestjs/schedule';
import { ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { BusinessKnowledgeInsightsService } from './business-knowledge-insights.service';
import { BusinessProfile, BusinessProfileDocument } from './schemas/business-profile.schema';
import { UpsertBusinessProfileDto } from './dto/upsert-business-profile.dto';
import { toSyncParts } from './business-profile-text';
import { BusinessBriefService } from './business-brief.service';

function emptyProfile(organizationId: string) {
  return {
    organizationId,
    businessName: undefined,
    description: undefined,
    industry: undefined,
    website: undefined,
    branches: [],
    address: undefined,
    contactEmail: undefined,
    contactPhone: undefined,
    operatingHours: undefined,
    communicationTone: undefined,
    aiInstructions: undefined,
    products: [],
    services: [],
    brands: [],
    pricingPolicies: undefined,
    salesProcess: undefined,
    customerJourney: undefined,
    targetAudience: undefined,
    vision: undefined,
    mission: undefined,
    values: [],
    faqs: [],
    termsAndConditions: undefined,
    warrantyPolicy: undefined,
    refundPolicy: undefined,
    shippingPolicy: undefined,
    businessRules: undefined,
    standardOperatingProcedures: undefined,
    salesGuidelines: undefined,
    marketingGuidelines: undefined,
    internalPolicies: undefined,
    completenessPct: 0,
  };
}

@Injectable()
export class BusinessProfileService {
  private readonly logger = new Logger(BusinessProfileService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(BusinessProfile.name) private profileModel: Model<BusinessProfileDocument>,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private insights: BusinessKnowledgeInsightsService,
    private brief: BusinessBriefService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  async getOrDefault(organizationId: string) {
    const doc = await this.profileModel.findOne({ organizationId }).exec();
    const completenessPct = await this.insights.overallCompletenessPct(organizationId);
    if (!doc) return { ...emptyProfile(organizationId), completenessPct };
    return { ...doc.toObject(), completenessPct };
  }

  async upsert(caller: JwtPayload, dto: UpsertBusinessProfileDto) {
    const doc = await this.profileModel
      .findOneAndUpdate(
        { organizationId: caller.organizationId },
        { $set: { ...dto, lastUpdatedBy: caller.sub } },
        { upsert: true, new: true },
      )
      .exec();

    // Best-effort, never blocks the save: a failed sync is tried again within the hour (syncPending).
    await this.sync(doc, caller.sub).catch((err: Error) => this.logger.error(`Business profile Qdrant sync failed: ${err.message}`));
    this.brief.knowledgeChanged(caller.organizationId, caller.sub);

    return { ...doc.toObject(), completenessPct: await this.insights.overallCompletenessPct(caller.organizationId) };
  }

  /** Puts the profile in the AI's search, its customer-safe and internal halves kept apart. */
  private async sync(doc: BusinessProfileDocument, userId: string): Promise<void> {
    // Until this save is in the search, it is owed one.
    await this.profileModel.updateOne({ _id: doc._id }, { $unset: { audienceSyncedAt: '' } }).exec();
    const { customer, internal } = toSyncParts(doc);
    const token = this.jwt.sign({ sub: userId, organizationId: doc.organizationId }, { expiresIn: '5m' });
    const { data } = await firstValueFrom(
      this.http.post<{ documentId: string; chunkCount: number }>(
        `${this.pythonAgentUrl}/business-knowledge/profile/sync`,
        { organizationId: doc.organizationId, customerText: customer, internalText: internal },
        { headers: { Authorization: `Bearer ${token}` } },
      ),
    );
    doc.vectorDocumentId = data.documentId;
    doc.vectorChunkCount = data.chunkCount;
    doc.audienceSyncedAt = new Date();
    await doc.save();
  }

  /**
   * Profiles whose search copy is missing or from before it was split by audience. Until it is
   * split, none of the old copy is used to write to customers (python-agent fails closed), so this
   * is what gives customer emails the profile back after the upgrade. No AI cost: only indexing.
   */
  @Cron('20 * * * *')
  @ReportsJobFailures('business_profile_sync')
  async syncPending(): Promise<number> {
    const owed = await this.profileModel.find({ audienceSyncedAt: { $exists: false } }).sort({ updatedAt: -1 }).limit(50).exec();
    let synced = 0;
    for (const doc of owed) {
      try {
        await this.sync(doc, doc.lastUpdatedBy ?? 'system');
        synced++;
      } catch (err) {
        // The AI service is down: the rest wait for the next run.
        this.logger.warn(`Business profile sync stopped after ${synced} of ${owed.length}: ${(err as Error).message}`);
        break;
      }
    }
    return synced;
  }
}
