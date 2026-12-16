import type { IconType } from 'react-icons';
import {
  FiBookOpen,
  FiCheckSquare,
  FiCpu,
  FiDollarSign,
  FiGrid,
  FiInbox,
  FiLink2,
  FiMessageSquare,
  FiPhoneCall,
  FiTrendingUp,

  FiZap,
} from 'react-icons/fi';
import { ROUTES } from '@/constants/routes';

// Everything the public website says lives in this folder (content/*), so the
// copy can change without touching a component. Every capability named here
// exists in the application (see docs/haive-intelligence.md and the features/*
// folders); nothing is promised that the product does not do.

export const BRAND = {
  name: 'Haive AI',
  shortName: 'Haive',
  tagline: 'AI that doesn’t just answer. It operates.',
  description:
    'Haive AI is an agent workforce for growing businesses: it understands your business, connects your tools, recommends the next move and carries out approved work.',
  logo: '/haive-logo.png',
} as const;

export const MARKETING_ROUTES = {
  home: '/',
  product: '/product',
  contact: '/contact',
  privacy: '/privacy',
  terms: '/terms',
} as const;

/** Paths into the existing app: sign-in and sign-up are the app's own pages. */
export const APP_LINKS = {
  signIn: ROUTES.login,
  getStarted: ROUTES.register,
  bookDemo: `${MARKETING_ROUTES.contact}?topic=demo`,
} as const;

export type ProductModuleId =
  | 'ai-agent'
  | 'command-center'
  | 'action-center'
  | 'agent-workforce'
  | 'call-copilot'
  | 'email-intelligence'
  | 'sales-intelligence'
  | 'finance'
  | 'business-knowledge'
  | 'work-automation'
  | 'integrations';

export type ModuleVisualKind =
  | 'chat'
  | 'command'
  | 'approvals'
  | 'agents'
  | 'call'
  | 'inbox'
  | 'pipeline'
  | 'finance'
  | 'knowledge'
  | 'todo'
  | 'integrations';

export interface ProductModule {
  id: ProductModuleId;
  name: string;
  icon: IconType;
  /** One line, shown in the Product menu. */
  menuLine: string;
  /** One sentence: what it is. */
  summary: string;
  /** The business problem it removes. */
  problem: string;
  capabilities: string[];
  visual: ModuleVisualKind;
  group: 'platform' | 'modules';
}

