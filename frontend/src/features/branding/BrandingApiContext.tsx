import { createContext, useContext } from 'react';
import { BRANDING_QUERY, brandingService } from '@/services/brandingService';
import type { AssetKind, AuditEntry, BrandingAsset, BrandingConfig, BrandingState, BrandingVersion, EffectiveBranding, EmailPreview } from './types';

// The branding editor panels (identity, email, publish, audit) were written for one
// organization editing its own branding. HaiVE Super Admin edits a partner's or an
// organization's branding with the very same panels, through different endpoints and
// a different login. Panels therefore call this API rather than the customer service
// directly; the default is the customer service, so every existing caller is unchanged.

export interface BrandingEditorApi {
  /** First element of every react-query key the panels use, so two editors never share a cache entry. */
  queryRoot: string;
  /** "Preview in app" applies the draft to the signed-in customer app, which only the customer editor has. */
  canPreviewInApp: boolean;
  state(): Promise<BrandingState>;
  saveDraft(config: BrandingConfig, expectedRevision: number): Promise<BrandingState>;
  discardDraft(): Promise<BrandingState>;
  publish(expectedRevision: number): Promise<BrandingState>;
  versions(): Promise<BrandingVersion[]>;
  rollback(version: number): Promise<BrandingState>;
  preview(): Promise<EffectiveBranding>;
  /** With `draft`, an unsaved draft is rendered as typed (nothing is saved); without, the saved draft. */
  emailPreview(template: EmailPreview['template'], draft?: BrandingConfig): Promise<EmailPreview>;
  audit(before?: string): Promise<AuditEntry[]>;
  uploadAsset(kind: AssetKind, file: File): Promise<BrandingAsset>;
  assetObjectUrl(id: string): Promise<string>;
}

export const customerBrandingApi: BrandingEditorApi = {
  queryRoot: BRANDING_QUERY,
  canPreviewInApp: true,
  state: () => brandingService.state(),
  saveDraft: (config, rev) => brandingService.saveDraft(config, rev),
  discardDraft: () => brandingService.discardDraft(),
  publish: (rev) => brandingService.publish(rev),
  versions: () => brandingService.versions(),
  rollback: (version) => brandingService.rollback(version),
  preview: () => brandingService.preview(),
  emailPreview: (template, draft) => brandingService.emailPreview(template, draft),
  audit: (before) => brandingService.audit(before),
  uploadAsset: (kind, file) => brandingService.uploadAsset(kind, file),
  assetObjectUrl: (id) => brandingService.assetObjectUrl(id),
};

const BrandingApiContext = createContext<BrandingEditorApi>(customerBrandingApi);

export const BrandingApiProvider = BrandingApiContext.Provider;

export function useBrandingApi(): BrandingEditorApi {
  return useContext(BrandingApiContext);
}
