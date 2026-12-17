import type { Logger } from '@nestjs/common';
import type { Connection } from 'mongoose';

/**
 * One-off, idempotent: Pantheras CRM used to be stored under an older
 * connector id. This moves every stored copy of it to 'pantheras' so the
 * backend, the agent and the Integrations page all speak one name.
 *
 * The old id is spelled out here, and only here, because the migration has
 * to find the records that still carry it. Audit logs are left as they were
 * written: they are a historical record.
 */
export const PANTHERAS_ID = 'pantheras';
const LEGACY_ID = 'prospectconnect';

/** Collections whose id field is part of a unique index: moved one record at a
 * time, and a record whose new name is already taken is left for a person to
 * resolve rather than overwritten. */
const UNIQUE: Array<{ collection: string; field: string; scope: string[] }> = [
  { collection: 'integration_credentials', field: 'provider', scope: ['organizationId'] },
  { collection: 'crm_data_sources', field: 'key', scope: ['organizationId'] },
  { collection: 'crm_deal_owner_mappings', field: 'provider', scope: ['organizationId', 'externalOwnerRef'] },
];

/** Plain fields with no uniqueness: renamed in bulk. */
const BULK: Array<{ collection: string; field: string }> = [
  { collection: 'crm_data_sources', field: 'provider' },
  { collection: 'crm_data_sources', field: 'integrationProvider' },
  { collection: 'crm_deals', field: 'sourceProvider' },
  { collection: 'crm_deals', field: 'externalOwnerProvider' },
  { collection: 'crm_quotes', field: 'sourceProvider' },
  { collection: 'crm_contacts', field: 'sourceProvider' },
  { collection: 'crm_accounts', field: 'sourceProvider' },
  { collection: 'crm_activities', field: 'provider' },
  { collection: 'crm_sync_runs', field: 'provider' },
];

export async function migratePantherasConnectorId(connection: Connection, logger: Logger): Promise<void> {
  let moved = 0;

  for (const { collection, field, scope } of UNIQUE) {
    const col = connection.collection(collection);
    const legacy = await col.find({ [field]: LEGACY_ID }).toArray();
    for (const doc of legacy) {
      const clash = await col.findOne({
        [field]: PANTHERAS_ID,
        ...Object.fromEntries(scope.map((key) => [key, doc[key]])),
      });
      if (clash) {
        logger.warn(
          `Pantheras CRM rename: ${collection} ${String(doc._id)} kept its old ${field}, because ${String(clash._id)} already uses '${PANTHERAS_ID}'.`,
        );
        continue;
      }
      await col.updateOne({ _id: doc._id }, { $set: { [field]: PANTHERAS_ID } });
      moved += 1;
    }
  }

  for (const { collection, field } of BULK) {
    const result = await connection.collection(collection).updateMany({ [field]: LEGACY_ID }, { $set: { [field]: PANTHERAS_ID } });
    moved += result.modifiedCount;
  }

  if (moved > 0) logger.log(`Pantheras CRM rename: ${moved} stored record(s) now use the '${PANTHERAS_ID}' connector id.`);
}
