import { Logger } from '@nestjs/common';
import type { Connection } from 'mongoose';
import { migratePantherasConnectorId, PANTHERAS_ID } from './pantheras-connector-id.migration';

const OLD = 'prospectconnect';

type Doc = Record<string, unknown> & { _id: string };

/** Just enough of a Mongo connection for the migration: equality filters only. */
function fakeConnection(data: Record<string, Doc[]>) {
  const matches = (doc: Doc, filter: Record<string, unknown>) => Object.entries(filter).every(([k, v]) => doc[k] === v);
  const collection = (name: string) => {
    const docs = (data[name] ??= []);
    return {
      find: (filter: Record<string, unknown>) => ({ toArray: async () => docs.filter((d) => matches(d, filter)) }),
      findOne: async (filter: Record<string, unknown>) => docs.find((d) => matches(d, filter)) ?? null,
      updateOne: async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
        const doc = docs.find((d) => matches(d, filter));
        if (doc) Object.assign(doc, update.$set);
        return { modifiedCount: doc ? 1 : 0 };
      },
      updateMany: async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
        const hit = docs.filter((d) => matches(d, filter));
        hit.forEach((d) => Object.assign(d, update.$set));
        return { modifiedCount: hit.length };
      },
    };
  };
  return { collection } as unknown as Connection;
}

describe('Pantheras CRM connector id migration', () => {
  let logger: Logger;
  beforeEach(() => {
    logger = new Logger('test');
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  it('moves every stored copy of the old id to "pantheras"', async () => {
    const data: Record<string, Doc[]> = {
      integration_credentials: [
        { _id: 'c1', organizationId: 'o1', provider: OLD },
        { _id: 'c2', organizationId: 'o1', provider: 'crm' },
      ],
      crm_data_sources: [{ _id: 's1', organizationId: 'o1', key: OLD, provider: OLD, integrationProvider: OLD }],
      crm_deal_owner_mappings: [{ _id: 'm1', organizationId: 'o1', provider: OLD, externalOwnerRef: 'r1' }],
      crm_deals: [
        { _id: 'd1', organizationId: 'o1', sourceProvider: OLD, externalOwnerProvider: OLD },
        { _id: 'd2', organizationId: 'o1', sourceProvider: 'hoops' },
      ],
      crm_quotes: [{ _id: 'q1', sourceProvider: OLD }],
      crm_contacts: [{ _id: 'p1', sourceProvider: OLD }],
      crm_accounts: [{ _id: 'a1', sourceProvider: OLD }],
      crm_activities: [{ _id: 'e1', provider: OLD }],
      crm_sync_runs: [{ _id: 'r1', provider: OLD }],
      audit_logs: [{ _id: 'l1', route: `/crm-integrations/${OLD}/connect` }],
    };

    await migratePantherasConnectorId(fakeConnection(data), logger);

    expect(data.integration_credentials.map((d) => d.provider)).toEqual([PANTHERAS_ID, 'crm']);
    expect(data.crm_data_sources[0]).toMatchObject({ key: PANTHERAS_ID, provider: PANTHERAS_ID, integrationProvider: PANTHERAS_ID });
    expect(data.crm_deal_owner_mappings[0].provider).toBe(PANTHERAS_ID);
    expect(data.crm_deals[0]).toMatchObject({ sourceProvider: PANTHERAS_ID, externalOwnerProvider: PANTHERAS_ID });
    expect(data.crm_deals[1].sourceProvider).toBe('hoops');
    for (const name of ['crm_quotes', 'crm_contacts', 'crm_accounts']) expect(data[name][0].sourceProvider).toBe(PANTHERAS_ID);
    expect(data.crm_activities[0].provider).toBe(PANTHERAS_ID);
    expect(data.crm_sync_runs[0].provider).toBe(PANTHERAS_ID);
    // The audit trail is history and stays exactly as written.
    expect(data.audit_logs[0].route).toContain(OLD);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('12 stored record(s)'));
  });

  it('never overwrites a record that already uses the new id', async () => {
    const data: Record<string, Doc[]> = {
      integration_credentials: [
        { _id: 'old', organizationId: 'o1', provider: OLD },
        { _id: 'new', organizationId: 'o1', provider: PANTHERAS_ID },
        { _id: 'other-org', organizationId: 'o2', provider: OLD },
      ],
    };

    await migratePantherasConnectorId(fakeConnection(data), logger);

    expect(data.integration_credentials.map((d) => [d._id, d.provider])).toEqual([
      ['old', OLD],
      ['new', PANTHERAS_ID],
      ['other-org', PANTHERAS_ID],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('kept its old provider'));
  });

  it('does nothing the second time', async () => {
    const data: Record<string, Doc[]> = { crm_data_sources: [{ _id: 's1', organizationId: 'o1', key: PANTHERAS_ID, provider: PANTHERAS_ID }] };
    await migratePantherasConnectorId(fakeConnection(data), logger);
    expect(logger.log).not.toHaveBeenCalled();
    expect(data.crm_data_sources[0]).toMatchObject({ key: PANTHERAS_ID, provider: PANTHERAS_ID });
  });
});