export const PRODUCT_MODULES: ProductModule[] = [
  {
    id: 'ai-agent',
    name: 'Haive AI Agent',
    icon: FiMessageSquare,
    menuLine: 'Ask, decide and act in one conversation',
    summary:
      'A conversational agent that answers from your own CRM, inbox, calendar and documents, then drafts, schedules and follows up when you ask.',
    problem: 'Answers are scattered across five systems, and every question turns into a hunt.',
    capabilities: [
      'Reads deals, quotes, customers and notes from your connected CRM',
      'Searches your company documents and cites where each answer came from',
      'Drafts emails and WhatsApp follow-ups, and sends them when you say so',
      'Knows the page you are on: “this call”, “this deal”, “this customer”',
      'Voice in and out: ask out loud, hear the answer, interrupt with a tap',
    ],
    visual: 'chat',
    group: 'platform',
  },
  {
    id: 'command-center',
    name: 'AI Command Center',
    icon: FiGrid,
    menuLine: 'Today at a glance: what needs you and why',
    summary:
      'Haive’s home screen. What its agents found, the figures that matter today, and what Haive recommends doing about them.',
    problem: 'Important signals sit unread in dashboards nobody has time to check.',
    capabilities: [
      'Findings ranked by severity, each with the evidence behind it',
      'Key figures for today next to what changed since yesterday',
      'One finding per real issue, closed automatically when it clears',
      '“Useful / not useful” feedback that tunes what you are shown',
    ],
    visual: 'command',
    group: 'platform',
  },
  {
    id: 'action-center',
    name: 'Action Center',
    icon: FiCheckSquare,
    menuLine: 'Prepared actions, waiting for your approval',
    summary:
      'Every action Haive prepares, with the reason and the exact change it will make, run only after the right person approves it.',
    problem: 'Automation you cannot see or stop is automation nobody trusts.',
    capabilities: [
      'Four clear permission levels, from read-only to never-automated',
      'Approve, decline or “not now”, and Haive remembers the choice',
      'The approver’s own permissions are re-checked at the moment it runs',
      'Every step recorded on the action and in the audit log',
    ],
    visual: 'approvals',
    group: 'platform',
  },
  {
    id: 'agent-workforce',
    name: 'Agent Workforce',
    icon: FiCpu,
    menuLine: 'Specialist agents watching the business around the clock',
    summary:
      'A team of specialist agents (sales, customer, call, finance, team performance and more) that look at your business every 30 minutes and whenever something changes.',
    problem: 'Deals go quiet, customers wait and follow-ups slip, and nobody notices until it costs you.',
    capabilities: [
      'Sales: high-value deals with no movement and deals past their closing date',
      'Customers: unanswered quotes, enquiries waiting hours, emails waiting a day',
      'Calls: low scores, missed buying signals and unhandled objections',
      'Build your own AI roles with the Agent Builder, with scoped tools and data',
    ],
    visual: 'agents',
    group: 'platform',
  },
  {
    id: 'call-copilot',
    name: 'Call Copilot',
    icon: FiPhoneCall,
    menuLine: 'Live coaching, summaries and scored calls',
    summary:
      'Suggestions while you talk, then a summary, a score and a coaching report after every call, with recordings you can question.',
    problem: 'Managers can review a handful of calls a week. Most coaching moments are lost.',
    capabilities: [
      'Live suggestions during the conversation',
      'Call summary, score out of 10 and a coach report afterwards',
      '“Ask Haive” about any call, with quotes checked against the transcript',
      'A browser dialer your team can install on desktop and mobile',
    ],
    visual: 'call',
    group: 'modules',
  },
  {
    id: 'email-intelligence',
    name: 'AI Email Inbox',
    icon: FiInbox,
    menuLine: 'A sorted inbox that drafts the reply',
    summary:
      'Connects Outlook, Gmail or Zoho Mail, sorts what needs a reply, drafts it, and watches response times so nothing slips past its deadline.',
    problem: 'Customer emails get buried, and slow replies quietly lose business.',
    capabilities: [
      'Separates customer emails that need a reply from everything else',
      'AI-drafted replies, ready for a person to review and send',
      'Response-time targets with alerts before a deadline is missed',
      'Automatic follow-up reminders for threads waiting on the customer',
    ],
    visual: 'inbox',
    group: 'modules',
  },
  {
    id: 'sales-intelligence',
    name: 'Sales & Customer Intelligence',
    icon: FiTrendingUp,
    menuLine: 'Pipeline, customers and team performance in one view',
    summary:
      'Inquiries, quotes, invoices and email for every customer in one view, with live pipeline, revenue and per-employee performance.',
    problem: 'Revenue data lives in the CRM, conversations in the inbox and nobody sees the whole customer.',
    capabilities: [
      'A 360° view of each customer across CRM, email and calls',
      'Revenue tracked against the same days last month, with alerts on big swings',
      'Employee activity across sales, email, calls and working time',
      'Financial, customer and team reports ready to share',
    ],
    visual: 'pipeline',
    group: 'modules',
  },
  {
    id: 'finance',
    name: 'Finance AI',
    icon: FiDollarSign,
    menuLine: 'Vendor documents and quotations under control',
    summary:
      'Keeps vendor payment documents in one place, paid and pending, and flags quotations that have been waiting too long for a decision.',
    problem: 'Supplier paperwork and open quotations drift until they become a cash-flow surprise.',
    capabilities: [
      'Vendor payment documents tracked as paid or pending',
      'Quotations awaiting a decision for 7 to 60 days surfaced automatically',
      'Connects to Xero, Zoho Books, MYOB and Square for accounting data',
    ],
    visual: 'finance',
    group: 'modules',
  },
  {
    id: 'business-knowledge',
    name: 'Business Knowledge',
    icon: FiBookOpen,
    menuLine: 'What the AI knows about your business',
    summary:
      'Your policies, price lists and procedures, made searchable for the agent, with answers that point to their source and gaps flagged before customers find them.',
    problem: 'Staff give different answers to the same question because the source of truth is hard to find.',
    capabilities: [
      'Upload documents or connect Google Drive and OneDrive',
      'Answers sourced from your own material, with the passage cited',
      'Flags missing essentials, such as an undocumented returns policy',
    ],
    visual: 'knowledge',
    group: 'modules',
  },
  {
    id: 'work-automation',
    name: 'Work Automation',
    icon: FiZap,
    menuLine: 'An automatic To-Do and end-of-day report',
    summary:
      'Each employee’s To-Do is generated before the day starts from their deals, quotes and emails, and an end-of-day report closes the loop.',
    problem: 'People spend the first hour of the day working out what to do, and the last hour reporting on it.',
    capabilities: [
      'Tasks drawn from owned deals, quotes and unanswered customer emails',
      'Closed automatically when the work is actually done',
      'An end-of-day summary for each person, and a team view for managers',
    ],
    visual: 'todo',
    group: 'modules',
  },
  {
    id: 'integrations',
    name: 'Integrations',
    icon: FiLink2,
    menuLine: 'CRM, email, accounting, files and telephony',
    summary:
      'Haive works inside the tools you already run: CRMs, mailboxes, accounting, cloud files and phone systems, plus Zapier and webhooks for the rest.',
    problem: 'A new tool that ignores your existing systems becomes one more silo.',
    capabilities: [
      'CRM: Salesforce, Zoho CRM, Pantheras CRM, Hoops, GorillaDash',
      'Email: Outlook, Gmail and Zoho Mail',
      'Finance: Xero, Zoho Books, Zoho Payroll, MYOB, Square',
      'Files and calls: Google Drive, OneDrive, Twilio, Plivo, WhatsApp',
    ],
    visual: 'integrations',
    group: 'modules',
  },
];

