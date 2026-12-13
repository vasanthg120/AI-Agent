import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { AgentRolesService } from '../../agent-roles/agent-roles.service';
import { OrganizationsService } from '../../organizations/organizations.service';
import { BrandingAuditService } from '../branding-audit.service';
import { SaveIndustryConfigurationDto } from '../dto/industry.dto';
import { IndustryConfiguration, IndustryConfigurationDocument } from '../schemas/industry-configuration.schema';
import { INDUSTRY_TEMPLATES, IndustryTemplate, TERM_KEYS, industryTemplate } from './industry-templates';

export interface OnboardingStep {
  id: 'industry' | 'branding' | 'ai' | 'knowledge' | 'integrations' | 'domain' | 'publish';
  title: string;
  description: string;
  done: boolean;
}

// Applies and keeps an organization's industry setup. Templates only fill in
// starting values; every list here is the organization's own afterwards.
@Injectable()
export class IndustryTemplateService {
  private readonly logger = new Logger(IndustryTemplateService.name);

  constructor(
    @InjectModel(IndustryConfiguration.name) private readonly configModel: Model<IndustryConfigurationDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly agentRoles: AgentRolesService,
    private readonly organizations: OrganizationsService,
    private readonly audit: BrandingAuditService,
  ) {}

  catalog() {
    return INDUSTRY_TEMPLATES.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      regulated: t.regulated,
      humanReviewRequired: t.humanReviewRequired,
      agentCount: t.agents.length,
      workflowCount: t.workflows.length,
    }));
  }

  template(id: string): IndustryTemplate {
    const template = industryTemplate(id);
    if (!template) throw new NotFoundException('Unknown industry.');
    return template;
  }

  async getConfiguration(organizationId: string) {
    const config = await this.configModel.findOne({ organizationId }).lean().exec();
    return { configuration: config ?? null, template: config ? industryTemplate(config.industryId) ?? null : null };
  }

  async save(organizationId: string, userId: string, dto: SaveIndustryConfigurationDto) {
    const template = this.template(dto.industryId);
    const only = (field: string, values: string[], allowed: string[]) => {
      const unknown = values.filter((v) => !allowed.includes(v));
      if (unknown.length) throw new BadRequestException(`Unknown ${field}: ${unknown.join(', ')}.`);
      return [...new Set(values)];
    };
    const terminology: Record<string, string> = {};
    for (const [key, value] of Object.entries(dto.terminology ?? {})) {
      if (!(TERM_KEYS as readonly string[]).includes(key)) throw new BadRequestException(`Unknown term: ${key}.`);
      const word = typeof value === 'string' ? value.trim() : '';
      if (!word) continue;
      if (word.length > 40 || /[\r\n<>]/.test(word)) throw new BadRequestException('Terms are one line of at most 40 characters, without < or >.');
      terminology[key] = word;
    }
    const existing = await this.configModel.findOne({ organizationId }).lean().exec();
    const update = {
      industryId: template.id,
      enabledWorkflows: only('workflows', dto.enabledWorkflows, template.workflows.map((w) => w.id)),
      enabledAgents: only('agents', dto.enabledAgents, template.agents.map((a) => a.id)),
      terminology,
      kpis: only('KPIs', dto.kpis, template.kpis.map((k) => k.id)),
      reportingTemplates: only('reports', dto.reportingTemplates, template.reportingTemplates.map((r) => r.id)),
      // A regulated template's review requirement can be kept or added, never removed.
      humanReviewRequired: template.humanReviewRequired || dto.humanReviewRequired === true,
      updatedBy: userId,
    };
    const saved = await this.configModel.findOneAndUpdate({ organizationId }, { $set: update }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean().exec();
    void this.audit.record(organizationId, userId, 'industry.updated', {
      industryId: template.id,
      previousIndustryId: existing?.industryId,
      workflows: update.enabledWorkflows.length,
      agents: update.enabledAgents.length,
    });
    return { configuration: saved, template };
  }

  /** Fills the configuration from a template; optionally creates its AI roles as drafts. */
  async apply(organizationId: string, userId: string, industryId: string, createAgents: boolean) {
    const template = this.template(industryId);
    const existing = await this.configModel.findOne({ organizationId }).lean().exec();
    const appliedAgentRoles: Record<string, string> = { ...(existing?.appliedAgentRoles ?? {}) };
    const created: string[] = [];

    if (createAgents) {
      const current = await this.agentRoles.listAll(organizationId);
      const liveIds = new Set(current.map((r) => ('_id' in r ? String(r._id) : '')).filter(Boolean));
      for (const agent of template.agents) {
        // Applying twice never duplicates: a role made from this template agent that still exists is kept.
        const key = `${template.id}:${agent.id}`;
        if (appliedAgentRoles[key] && liveIds.has(appliedAgentRoles[key])) continue;
        const role = await this.agentRoles.createManual(userId, organizationId, {
          name: agent.name,
          department: agent.department,
          description: agent.description,
          systemPrompt: agent.systemPrompt,
        });
        appliedAgentRoles[key] = String(role._id);
        created.push(agent.name);
      }
    }

    const saved = await this.configModel
      .findOneAndUpdate(
        { organizationId },
        {
          $set: {
            industryId: template.id,
            enabledWorkflows: template.workflows.map((w) => w.id),
            enabledAgents: template.agents.map((a) => a.id),
            terminology: { ...template.terminology },
            kpis: template.kpis.map((k) => k.id),
            reportingTemplates: template.reportingTemplates.map((r) => r.id),
            humanReviewRequired: template.humanReviewRequired,
            appliedAgentRoles,
            updatedBy: userId,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )
      .lean()
      .exec();

    // Regulated industries: a person reviews the AI's plan before it acts —
    // the existing workflow control python-agent already enforces.
    let planReviewEnabled = false;
    if (template.humanReviewRequired) {
      await this.organizations.updateDynamicAgentsSettings(organizationId, { workflow: { requirePlanReview: true } }, userId);
      planReviewEnabled = true;
    }

    void this.audit.record(organizationId, userId, 'industry.template_applied', {
      industryId: template.id,
      createdAgents: created,
      planReviewEnabled,
    });
    return { configuration: saved, template, createdAgents: created, planReviewEnabled };
  }

  /** The setup checklist, from the organization's real state (nothing self-reported). */
  async onboarding(organizationId: string, state: { brandingPublished: boolean; aiConfigured: boolean; domainVerified: boolean }): Promise<OnboardingStep[]> {
    const [industry, documents, integrations] = await Promise.all([
      this.configModel.exists({ organizationId }),
      this.count('business_knowledge_documents', { organizationId }),
      this.count('integration_credentials', { organizationId }),
    ]);
    return [
      { id: 'industry', title: 'Choose your industry', description: 'Start from the template closest to your business.', done: !!industry },
      { id: 'branding', title: 'Set up your brand', description: 'Logo, colours and how your team sees the platform.', done: state.brandingPublished },
      { id: 'ai', title: 'Configure your AI', description: 'Tone, instructions and the words your business uses.', done: state.aiConfigured },
      { id: 'knowledge', title: 'Add business knowledge', description: 'Upload documents the AI should know.', done: documents > 0 },
      { id: 'integrations', title: 'Connect your tools', description: 'CRM, email and accounting.', done: integrations > 0 },
      { id: 'domain', title: 'Connect a custom domain', description: 'Optional, when your plan includes it.', done: state.domainVerified },
      { id: 'publish', title: 'Publish your experience', description: 'Make your branding live for your team.', done: state.brandingPublished },
    ];
  }

  private async count(collection: string, filter: Record<string, unknown>): Promise<number> {
    try {
      return await this.connection.collection(collection).countDocuments(filter, { limit: 1 });
    } catch (err) {
      this.logger.warn(`Onboarding count on ${collection} failed: ${(err as Error).message}`);
      return 0;
    }
  }
}
