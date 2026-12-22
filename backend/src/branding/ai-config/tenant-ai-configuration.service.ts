import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AgentRolesService } from '../../agent-roles/agent-roles.service';
import { Organization, OrganizationDocument, isOrganizationBlocked } from '../../organizations/schemas/organization.schema';
import { TenantBrandingResolver } from '../tenant-branding.resolver';
import { BrandingAuditService } from '../branding-audit.service';
import { BrandingEntitlementService } from '../branding-entitlement.service';
import { SaveAiConfigurationDto } from '../dto/ai-configuration.dto';
import { industryTemplate } from '../industry/industry-templates';
import { IndustryConfiguration, IndustryConfigurationDocument } from '../schemas/industry-configuration.schema';
import {
  AiModelTier,
  TenantAiConfiguration,
  TenantAiConfigurationDocument,
} from '../schemas/tenant-ai-configuration.schema';
import { renderOrgContext } from './org-context';
import { BusinessBrief, BusinessBriefDocument } from '../../business-knowledge/schemas/business-brief.schema';

export interface AiConfigurationView {
  tone: TenantAiConfiguration['tone'];
  assistantName?: string;
  instructions: string;
  glossary: TenantAiConfiguration['glossary'];
  useIndustryContext: boolean;
  defaultModelTier: AiModelTier | null;
  disabledAgents: string[];
  version: number;
  updatedAt?: Date;
}

export interface AiRuntimeConfiguration {
  contextBlock: string | null;
  disabledAgents: string[];
  defaultModelTier: AiModelTier | null;
  version: number;
}

const DEFAULTS: AiConfigurationView = {
  tone: 'professional',
  instructions: '',
  glossary: [],
  useIndustryContext: true,
  defaultModelTier: null,
  disabledAgents: [],
  version: 0,
};

// The organization's own AI configuration. Saved here, and served — with the
// plan applied — to python-agent by runtime(), which is the only way it reaches
// the model. Everything is keyed by the organization of the person (or the
// service token) asking; no route takes an organization id from the request.
@Injectable()
export class TenantAiConfigurationService {
  constructor(
    @InjectModel(TenantAiConfiguration.name) private readonly configModel: Model<TenantAiConfigurationDocument>,
    @InjectModel(IndustryConfiguration.name) private readonly industryModel: Model<IndustryConfigurationDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(BusinessBrief.name) private readonly briefModel: Model<BusinessBriefDocument>,
    private readonly agentRoles: AgentRolesService,
    private readonly entitlements: BrandingEntitlementService,
    private readonly audit: BrandingAuditService,
    private readonly branding: TenantBrandingResolver,
  ) {}

  async get(organizationId: string) {
    const [doc, caps, agents] = await Promise.all([
      this.configModel.findOne({ organizationId }).lean().exec(),
      this.entitlements.capabilities(organizationId),
      this.agentRoles.listAll(organizationId),
    ]);
    const configuration = doc ? this.view(doc) : { ...DEFAULTS };
    return {
      configuration,
      capabilities: { customAi: caps.customAi, modelSelection: caps.modelSelection },
      agents: agents.map((a) => ({ slug: a.slug, name: a.name, builtin: a.builtin, status: a.status })),
      preview: (await this.runtime(organizationId)).contextBlock,
    };
  }

