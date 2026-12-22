import { FilterQuery } from 'mongoose';
import { BusinessKnowledgeDocument, POLICY_TYPES } from './schemas/business-knowledge-document.schema';
import { BusinessKnowledgeDocumentFilterQueryDto } from './dto/business-knowledge-document-filter-query.dto';

// Single place the Mongo match stage gets built from a filter DTO — mirrors
// crm/deal-filter.util.ts and finance/finance-filter.util.ts's identical
// convention so list semantics never drift between callers.
export function buildBusinessKnowledgeDocumentMatchStage(
  organizationId: string,
  filters: BusinessKnowledgeDocumentFilterQueryDto,
): FilterQuery<BusinessKnowledgeDocument> {
  const match: FilterQuery<BusinessKnowledgeDocument> = { organizationId };

  if (filters.assetType?.length) match.assetType = { $in: filters.assetType };
  else if (filters.scope === 'documents') match.assetType = { $nin: [...POLICY_TYPES] };
  else if (filters.scope === 'policies') match.assetType = { $in: [...POLICY_TYPES] };
  // Archived documents only when asked for (older documents have no status: they are active).
  if (filters.status === 'archived') match.status = 'archived';
  else if (filters.status === 'active') match.status = { $ne: 'archived' };
  if (filters.processingStage) match.processingStage = filters.processingStage;
  if (filters.department) match.department = filters.department;
  if (filters.sourceKind) match.sourceKind = filters.sourceKind;
  if (filters.extractionStatus) match.extractionStatus = filters.extractionStatus;
  if (filters.reviewStatus) match.reviewStatus = filters.reviewStatus;
  if (filters.search) {
    const re = new RegExp(filters.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    match.$or = [{ title: re }, { originalFilename: re }, { description: re }, { department: re }, { sourceUrl: re }];
  }

  return match;
}