export const moduleById = (id: ProductModuleId) => PRODUCT_MODULES.find((m) => m.id === id)!;
export const productAnchor = (id: ProductModuleId) => `${MARKETING_ROUTES.product}#${id}`;

export interface NavItem {
  label: string;
  to: string;
}

/** The header, left to right. "Product" opens the module menu instead of linking. */
export const PRIMARY_NAV: (NavItem | { label: 'Product'; menu: true })[] = [
  { label: 'Home', to: MARKETING_ROUTES.home },
  { label: 'Product', menu: true },
  { label: 'Solutions', to: '/#solutions' },
  { label: 'How It Works', to: '/#how-it-works' },
  { label: 'Contact Us', to: MARKETING_ROUTES.contact },
];

export const FOOTER_COLUMNS: { title: string; links: NavItem[] }[] = [
  {
    title: 'Product',
    links: [
      { label: 'Product Overview', to: MARKETING_ROUTES.product },
      { label: 'Haive AI Agent', to: productAnchor('ai-agent') },
      { label: 'Agent Workforce', to: productAnchor('agent-workforce') },
      { label: 'Call Copilot', to: productAnchor('call-copilot') },
      { label: 'Integrations', to: productAnchor('integrations') },
    ],
  },
  {
    title: 'Company',
    links: [
      { label: 'About Us', to: '/#about' },
      { label: 'Contact Us', to: MARKETING_ROUTES.contact },
      { label: 'Book a Demo', to: APP_LINKS.bookDemo },
    ],
  },
  {
    title: 'Legal',
    links: [
      { label: 'Privacy Policy', to: MARKETING_ROUTES.privacy },
      { label: 'Terms and Conditions', to: MARKETING_ROUTES.terms },
    ],
  },
];

/**
 * Social profiles shown in the footer. Empty until real profiles are confirmed:
 * add `{ label: 'LinkedIn', href: 'https://…' }` here and the footer shows it.
 */
export const SOCIAL_LINKS: { label: 'LinkedIn' | 'X' | 'YouTube'; href: string }[] = [];

/** Integration logos shipped with the app (public/integrations), shown on the website. */
export const INTEGRATIONS: { name: string; logo?: string; category: string }[] = [
  { name: 'Salesforce', logo: '/integrations/salesforce.svg', category: 'CRM' },
  { name: 'Zoho CRM', logo: '/integrations/zoho.svg', category: 'CRM' },
  { name: 'Pantheras CRM', logo: '/integrations/pantheras.png', category: 'CRM' },
  { name: 'Hoops', logo: '/integrations/hoops.png', category: 'CRM' },
  { name: 'GorillaDash', logo: '/integrations/gorilla-dash.png', category: 'CRM' },
  { name: 'Outlook', logo: '/integrations/outlook.svg', category: 'Email & calendar' },
  { name: 'Gmail', logo: '/integrations/gmail.svg', category: 'Email & calendar' },
  { name: 'Xero', logo: '/integrations/xero.svg', category: 'Finance' },
  { name: 'Zoho Books', logo: '/integrations/zohobooks.svg', category: 'Finance' },
  { name: 'Zoho Payroll', logo: '/integrations/zohopayroll.svg', category: 'Finance' },
  { name: 'MYOB', logo: '/integrations/myob.svg', category: 'Finance' },
  { name: 'Square', logo: '/integrations/square.png', category: 'Finance' },
  { name: 'Google Drive', logo: '/integrations/google-drive.svg', category: 'Files' },
  { name: 'OneDrive', logo: '/integrations/onedrive.svg', category: 'Files' },
  { name: 'Twilio', logo: '/integrations/twilio.svg', category: 'Calls & messaging' },
  { name: 'Plivo', logo: '/integrations/plivo.svg', category: 'Calls & messaging' },
  { name: 'WhatsApp', logo: '/integrations/whatsapp.svg', category: 'Calls & messaging' },
  { name: 'Zapier', logo: '/integrations/zapier.svg', category: 'Automation' },
];

