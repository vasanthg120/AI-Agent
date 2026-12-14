// The shapes the branding API returns (backend/src/branding). Kept in one place
// so the provider, the theme engine and the settings page agree on them.

export type BrandingMode = 'haive' | 'co_branded' | 'white_label';
export type FontFamilyId = 'inter' | 'system' | 'helvetica' | 'segoe' | 'roboto' | 'verdana' | 'trebuchet' | 'georgia' | 'palatino' | 'mono';
export type ButtonStyle = 'rounded' | 'pill' | 'square';
export type RadiusScale = 'compact' | 'default' | 'soft';
export type SidebarStyle = 'dark' | 'light';
export type ShadowStyle = 'flat' | 'soft' | 'elevated';
export type AttributionPlacement = 'sidebar' | 'login' | 'both';
export type AssetKind = 'logo' | 'logo_dark' | 'favicon' | 'login_image';

export interface BrandPalette {
  primary: string;
  secondary: string;
  accent: string;
  background: string;
  surface: string;
  text: string;
  border: string;
  /** Sidebar background. Unset: HaiVE's dark sidebar, or the surface colour for a light one. */
  sidebar?: string;
  /** Status colours. Unset: the platform's own green, amber, red and blue. */
  success?: string;
  warning?: string;
  danger?: string;
  info?: string;
}

export interface BrandTheme {
  palette: BrandPalette;
  typography: { fontFamily: FontFamilyId; headingFontFamily: FontFamilyId; baseFontSize: number };
  buttonStyle: ButtonStyle;
  radius: RadiusScale;
  sidebarStyle: SidebarStyle;
  /** Depth of cards and menus. Unset: soft. */
  shadow?: ShadowStyle;
}

export interface BrandingConfig {
  mode: BrandingMode;
  companyName?: string;
  applicationName?: string;
  tagline?: string;
  description?: string;
  theme: BrandTheme;
  assets: { logo?: string; logoDark?: string; favicon?: string; loginImage?: string };
  attribution: { showPoweredBy: boolean; placement: AttributionPlacement };
  navigation: { labels: Record<string, string>; hidden: string[] };
  welcome: { title?: string; message?: string };
  email: { senderName?: string; replyTo?: string; footerText?: string; showLogo: boolean };
  support?: BrandSupport;
}

/** Where the brand's customers go for help and legal information. */
export interface BrandSupport {
  email?: string;
  website?: string;
  privacyUrl?: string;
  termsUrl?: string;
}

export interface EffectiveBranding {
  mode: BrandingMode;
  requestedMode: BrandingMode;
  applicationName: string;
  documentTitle: string;
  companyName?: string;
  tagline?: string;
  description?: string;
  theme: BrandTheme;
  customized: boolean;
  assets: { logoUrl?: string; logoDarkUrl?: string; faviconUrl?: string; loginImageUrl?: string };
  attribution: { showPoweredBy: boolean; placement: AttributionPlacement };
  navigation: { labels: Record<string, string>; hidden: string[] };
  welcome: { title?: string; message?: string };
  support?: BrandSupport;
  version: number;
  restricted: string[];
}

export interface BrandingCapabilities {
  enforced: boolean;
  modes: BrandingMode[];
  customTheme: boolean;
  removeAttribution: boolean;
  customDomains: { allowed: boolean; limit: number | null };
  customEmail: boolean;
  customOnboarding: boolean;
  customAi: boolean;
  modelSelection: boolean;
}

export interface ContrastCheck {
  pair: string;
  ratio: number;
  minimum: number;
  passes: boolean;
}

export interface PublishProblem {
  field: string;
  message: string;
  kind: 'plan' | 'content';
}

export interface BrandingState {
  draft: BrandingConfig;
  draftRevision: number;
  draftUpdatedAt?: string;
  published: BrandingConfig | null;
  publishedVersion: number;
  publishedAt?: string;
  status: 'unpublished' | 'published' | 'changes_pending';
  capabilities: BrandingCapabilities;
  contrast: ContrastCheck[];
  publishProblems: PublishProblem[];
}

