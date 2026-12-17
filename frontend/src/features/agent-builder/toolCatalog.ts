// Groups the same real python-agent tool identifiers TOOL_PICKER_OPTIONS
// (frontend/src/features/chat/toolPickerOptions.ts) already lists — by
// system, for the Access & Permissions / Tools & Capabilities steps. Not a
// second source of truth: every `name` here is one of those exact ids,
// enforced by tests/manual cross-check, not duplicated logic. `remember` is
// deliberately excluded — it gets its own dedicated toggle in the Memory
// step instead of appearing twice.
export interface ToolCatalogItem {
  name: string;
  label: string;
  // Send/write-type actions — off by default in ROLE_CATEGORY_PRESETS,
  // called out explicitly in the Security & Guardrails step's recap.
  sensitive?: boolean;
  // Which org-level connection this depends on, if any — used by the
  // Access step to show real connection status (undefined = always
  // available, no external account required). Not extended for the
  // 'integrations' system below — it covers any number of providers
  // (Xero/Zoho Books/MYOB/Zoho Payroll/custom REST), not one fixed
  // connection this step already knows how to status-check.
  provider?: 'outlook' | 'gmail' | 'crm' | 'gorilladash' | 'zapier';
}

export interface ToolSystem {
  id: string;
  label: string;
  description: string;
  tools: ToolCatalogItem[];
}

export const TOOL_SYSTEMS: ToolSystem[] = [
  {
    id: 'email',
    label: 'Email',
    description: 'Read mail from a connected mailbox, and send replies on the agent’s behalf.',
    tools: [
      { name: 'outlook_lookup', label: 'Read Outlook mail & contacts', provider: 'outlook' },
      { name: 'gmail_lookup', label: 'Read Gmail mail & contacts', provider: 'gmail' },
      { name: 'zoho_mail_lookup', label: 'Read Zoho Mail (search, read, threads)' },
      { name: 'send_email', label: 'Send emails', sensitive: true },
    ],
  },
  {
    id: 'messaging',
    label: 'Messaging',
    description: 'Send messages through connected messaging channels.',
    tools: [{ name: 'send_whatsapp_message', label: 'Send WhatsApp messages', sensitive: true }],
  },
  {
    id: 'calendar',
    label: 'Calendar',
    description: 'View and schedule events on the connected Outlook calendar.',
    tools: [{ name: 'calendar_tool', label: 'View & schedule calendar events', provider: 'outlook' }],
  },
  {
    id: 'crm',
    label: 'CRM',
    description: 'Look up and reference customer, deal, and sales records.',
    tools: [
      { name: 'crm_contact', label: 'Contacts', provider: 'crm' },
      { name: 'crm_deal', label: 'Deals', provider: 'crm' },
      { name: 'crm_quote', label: 'Quotes', provider: 'crm' },
      { name: 'crm_account', label: 'Accounts', provider: 'crm' },
      { name: 'crm_product', label: 'Products', provider: 'crm' },
      { name: 'crm_note', label: 'Notes', provider: 'crm' },
      { name: 'crm_tag', label: 'Tags', provider: 'crm' },
      // Reads HaiVE's own copy of one data source's records (any CRM, incl. apps sent from Zapier).
      { name: 'crm_source_records', label: 'Records by data source' },
      // Counts, totals and follow-up lists over HaiVE's synced copy of the dashboard's CRM.
      { name: 'crm_pipeline_summary', label: 'Pipeline, revenue and follow-ups' },
    ],
  },
  {
    id: 'gorilladash',
    label: 'Gorilla Dash',
    description:
      'Leads, people, locations, reviews and articles in Gorilla Dash — and creating or updating leads and emailing people (always confirmed with you first).',
    tools: [
      { name: 'gorilladash_lookup', label: 'Look up leads, people & locations', provider: 'gorilladash' },
      { name: 'gorilladash_action', label: 'Create & update leads, email people', provider: 'gorilladash', sensitive: true },
    ],
  },
  {
    id: 'zapier',
    label: 'Zapier apps',
    description:
      'The apps connected in your Zapier account (e.g. Hoops, Gorilla Dash): see what each offers and run the actions an admin enabled — anything that changes data is always confirmed with you first.',
    tools: [{ name: 'zapier', label: 'Use Zapier app actions', provider: 'zapier', sensitive: true }],
  },
  {
    id: 'integrations',
    label: 'Connected Integrations',
    description:
      'Any system an admin has connected on the Integrations page — Xero, Zoho Books, MYOB, Zoho Payroll, Salesforce/HubSpot custom endpoints, or any other custom REST connection. One org-wide connection serves every authorised person and role; this only controls whether THIS role may use it.',
    tools: [
      { name: 'integration_capabilities', label: 'See what’s connected and what it offers' },
      { name: 'integration_execute', label: 'Read/act on connected integrations', sensitive: true },
    ],
  },
  {
    id: 'knowledge',
    label: 'Documents & Knowledge',
    description: 'Search uploaded documents and your organization’s shared knowledge base.',
    tools: [
      { name: 'search_documents', label: 'Search uploaded documents' },
      { name: 'search_business_context', label: 'Search business knowledge, CRM & mail context' },
      { name: 'query_database', label: 'Look up saved notes & preferences' },
    ],
  },
  {
    id: 'web',
    label: 'Web Search',
    description: 'Search the public internet for information not in your own knowledge base.',
    tools: [{ name: 'web_search', label: 'Search the web' }],
  },
  {
    id: 'directory',
    label: 'Employee Directory',
    description: 'Look up people in your organization.',
    tools: [{ name: 'employee_lookup', label: 'Look up employees' }],
  },
];

export const MEMORY_TOOL = 'remember';

export function isSensitiveTool(name: string): boolean {
  return TOOL_SYSTEMS.some((system) => system.tools.some((t) => t.name === name && t.sensitive));
}

export function isSystemEnabled(system: ToolSystem, allowedTools: string[]): boolean {
  return system.tools.some((t) => allowedTools.includes(t.name));
}

// Toggling a system on grants its non-sensitive (view/search) tools by
// default — sensitive ones (send/write) stay an explicit opt-in in the
// Tools & Capabilities step, never auto-granted.
export function defaultToolsForSystem(system: ToolSystem): string[] {
  return system.tools.filter((t) => !t.sensitive).map((t) => t.name);
}

export function toolLabel(name: string): string {
  for (const system of TOOL_SYSTEMS) {
    const tool = system.tools.find((t) => t.name === name);
    if (tool) return tool.label;
  }
  return name === MEMORY_TOOL ? 'Remember important details' : name;
}
