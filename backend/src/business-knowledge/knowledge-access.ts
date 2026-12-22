import type { FilterQuery } from 'mongoose';
import type { JwtPayload } from '../auth/jwt-payload.interface';
import type { BusinessKnowledgeDocument } from './schemas/business-knowledge-document.schema';

/** Audiences not every employee may read. */
export const RESTRICTED_AUDIENCES = ['confidential', 'department_restricted'] as const;

/** The documents of their business this person may open: the rule the AI's search follows too. */
export function readableBy(user: Pick<JwtPayload, 'roles' | 'department'>): FilterQuery<BusinessKnowledgeDocument> {
  if (user.roles.some((r) => r === 'owner' || r === 'admin')) return {};
  const department = user.department?.trim().replace(/\s+/g, ' ');
  const own = department ? [{ audience: 'department_restricted', department: new RegExp(`^\\s*${department.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') }] : [];
  return { $or: [{ audience: { $nin: [...RESTRICTED_AUDIENCES] } }, ...own] };
}
