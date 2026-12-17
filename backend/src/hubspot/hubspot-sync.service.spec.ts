import { of, throwError } from 'rxjs';
import { HubspotSyncService } from './hubspot-sync.service';

// Unit-level: HubSpot is mocked at the HTTP layer, Mongo with in-memory collections.
describe('HubspotSyncService', () => {
  function makeCollections() {
    const data: Record<string, any[]> = { hubspot_records: [], hubspot_metadata: [], hubspot_sync_state: [] };
    const collection = (name: string) => ({
      updateOne: jest.fn(async (filter: any, update: any) => {
        const rows = data[name];
        let row = rows.find((r) => Object.entries(filter).every(([k, v]) => r[k] === v));
        if (!row) {
          row = { ...filter };
          rows.push(row);
        }
        Object.assign(row, update.$set ?? {});
      }),
      bulkWrite: jest.fn(async (ops: any[]) => {
        for (const op of ops) {
          const { filter, update } = op.updateOne;
          const rows = data[name];
          let row = rows.find((r) => Object.entries(filter).every(([k, v]) => r[k] === v));
          if (!row) {
            row = { ...filter };
            rows.push(row);
          }
          Object.assign(row, update.$set);
        }
      }),
      findOne: jest.fn(async (filter: any) => data[name].find((r) => Object.entries(filter).every(([k, v]) => r[k] === v)) ?? null),
    });
    return { data, connection: { collection } };
  }

  function makeService(routes: Record<string, (params: any) => any>, auth: any = { credentials: { accessToken: 'tok' } }) {
    const { data, connection } = makeCollections();
    const http = {
      get: jest.fn((url: string, opts: any) => {
        const path = url.replace('https://api.hubapi.com', '');
        const route = routes[path];
        if (!route) return throwError(() => ({ response: { status: 404 } }));
        const result = route(opts.params);
        return result instanceof Error ? throwError(() => result) : of({ data: result });
      }),
    };
    const integrations = { resolveAuth: jest.fn().mockResolvedValue(auth) };
    const service = new HubspotSyncService(http as never, integrations as never, connection as never);
    return { service, http, integrations, data };
  }

  const empty = () => ({ results: [] });
  const baseRoutes: Record<string, (p: any) => any> = {
    '/crm/v3/owners': () => ({ results: [{ id: '1', email: 'a@acme.example' }, { id: '2', email: 'b@acme.example' }] }),
    '/crm/v3/pipelines/deals': () => ({ results: [{ id: 'default', label: 'Sales', stages: [{ id: 'closedwon' }] }] }),
    '/crm/v3/pipelines/tickets': () => ({ results: [{ id: 't1', label: 'Support' }] }),
    '/crm/v3/properties/contacts': () => ({ results: [{ name: 'email' }, { name: 'custom_tier' }, { name: 'old', archived: true }] }),
    '/crm/v3/properties/companies': () => ({ results: [{ name: 'name' }] }),
    '/crm/v3/properties/deals': () => ({ results: [{ name: 'dealname' }, { name: 'amount' }] }),
    '/crm/v3/properties/tickets': () => ({ results: [{ name: 'subject' }] }),
    '/crm/v3/objects/contacts': () => ({ results: [{ id: 'c1', properties: { email: 'x@y.z', custom_tier: 'gold' }, associations: { companies: { results: [{ id: 'co1' }] } } }] }),
    '/crm/v3/objects/companies': () => ({ results: [{ id: 'co1', properties: { name: 'Acme' } }] }),
    '/crm/v3/objects/deals': () => ({ results: [{ id: 'd1', properties: { dealname: 'Big' }, associations: { contacts: { results: [{ id: 'c1' }] } } }] }),
    '/crm/v3/objects/tickets': () => ({ results: [{ id: 't1', properties: { subject: 'Help' } }] }),
  };
  for (const kind of ['notes', 'calls', 'emails', 'meetings', 'tasks']) {
    baseRoutes[`/crm/v3/properties/${kind}`] = () => ({ results: [{ name: 'hs_timestamp' }] });
    baseRoutes[`/crm/v3/objects/${kind}`] = () => ({ results: [{ id: `${kind}-1`, properties: { hs_timestamp: '2026-01-01' } }] });
  }

  it('discovers owners, pipelines and properties and stores records with associations, all keyed by organization', async () => {
    const { service, http, data } = makeService(baseRoutes);
    const result = await service.syncOrganization('org-1');
    expect(result.status).toBe('success');
    expect(result.counts).toMatchObject({ owners: 2, pipelines_deals: 1, pipelines_tickets: 1, contacts: 1, companies: 1, deals: 1, tickets: 1, notes: 1, calls: 1, emails: 1, meetings: 1, tasks: 1 });

    expect(data.hubspot_records.every((r) => r.organizationId === 'org-1')).toBe(true);
    expect(data.hubspot_records.find((r) => r.objectType === 'contacts')).toMatchObject({ hubspotId: 'c1', associations: { companies: ['co1'] }, properties: { custom_tier: 'gold' } });
    expect(data.hubspot_metadata.find((m) => m.kind === 'owners').data).toHaveLength(2);
    expect(data.hubspot_metadata.find((m) => m.kind === 'pipelines:deals').data[0]).toMatchObject({ label: 'Sales' });

    // Properties are requested dynamically (discovered — including the custom one, excluding archived).
    const contactsCall = http.get.mock.calls.find(([url]) => url.endsWith('/crm/v3/objects/contacts'))!;
    expect(contactsCall[1].params.properties).toBe('email,custom_tier');
    expect(contactsCall[1].params.associations).toBe('companies,deals');
    expect(contactsCall[1].headers.Authorization).toBe('Bearer tok');
    expect(data.hubspot_sync_state[0]).toMatchObject({ organizationId: 'org-1', status: 'success' });
  });

  it('is idempotent: running again updates rather than duplicating', async () => {
    const { service, data } = makeService(baseRoutes);
    await service.syncOrganization('org-1');
    const first = data.hubspot_records.length;
    await service.syncOrganization('org-1');
    expect(data.hubspot_records).toHaveLength(first);
  });

  it('keeps two organizations\' data separate', async () => {
    const { service, data } = makeService(baseRoutes);
    await service.syncOrganization('org-1');
    await service.syncOrganization('org-2');
    const deals = data.hubspot_records.filter((r) => r.objectType === 'deals');
    expect(deals.map((d) => d.organizationId).sort()).toEqual(['org-1', 'org-2']);
  });

  it('follows pagination', async () => {
    const pages = [
      { results: [{ id: 'd1', properties: {} }], paging: { next: { after: 'p2' } } },
      { results: [{ id: 'd2', properties: {} }] },
    ];
    const { service } = makeService({ ...baseRoutes, '/crm/v3/objects/deals': (p) => (p.after === 'p2' ? pages[1] : pages[0]) });
    expect((await service.syncOrganization('org-1')).counts.deals).toBe(2);
  });

  it('a scope the app was not granted is reported for that object only; the rest still syncs (partial)', async () => {
    const { service } = makeService({ ...baseRoutes, '/crm/v3/objects/tickets': () => Object.assign(new Error('forbidden'), { response: { status: 403 } }) });
    const result = await service.syncOrganization('org-1');
    expect(result.status).toBe('partial');
    expect(result.errors.tickets).toMatch(/not granted/);
    expect(result.counts.deals).toBe(1);
  });

  it('fails cleanly, recording why, when HubSpot is not connected or needs reauthorization', async () => {
    const { service, http, data } = makeService(baseRoutes, { credentials: {} });
    const result = await service.syncOrganization('org-1');
    expect(result.status).toBe('error');
    expect(http.get).not.toHaveBeenCalled();
    expect(data.hubspot_sync_state[0]).toMatchObject({ status: 'error' });
  });

  it('refuses a second concurrent run for the same organization', async () => {
    const { service } = makeService(baseRoutes);
    const first = service.syncOrganization('org-1');
    await expect(service.syncOrganization('org-1')).rejects.toThrow(/already running/);
    await first;
  });

  it('uses the live token resolved through IntegrationsService (which refreshes automatically)', async () => {
    const { service, integrations } = makeService({ ...baseRoutes, '/crm/v3/owners': empty });
    await service.syncOrganization('org-7');
    expect(integrations.resolveAuth).toHaveBeenCalledWith('org-7', 'hubspot');
  });
});
