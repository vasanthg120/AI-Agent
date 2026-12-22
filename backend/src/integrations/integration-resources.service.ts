import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CreateEndpointDto } from './dto/create-endpoint.dto';
import { CreateResourceDto } from './dto/create-resource.dto';
import { ManifestModuleDto } from './dto/import-connector-manifest.dto';
import { IntegrationsService } from './integrations.service';
import { IntegrationEndpoint, IntegrationEndpointDocument } from './schemas/integration-endpoint.schema';
import { IntegrationResource, IntegrationResourceDocument } from './schemas/integration-resource.schema';

export interface CapabilityEndpoint {
  key: string;
  name: string;
  method: string;
  path: string;
  description?: string;
}

export interface CapabilityResource {
  key: string;
  name: string;
  description?: string;
  endpoints: CapabilityEndpoint[];
}

export interface ProviderCapabilities {
  provider: string;
  resources: CapabilityResource[];
}

/** A built-in connector's own read-only resources (see syncProviderResources). */
export interface ProviderResourceDefinition {
  key: string;
  name: string;
  description?: string;
  endpoints: { key: string; name: string; path: string; description?: string; queryParams?: string[] }[];
}

// CRUD for the resource/endpoint metadata the Dynamic Executor
// (dynamic-executor.service.ts) runs against, plus the read-only
// capabilities listing the AI's integration_capabilities tool consumes.
// Deliberately separate from IntegrationsService (which owns the
// credential/auth side) and DynamicExecutorService (which owns actually
// calling out) — this only owns the metadata admins configure.
@Injectable()
export class IntegrationResourcesService {
  constructor(
    @InjectModel(IntegrationResource.name) private resourceModel: Model<IntegrationResourceDocument>,
    @InjectModel(IntegrationEndpoint.name) private endpointModel: Model<IntegrationEndpointDocument>,
    private integrationsService: IntegrationsService,
  ) {}

  private async requireIntegration(organizationId: string, provider: string) {
    const auth = await this.integrationsService.resolveAuth(organizationId, provider);
    if (!auth) throw new NotFoundException(`No integration connected for provider "${provider}".`);
    return auth;
  }

  async listResources(organizationId: string, provider: string) {
    const auth = await this.requireIntegration(organizationId, provider);
    return this.resourceModel.find({ integrationId: auth.integrationId }).sort({ createdAt: 1 });
  }

  async createResource(organizationId: string, provider: string, dto: CreateResourceDto) {
    const auth = await this.requireIntegration(organizationId, provider);
    return this.resourceModel.create({
      organizationId,
      integrationId: auth.integrationId,
      name: dto.name,
      key: dto.key,
      description: dto.description,
    });
  }

  async deleteResource(organizationId: string, provider: string, resourceKey: string) {
    const auth = await this.requireIntegration(organizationId, provider);
    const resource = await this.resourceModel.findOne({ integrationId: auth.integrationId, key: resourceKey });
    if (!resource) throw new NotFoundException(`Resource "${resourceKey}" not found.`);
    await this.endpointModel.deleteMany({ resourceId: resource._id });
    await this.resourceModel.deleteOne({ _id: resource._id });
  }

  private async requireResource(organizationId: string, provider: string, resourceKey: string) {
    const auth = await this.requireIntegration(organizationId, provider);
    const resource = await this.resourceModel.findOne({ integrationId: auth.integrationId, key: resourceKey });
    if (!resource) throw new NotFoundException(`Resource "${resourceKey}" not found.`);
    return { auth, resource };
  }

  async listEndpoints(organizationId: string, provider: string, resourceKey: string) {
    const { resource } = await this.requireResource(organizationId, provider, resourceKey);
    return this.endpointModel.find({ resourceId: resource._id }).sort({ createdAt: 1 });
  }

  async createEndpoint(organizationId: string, provider: string, resourceKey: string, dto: CreateEndpointDto) {
    const { auth, resource } = await this.requireResource(organizationId, provider, resourceKey);
    return this.endpointModel.create({
      organizationId,
      integrationId: auth.integrationId,
      resourceId: resource._id,
      ...dto,
    });
  }

  async deleteEndpoint(organizationId: string, provider: string, resourceKey: string, endpointKey: string) {
    const { resource } = await this.requireResource(organizationId, provider, resourceKey);
    const result = await this.endpointModel.deleteOne({ resourceId: resource._id, key: endpointKey });
    if (result.deletedCount === 0) throw new NotFoundException(`Endpoint "${endpointKey}" not found.`);
  }

