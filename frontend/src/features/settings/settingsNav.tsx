import type { ReactNode } from 'react';
import {
  FiSettings,
  FiBell,
  FiVolume2,
  FiMessageCircle,
  FiPhoneCall,
  FiShield,
  FiUsers,
  FiUserPlus,
  FiTarget,
  FiUserCheck,
  FiPercent,
  FiLink2,
  FiClock,
  FiDatabase,
  FiLayers,
  FiFeather,
} from 'react-icons/fi';
import { ROUTES } from '@/constants/routes';

export interface SettingsNavItem {
  id: string;
  label: string;
  icon: ReactNode;
  path: string;
  /** One-liner under the label in the sidebar. */
  hint: string;
  /** Longer sentence shown in the page header once the tab is open. */
  summary: string;
  /** Extra search terms — what someone might type when they don't know the tab's name. */
  keywords?: string[];
  requireRoles?: string[];
  /** For someone with their own permission list: the module(s) that open this tab
   * (any one). Tabs without one are their own settings (notifications, security). */
  module?: string | string[];
  /** Only for a Main Account's own owner (a sub-account's owner holds the same role). */
  requireMainOwner?: boolean;
  /** Only while the server says agent governance is switched on. */
  requireGovernance?: boolean;
}

export interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    id: 'agency',
    label: 'Agency Settings',
    items: [
      {
        id: 'sub-accounts',
        label: 'Manage Sub-Accounts',
        icon: <FiLayers />,
        path: ROUTES.settingsSubAccounts,
        hint: 'Businesses under this account',
        summary: 'Create and look after independent businesses under your Main Account, each with its own login, data and subscription.',
        keywords: ['agency', 'franchise', 'branch', 'tenant', 'business', 'multi'],
        requireMainOwner: true,
      },
    ],
  },
  // The organization's brand, industry, AI configuration and domains. Owners and
  // admins (or someone given the Branding module); the server checks the same.
  {
    id: 'organization',
    label: 'Organization',
    items: [
      {
        id: 'branding',
        label: 'Branding & White Label',
        icon: <FiFeather />,
        path: ROUTES.settingsBranding,
        module: 'branding',
        hint: 'Brand, industry, AI & domains',
        summary:
          'Your logo, colours and name across the app, your industry setup, how your AI agents speak, custom domains and branded email — drafted, previewed and published.',
        keywords: ['brand', 'branding', 'white label', 'white-label', 'logo', 'colour', 'color', 'theme', 'domain', 'industry', 'co-brand', 'favicon', 'email', 'ai'],
        requireRoles: ['owner', 'admin'],
      },
    ],
  },
  {
    id: 'preferences',
    label: 'Preferences',
    items: [
      {
        id: 'general',
        label: 'General',
        icon: <FiSettings />,
        path: ROUTES.settingsGeneral,
        module: 'settings',
        hint: 'Store hours & timezone',
        summary: 'Opening hours and timezone that HaiVE AI uses for daily to-do lists and end-of-day reports.',
        keywords: ['timezone', 'hours', 'opening', 'closing', 'store', 'timing'],
      },
      {
        id: 'notifications',
        label: 'Notifications',
        icon: <FiBell />,
        path: ROUTES.settingsNotifications,
        hint: 'Push & email alerts',
        summary: 'Choose where you get alerted — this browser, your phone, or your inbox.',
        keywords: ['push', 'email', 'alerts', 'desktop', 'mobile'],
      },
      // How the AI Call Copilot (and every feature that speaks) sounds — open to
      // everyone; the organization-defaults card inside is owner/admin only.
      {
        id: 'voice',
        label: 'Voice & Accent',
        icon: <FiVolume2 />,
        path: ROUTES.settingsVoice,
        hint: 'How the AI sounds',
        summary: 'Pick the voice and accent the AI uses whenever it speaks — preview any voice before you choose it.',
        keywords: ['tts', 'speech', 'accent', 'audio', 'elevenlabs'],
      },
      // How Haive talks to each person (their own settings; owners/admins also set the company default).
      {
        id: 'ai-conversations',
        label: 'AI Conversations',
        icon: <FiMessageCircle />,
        path: ROUTES.settingsAiConversations,
        hint: 'How Haive talks to you',
        summary: 'Greeting, language, briefing, the questions Haive suggests, scheduled conversations, alerts and quiet hours.',
        keywords: ['haive', 'assistant', 'briefing', 'greeting', 'schedule', 'quiet hours', 'questions', 'language'],
      },
      {
        id: 'security',
        label: 'Security',
        icon: <FiShield />,
        path: ROUTES.settingsSecurity,
        hint: 'Password, 2FA & sessions',
        summary: 'Protect your account with a strong password, two-factor authentication and session control.',
        keywords: ['password', '2fa', 'two-factor', 'sessions', 'api', 'token'],
      },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    items: [
      {
        id: 'agent-roles',
        label: 'AI Roles',
        icon: <FiUsers />,
        path: ROUTES.settingsAgentRoles,
        module: 'ai_roles',
        hint: 'AI agents & personas',
        summary: 'Create and tune the AI agents your team works with, and what each one is responsible for.',
        keywords: ['agents', 'persona', 'assistant', 'roles'],
      },
      {
        id: 'integrations',
        label: 'Integrations',
        icon: <FiLink2 />,
        path: ROUTES.settingsIntegrations,
        module: ['integrations', 'crm_integrations', 'email'],
        hint: 'Connected apps & data',
        summary: 'Connect the tools your business already runs on so the AI can work with real data.',
        keywords: ['outlook', 'crm', 'connect', 'apps', 'oauth'],
      },
      // Each connected CRM as its own data source — mappings, capabilities,
      // sync state and which one the dashboards show by default.
      {
        id: 'data-sources',
        label: 'Data Sources',
        icon: <FiDatabase />,
        path: ROUTES.settingsDataSources,
        module: 'crm_integrations',
        hint: 'CRMs, mappings & sync',
        summary:
          'Each connected CRM is kept separate: choose the default, map its fields to HaiVE’s, and see what it can and can’t provide.',
        keywords: ['crm', 'hubspot', 'salesforce', 'zoho', 'mapping', 'fields', 'sync', 'source', 'unified'],
        requireRoles: ['owner', 'admin'],
      },
      // Record phone calls through Plivo into Call Library — connecting the account
      // and linking numbers to people is an owner/admin job; everyone else just
      // places calls from Call Copilot.
      {
        id: 'calling',
        label: 'Calling',
        icon: <FiPhoneCall />,
        path: ROUTES.settingsCalling,
        module: 'integrations',
        hint: 'Phone numbers & recording',
        summary:
          'Connect Plivo (Indian numbers) and Twilio (international), link each number to a person, and send recorded calls to Call Copilot.',
        keywords: ['plivo', 'twilio', 'international', 'phone', 'numbers', 'recording', 'calls'],
        requireRoles: ['owner', 'admin'],
      },
    ],
  },
  {
    id: 'team',
    label: 'Team & Sales',
    items: [
      {
        id: 'users',
        label: 'Users',
        icon: <FiUserPlus />,
        path: ROUTES.settingsUsers,
        module: 'users',
        hint: 'Invite & manage people',
        summary: 'Add teammates, change their roles, and remove access when someone leaves.',
        keywords: ['team', 'members', 'invite', 'roles', 'staff'],
        requireRoles: ['admin'],
      },
      {
        id: 'sales-targets',
        label: 'Sales Targets',
        icon: <FiTarget />,
        path: ROUTES.settingsSalesTargets,
        module: 'settings',
        hint: 'Store & employee goals',
        summary: 'Set monthly sales goals for the store and for each employee.',
        keywords: ['goals', 'quota', 'targets', 'revenue'],
        requireRoles: ['admin'],
      },
      {
        id: 'deal-assignment',
        label: 'Deal Assignment',
        icon: <FiUserCheck />,
        path: ROUTES.settingsDealAssignment,
        module: 'settings',
        hint: 'Who owns each deal',
        summary: 'Give every deal an owner so its revenue counts for the right person — one at a time, in bulk, or by linking CRM owners.',
        keywords: ['owner', 'assign', 'crm', 'leads', 'deals', 'mapping'],
        requireRoles: ['admin'],
      },
    ],
  },
  {
    id: 'policies',
    label: 'Rules & Policies',
    items: [
      // Widened to ['owner','admin'] — matches RoyaltyRulesController's actual
      // backend gate, unlike the Team tabs above (['admin']-only), since this
      // is sensitive org-wide financial configuration.
      {
        id: 'royalty-rules',
        label: 'Royalty Rules',
        icon: <FiPercent />,
        path: ROUTES.settingsRoyaltyRules,
        module: 'settings',
        hint: 'Commission percentages',
        summary: 'Define royalty and commission percentages, with a full history of every change.',
        keywords: ['commission', 'royalty', 'percent', 'payout'],
        requireRoles: ['owner', 'admin'],
      },
      // Matches EmailSlaController's mutation gate (owner/admin) — the
      // read-only policy list route allows manager too, but this tab is
      // primarily for configuring policy, so it stays owner/admin only.
      {
        id: 'email-sla',
        label: 'Email SLA',
        icon: <FiClock />,
        path: ROUTES.settingsEmailSla,
        module: 'settings',
        hint: 'Reply-time policies',
        summary: 'How fast each priority of email must get a reply, when the clock runs, and who is notified when a deadline is missed.',
        keywords: ['sla', 'response', 'escalation', 'reply', 'inbox'],
        requireRoles: ['owner', 'admin'],
      },
      {
        id: 'work-automation',
        label: 'Work automation',
        icon: <FiClock />,
        path: ROUTES.settingsWorkAutomation,
        module: 'settings',
        hint: 'Automatic To-Do & EOD',
        summary: 'When end-of-day reports are generated and emailed, which platforms feed everyone’s To-Do, who reports to whom, and how synchronization is doing.',
        keywords: ['eod', 'todo', 'to-do', 'report', 'manager', 'sync', 'automation', 'schedule'],
        requireRoles: ['owner', 'admin'],
      },
      // Open to everyone: people follow their own requests there. The server
      // decides what each person may see and change.
      {
        id: 'agent-governance',
        label: 'Agent governance',
        icon: <FiShield />,
        path: ROUTES.settingsAgentGovernance,
        hint: 'Approvals, policy & audit',
        summary: 'Approve sensitive agent actions, and for admins: what agents may do, spending limits and the audit history.',
        keywords: ['approval', 'permission', 'policy', 'budget', 'audit', 'compliance', 'agent'],
        requireGovernance: true,
      },
    ],
  },
];
