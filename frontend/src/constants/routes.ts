export const ROUTES = {
  login: '/login',
  register: '/register',
  forgotPassword: '/forgot-password',
  oauthCallback: '/oauth/callback',
  // Where an invitation email's link lands (sub-account owners, invited employees).
  activate: '/activate',
  // SalesBoard's "Copy Guest View Link" — public, token-only, no session.
  quoteGuestView: '/quotes/guest/:token',

  // Haive's home: what its agents found, what waits for approval, what they are doing.
  commandCenter: '/command-center',
  actionCenter: '/command-center/actions',
  agentWorkforce: '/command-center/agents',
  dashboard: '/dashboard',
  // Employee Activity (was Agent Activity; /agent-activity still lands here) and one employee's page.
  employeeActivity: '/employee-activity',
  employeeProfile: '/employee-activity/:userId',
  employeeProfileOf: (userId: string) => `/employee-activity/${userId}`,
  agentActivity: '/agent-activity',
  callCopilot: '/call-copilot',
  timeline: '/timeline',
  dealPerformance: '/deal-performance',
  myCustomerActivity: '/my-customer-activity',
  businessKnowledge: '/business-knowledge',
  emailIntelligence: '/ai-email-inbox',
  customers: '/customers',
  // Google Drive / OneDrive file manager (features/files).
  files: '/files',
  finance: '/finance',
  reporting: '/reporting',
  todoEod: '/todo-eod',
  // Automatic To-Do & EOD (features/work): the employee's own board, and the manager's team view.
  myWork: '/my-work',
  teamWork: '/team-work',
  eod: '/eod',
  chat: '/chat',
  chatConversation: (id: string) => `/chat/${id}`,
  chatHistory: '/history',
  help: '/help',
  // Kept as its own top-level route (not removed) — backend/src/outlook/
  // outlook.controller.ts's OAuth callback/adminConsentCallback redirect
  // here directly (`/integrations?outlook=<status>`), and IntegrationsPage's
  // own useEffect reads that query param. The real, discoverable entry
  // point is now Settings → Integrations (settingsIntegrations below); this
  // path still works for that redirect and any existing bookmarks.
  integrations: '/integrations',
  billing: '/billing',
  pricing: '/pricing',
  addCredits: '/billing/credits',
  notifications: '/notifications',

  settings: '/settings',
  settingsGeneral: '/settings/general',
  settingsNotifications: '/settings/notifications',
  settingsVoice: '/settings/voice',
  settingsAiConversations: '/settings/ai-conversations',
  settingsCalling: '/settings/calling',
  settingsDataSources: '/settings/data-sources',
  settingsSecurity: '/settings/security',
  settingsAgentRoles: '/settings/agent-roles',
  // Full-page Agent Builder wizard — deliberately siblings of, not children
  // under, the /settings/* SettingsLayout route (see routes/index.tsx) so
  // the wizard gets the full viewport instead of the persistent Settings
  // sidebar.
  settingsAgentRolesNew: '/settings/agent-roles/new',
  settingsAgentRolesEdit: '/settings/agent-roles/:id/edit',
  settingsUsers: '/settings/users',
  settingsSalesTargets: '/settings/sales-targets',
  settingsDealAssignment: '/settings/deal-assignment',
  settingsRoyaltyRules: '/settings/royalty-rules',
  settingsEmailSla: '/settings/email-sla',
  settingsWorkAutomation: '/settings/work-automation',
  settingsAgentGovernance: '/settings/agent-governance',
  settingsIntegrations: '/settings/integrations',
  settingsSubAccounts: '/settings/sub-accounts',
  settingsBranding: '/settings/branding',

  profile: '/profile',

  // Haive-internal only — never added to NAV_GROUPS. Reached by direct URL
  // by a user holding the manually-granted platform_admin role.
  platformAdminBilling: '/platform-admin/billing',
} as const;

// A completely separate admin area — its own sign-in page, its own layout,
// mounted outside AppLayout/ProtectedRoute entirely (see routes/index.tsx).
// Still gated by the same platform_admin role and the same JWT session as
// everything else; see AdminProtectedRoute.tsx.
export const ADMIN_ROUTES = {
  root: '/Admin-haive',
  signin: '/Admin-haive/signin',
  dashboard: '/Admin-haive/dashboard',
  organizations: '/Admin-haive/organizations',
  organizationDetail: (organizationId: string) => `/Admin-haive/organizations/${organizationId}`,
  plans: '/Admin-haive/plans',
  packages: '/Admin-haive/packages',
  features: '/Admin-haive/features',
  entitlements: '/Admin-haive/entitlements',
  prices: '/Admin-haive/prices',
  subscriptions: '/Admin-haive/subscriptions',
  payments: '/Admin-haive/payments',
  paymentSettings: '/Admin-haive/payment-settings',
  wallets: '/Admin-haive/wallets',
  ledger: '/Admin-haive/ledger',
  coupons: '/Admin-haive/coupons',
  refunds: '/Admin-haive/refunds',
  invoices: '/Admin-haive/invoices',
  analytics: '/Admin-haive/analytics',
  aiUsage: '/Admin-haive/ai-usage',
  agentMonitoring: '/Admin-haive/agent-monitoring',
  // Hierarchical AI usage drill-down (Platform -> Organisation -> User ->
  // Request) — nested under the existing aiUsage page, same pattern
  // organizationDetail already uses, not a new top-level page.
  aiUsageOrganizationDetail: (organizationId: string) => `/Admin-haive/ai-usage/organizations/${organizationId}`,
  aiUsageUserDetail: (organizationId: string, userId: string) => `/Admin-haive/ai-usage/organizations/${organizationId}/users/${userId}`,
  aiUsageRequestDetail: (organizationId: string, userId: string, requestId: string) =>
    `/Admin-haive/ai-usage/organizations/${organizationId}/users/${userId}/requests/${requestId}`,
  aiUsageProviderFinance: '/Admin-haive/ai-usage/finance',
  adminUsers: '/Admin-haive/admin-users',
  // Partners & white-label. Separate top-level prefixes keep sidebar highlighting unambiguous.
  partners: '/Admin-haive/partners',
  partnerNew: '/Admin-haive/partners/new',
  partnerDetail: (partnerId: string, tab?: string) => `/Admin-haive/partners/${partnerId}${tab ? `?tab=${tab}` : ''}`,
  partnerOverview: '/Admin-haive/partner-overview',
  whiteLabelBranding: '/Admin-haive/white-label-branding',
  whiteLabelDomains: '/Admin-haive/white-label-domains',
  auditLogs: '/Admin-haive/audit-logs',
  settings: '/Admin-haive/settings',
} as const;
