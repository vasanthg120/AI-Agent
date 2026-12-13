import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Entitlement, EntitlementDocument } from '../billing/schemas/entitlement.schema';
import { BRANDING_ENTITLEMENT_CATALOG } from './branding.constants';

// Puts the branding capabilities into the existing entitlement catalog so
// platform administrators can grant them to plans in the billing admin. Only
// ever inserts: a key that exists is left exactly as an administrator set it
// (name, description, active). Granting is the administrators' decision —
// nothing here touches a plan.
@Injectable()
export class BrandingEntitlementsSeed implements OnApplicationBootstrap {
  private readonly logger = new Logger(BrandingEntitlementsSeed.name);

  constructor(@InjectModel(Entitlement.name) private readonly entitlementModel: Model<EntitlementDocument>) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const result = await this.entitlementModel.bulkWrite(
        BRANDING_ENTITLEMENT_CATALOG.map((e) => ({
          updateOne: {
            filter: { key: e.key },
            update: { $setOnInsert: { key: e.key, name: e.name, type: e.type, description: e.description, active: true } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      if (result.upsertedCount > 0) this.logger.log(`Added ${result.upsertedCount} branding entitlement(s) to the catalog.`);
    } catch (err) {
      // Startup must not fail over this; without the keys every plan simply has no branding features.
      this.logger.warn(`Could not seed branding entitlements: ${(err as Error).message}`);
    }
  }
}
