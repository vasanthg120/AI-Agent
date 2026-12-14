import { HttpService } from '@nestjs/axios';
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
import { toSyncText } from './business-profile-text';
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

    // Best-effort, never blocks the save — mirrors agent-roles.service.ts's
    // publish-source call: a Qdrant sync failure shouldn't prevent the user
    // from saving their profile edits.
    try {
      const token = this.jwt.sign({ sub: caller.sub, organizationId: caller.organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<{ documentId: string; chunkCount: number }>(
          `${this.pythonAgentUrl}/business-knowledge/profile/sync`,
          { organizationId: caller.organizationId, text: toSyncText(doc) },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      doc.vectorDocumentId = data.documentId;
      doc.vectorChunkCount = data.chunkCount;
      await doc.save();
    } catch (err) {
      this.logger.error(`Business profile Qdrant sync failed: ${(err as Error).message}`);
    }
    this.brief.knowledgeChanged(caller.organizationId, caller.sub);

    return { ...doc.toObject(), completenessPct: await this.insights.overallCompletenessPct(caller.organizationId) };
  }
}