  async save(organizationId: string, userId: string, dto: SaveAiConfigurationDto) {
    const caps = await this.entitlements.capabilities(organizationId);
    const usesCustom = !!dto.instructions.trim() || dto.glossary.length > 0 || !!dto.assistantName?.trim() || dto.tone !== 'professional';
    if (usesCustom && !caps.customAi) {
      throw new ForbiddenException('Custom AI personality and instructions aren’t included in your plan.');
    }
    if (dto.defaultModelTier && !caps.modelSelection) {
      throw new ForbiddenException('Choosing the AI model isn’t included in your plan.');
    }
    const known = new Set((await this.agentRoles.listAll(organizationId)).map((a) => a.slug));
    const unknown = dto.disabledAgents.filter((slug) => !known.has(slug));
    if (unknown.length) throw new BadRequestException(`Unknown AI agents: ${unknown.join(', ')}.`);

    const set = {
      tone: dto.tone,
      assistantName: dto.assistantName?.trim() || undefined,
      instructions: dto.instructions.trim(),
      glossary: dto.glossary.map((g) => ({ term: g.term.trim(), meaning: g.meaning.trim() })),
      useIndustryContext: dto.useIndustryContext,
      defaultModelTier: dto.defaultModelTier ?? null,
      disabledAgents: [...new Set(dto.disabledAgents)],
      updatedBy: userId,
    };
    let saved: TenantAiConfigurationDocument | null;
    try {
      saved = await this.configModel
        .findOneAndUpdate({ organizationId, version: dto.expectedVersion }, { $set: set, $inc: { version: 1 } }, { new: true, upsert: dto.expectedVersion === 0 })
        .exec();
    } catch (err) {
      // An upsert for version 0 when the organization already has a saved configuration.
      if ((err as { code?: number }).code === 11000) saved = null;
      else throw err;
    }
    if (!saved) throw new ConflictException('The AI configuration was changed by someone else since you opened it. Reload to see their changes.');

    void this.audit.record(
      organizationId,
      userId,
      'ai_config.updated',
      {
        version: saved.version,
        tone: set.tone,
        instructionsLength: set.instructions.length,
        glossaryTerms: set.glossary.length,
        defaultModelTier: set.defaultModelTier,
        disabledAgents: set.disabledAgents,
      },
      '/v1/ai-configuration',
    );
    return this.get(organizationId);
  }

  /** What python-agent applies on a chat turn, for the organization in the service token. */
  async runtime(organizationId: string): Promise<AiRuntimeConfiguration> {
    const [org, doc, industry, caps, brief, product] = await Promise.all([
      this.orgModel.findById(organizationId).select({ name: 1, status: 1 }).lean().exec(),
      this.configModel.findOne({ organizationId }).lean().exec(),
      this.industryModel.findOne({ organizationId }).lean().exec(),
      this.entitlements.capabilities(organizationId),
      this.briefModel.findOne({ organizationId }).select({ text: 1, enabled: 1, sourceCount: 1 }).lean().exec(),
      this.branding.productIdentity(organizationId),
    ]);
    if (!org || isOrganizationBlocked(org.status)) return { contextBlock: null, disabledAgents: [], defaultModelTier: null, version: 0 };
    const template = industry ? industryTemplate(industry.industryId) : undefined;
    const contextBlock = renderOrgContext({
      organizationName: org.name,
      productName: product.whiteLabel ? product.name : undefined,
      industry: industry && template ? { template, terminology: industry.terminology ?? {}, enabledWorkflows: industry.enabledWorkflows ?? [], humanReviewRequired: !!industry.humanReviewRequired } : null,
      ai: doc ? { tone: doc.tone, assistantName: doc.assistantName, instructions: doc.instructions, glossary: doc.glossary ?? [], useIndustryContext: doc.useIndustryContext !== false } : null,
      customAi: caps.customAi,
      // Business Knowledge is its own feature: the brief reaches agents whatever the AI-configuration plan.
      knowledge: brief ? { available: (brief.sourceCount ?? 0) > 0 || !!brief.text?.trim(), brief: brief.enabled !== false ? brief.text : null } : null,
    });
    return {
      contextBlock,
      disabledAgents: doc?.disabledAgents ?? [],
      defaultModelTier: caps.modelSelection ? (doc?.defaultModelTier ?? null) : null,
      version: doc?.version ?? 0,
    };
  }

  private view(doc: TenantAiConfiguration & { updatedAt?: Date }): AiConfigurationView {
    return {
      tone: doc.tone,
      assistantName: doc.assistantName,
      instructions: doc.instructions ?? '',
      glossary: doc.glossary ?? [],
      useIndustryContext: doc.useIndustryContext !== false,
      defaultModelTier: doc.defaultModelTier ?? null,
      disabledAgents: doc.disabledAgents ?? [],
      version: doc.version ?? 0,
      updatedAt: doc.updatedAt,
    };
  }
}
