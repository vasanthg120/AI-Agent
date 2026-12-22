import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';

/** The most organizations one search narrows a list to. */
const MAX_MATCHES = 500;

/**
 * Organization names for the admin panel's lists, which store only ids. Used by
 * admin controllers only: it looks across every organization.
 */
@Injectable()
export class OrganizationNamesService {
  constructor(@InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>) {}

  /** The rows with `organizationName` added; null when the organization no longer exists. */
  async attach<T extends { organizationId: string }>(rows: T[]): Promise<(T & { organizationName: string | null })[]> {
    const ids = [...new Set(rows.map((r) => r.organizationId).filter((id) => isValidObjectId(id)))];
    const orgs = ids.length ? await this.orgModel.find({ _id: { $in: ids } }, { name: 1 }).lean().exec() : [];
    const names = new Map(orgs.map((o) => [String(o._id), o.name]));
    return rows.map((r) => ({ ...r, organizationName: names.get(String(r.organizationId)) ?? null }));
  }

  /**
   * The ids of organizations a search names: part of the name, the slug, or an exact
   * id (kept even when that organization is gone, so its records can still be found).
   */
  async idsMatching(search: string): Promise<string[]> {
    const text = search.trim().slice(0, 200);
    const pattern = { $regex: text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const orgs = await this.orgModel.find({ $or: [{ name: pattern }, { slug: pattern }] }, { _id: 1 }).limit(MAX_MATCHES).lean().exec();
    const ids = orgs.map((o) => String(o._id));
    return /^[0-9a-f]{24}$/i.test(text) ? [...new Set([text.toLowerCase(), ...ids])] : ids;
  }
}