export interface BrandingVersion {
  version: number;
  publishedAt: string;
  publishedBy: string;
  source: 'publish' | 'rollback';
  restoredFrom?: number;
  mode?: BrandingMode;
  name?: string;
}

export interface BrandingAsset {
  id: string;
  kind: AssetKind;
  mimeType: string;
  size: number;
  createdAt?: string;
}

export interface AuditEntry {
  id: string;
  action: string;
  details: Record<string, unknown>;
  at: string;
  actor: { id: string; name?: string; email?: string } | null;
}

export interface PublicBranding {
  branding: EffectiveBranding;
  source: 'platform' | 'custom_domain' | 'organization';
}

export interface CustomDomain {
  id: string;
  domain: string;
  verificationStatus: 'pending' | 'verified' | 'failed';
  /** pending → provisioning → active; failed after the issuing window, expired when renewal lapsed. */
  sslStatus: 'pending' | 'provisioning' | 'active' | 'failed' | 'expired';
  isPrimary: boolean;
  suspended?: boolean;
  verifiedAt?: string;
  lastCheckedAt?: string;
  lastCheckError?: string;
  sslCheckedAt?: string;
  sslError?: string;
  sslExpiresAt?: string;
  sslIssuer?: string;
  /** The names on the certificate served at the last check. */
  sslNames?: string[];
  /** When the certificate monitor checks again on its own. */
  sslNextCheckAt?: string;
  routingStatus?: 'unknown' | 'ok' | 'mismatch' | 'unresolved';
  routingCheckedAt?: string;
  routingError?: string;
  /** Whether the platform serves this domain now (and gives it a certificate), and why not. */
  serving?: boolean;
  servingReason?: string;
  createdAt?: string;
  dns: {
    verification: { type: 'TXT'; name: string; value: string };
    routing: { type: 'CNAME'; name: string; value: string } | null;
  };
}

export interface IndustryKpi {
  id: string;
  label: string;
  description: string;
}

export interface IndustryTemplateSummary {
  id: string;
  name: string;
  description: string;
  regulated: boolean;
  humanReviewRequired: boolean;
  agentCount?: number;
  workflowCount?: number;
}

export interface IndustryTemplate extends IndustryTemplateSummary {
  complianceNotice?: string;
  terminology: Record<string, string>;
  kpis: IndustryKpi[];
  agents: { id: string; name: string; department: string; description: string }[];
  workflows: { id: string; name: string; description: string; requiresHumanReview?: boolean }[];
  reportingTemplates: { id: string; name: string; description: string }[];
  dataSources: string[];
  onboardingTips: string[];
}

export interface IndustryConfiguration {
  industryId: string;
  enabledWorkflows: string[];
  enabledAgents: string[];
  terminology: Record<string, string>;
  kpis: string[];
  reportingTemplates: string[];
  humanReviewRequired: boolean;
  appliedAgentRoles?: Record<string, string>;
  updatedAt?: string;
}

export type AiTone = 'professional' | 'friendly' | 'concise' | 'formal' | 'consultative';

export interface AiConfiguration {
  tone: AiTone;
  assistantName?: string;
  instructions: string;
  glossary: { term: string; meaning: string }[];
  useIndustryContext: boolean;
  defaultModelTier: 'fast' | 'standard' | null;
  disabledAgents: string[];
  version: number;
  updatedAt?: string;
}

export interface AiConfigurationState {
  configuration: AiConfiguration;
  capabilities: { customAi: boolean; modelSelection: boolean };
  agents: { slug: string; name: string; builtin: boolean; status?: string }[];
  preview: string | null;
}

export interface OnboardingStep {
  id: string;
  title: string;
  description: string;
  done: boolean;
}

export interface EmailPreview {
  template: 'invitation' | 'notification' | 'password_reset';
  subject: string;
  html: string;
  text: string;
  senderName: string | null;
  replyTo: string | null;
}