  /** Bulk-creates one IntegrationResource per manifest module and one
   * IntegrationEndpoint per module's action — the single-shot alternative to
   * clicking through createResource/createEndpoint one at a time via the
   * builder UI above. Assumes the credential (IntegrationCredential) for
   * `provider` already exists — the import route always connects it first.
   * An honest pass-through of whatever method/path/description the manifest
   * specifies; never reshapes or "corrects" it. */
  async importManifestModules(
    organizationId: string,
    provider: string,
    modules: ManifestModuleDto[],
  ): Promise<{ resourcesCreated: number; endpointsCreated: number }> {
    const auth = await this.requireIntegration(organizationId, provider);

    let resourcesCreated = 0;
    let endpointsCreated = 0;

    for (const mod of modules) {
      let resource: IntegrationResourceDocument;
      try {
        resource = await this.resourceModel.create({
          organizationId,
          integrationId: auth.integrationId,
          name: mod.module,
          key: mod.module,
        });
      } catch (err) {
        if (this.isDuplicateKeyError(err)) {
          throw new ConflictException(
            `Module "${mod.module}" already exists for "${provider}" — disconnect it first to re-import, or ` +
              'choose a different integration name.',
          );
        }
        throw err;
      }
      resourcesCreated++;

      if (mod.actions.length > 0) {
        try {
          await this.endpointModel.insertMany(
            mod.actions.map((action) => ({
              organizationId,
              integrationId: auth.integrationId,
              resourceId: resource._id,
              name: action.name,
              key: action.name,
              method: action.method,
              path: action.path,
              description: action.description,
            })),
          );
        } catch (err) {
          if (this.isDuplicateKeyError(err)) {
            throw new ConflictException(`Duplicate action name(s) within module "${mod.module}".`);
          }
          throw err;
        }
        endpointsCreated += mod.actions.length;
      }
    }

    return { resourcesCreated, endpointsCreated };
  }

  /** Registers a built-in connector's own GET endpoints, so connecting it is all the AI agent needs to read from it.
   * Safe to repeat on every reconnect; resources an admin added by hand are left alone. */
  async syncProviderResources(organizationId: string, provider: string, definitions: ProviderResourceDefinition[]): Promise<void> {
    const { integrationId } = await this.requireIntegration(organizationId, provider);
    for (const { endpoints, key, name, description } of definitions) {
      const resource = await this.resourceModel.findOneAndUpdate({ integrationId, key }, { $set: { organizationId, name, description } }, { upsert: true, new: true });
      for (const endpoint of endpoints) {
        await this.endpointModel.updateOne(
          { resourceId: resource._id, key: endpoint.key },
          {
            $set: {
              organizationId,
              integrationId,
              name: endpoint.name,
              method: 'GET',
              path: endpoint.path,
              description: endpoint.description,
              queryParams: (endpoint.queryParams ?? []).map((param) => ({ name: param, required: false })),
            },
          },
          { upsert: true },
        );
      }
    }
  }

  /** Removes everything configured for a provider. Call before the credential itself is deleted: its id is the key. */
  async removeProviderResources(organizationId: string, provider: string): Promise<void> {
    const connected = (await this.integrationsService.listConnected(organizationId)).find((c) => c.provider === provider);
    if (!connected) return;
    await this.endpointModel.deleteMany({ organizationId, integrationId: connected.integrationId });
    await this.resourceModel.deleteMany({ organizationId, integrationId: connected.integrationId });
  }

  private isDuplicateKeyError(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
  }

  /** Everything connected for this org, with its resources/endpoints —
   * consumed by GET /integrations/capabilities (browser + the
   * integration_capabilities AI tool via python-agent's bridge). */
  async listCapabilities(organizationId: string, providerFilter?: string): Promise<ProviderCapabilities[]> {
    const connected = await this.integrationsService.listConnected(organizationId);
    const scoped = providerFilter ? connected.filter((c) => c.provider === providerFilter) : connected;
    if (scoped.length === 0) return [];

    const integrationIds = scoped.map((c) => c.integrationId);
    const resources = await this.resourceModel.find({ integrationId: { $in: integrationIds } });
    const resourceIds = resources.map((r) => r._id);
    const endpoints = await this.endpointModel.find({ resourceId: { $in: resourceIds } });

    return scoped
      .map(({ integrationId, provider }) => {
        const ownResources = resources.filter((r) => r.integrationId.equals(integrationId));
        return {
          provider,
          resources: ownResources.map((resource) => ({
            key: resource.key,
            name: resource.name,
            description: resource.description,
            endpoints: endpoints
              .filter((e) => e.resourceId.equals(resource._id))
              .map((e) => ({
                key: e.key,
                name: e.name,
                method: e.method,
                path: e.path,
                description: e.description,
              })),
          })),
        };
      })
      .filter((entry) => entry.resources.length > 0);
  }
}
