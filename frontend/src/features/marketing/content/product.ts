import type { IconType } from 'react-icons';
import { FiEye, FiKey, FiLock, FiServer, FiShield, FiSliders, FiUserCheck, FiFileText } from 'react-icons/fi';

export const PRODUCT_HERO = {
  eyebrow: 'Product overview',
  title: 'One platform. A whole AI workforce.',
  lead: 'Haive brings an AI agent, specialist background agents and an approval layer together on top of the systems your business already runs. Here is how each part works.',
};

/** The platform, top to bottom, in plain words (no internal component names). */
export const ARCHITECTURE: { layer: string; title: string; text: string }[] = [
  {
    layer: 'Experience',
    title: 'Where your team works',
    text: 'Command Center, Action Center, chat, AI Email Inbox, Call Copilot and the mobile dialer, each adapted to the person’s role.',
  },
  {
    layer: 'Intelligence',
    title: 'The agent workforce',
    text: 'A conversational agent with business tools, plus specialist agents coordinated by an orchestrator that reviews each business on a schedule and on every event.',
  },
  {
    layer: 'Governance',
    title: 'Permissions and approvals',
    text: 'Role- and module-based access, four action levels, AI spending budgets and an audit trail on everything Haive does.',
  },
  {
    layer: 'Connections',
    title: 'Your existing systems',
    text: 'CRMs, mailboxes, accounting, cloud files and telephony, connected with your own accounts and kept in sync.',
  },
];

export const APPROVAL_LEVELS: { level: number; title: string; text: string; examples: string }[] = [
  { level: 1, title: 'Runs on its own', text: 'Within the person’s own access.', examples: 'Reading data, background checks' },
  { level: 2, title: 'Haive prepares, a person uses it', text: 'Nothing leaves until someone acts on it.', examples: 'Email drafts, coaching plans' },
  {
    level: 3,
    title: 'Runs only after approval',
    text: 'A person approves this exact action first.',
    examples: 'Deal follow-up tasks, assigning a task, reminders',
  },
  {
    level: 4,
    title: 'Never done by Haive',
    text: 'Reserved for people, always.',
    examples: 'Changing deals, deleting records, payments, bulk messages',
  },
];

export const SECURITY: { title: string; text: string; icon: IconType }[] = [
  {
    title: 'Role-based access',
    text: 'Owners, admins, managers and team members see only what their role and module permissions allow, and Haive’s agents follow the same rules.',
    icon: FiSliders,
  },
  {
    title: 'Every business kept separate',
    text: 'Data is scoped to each business in every query; findings about a person are visible only to those allowed to see them.',
    icon: FiServer,
  },
  {
    title: 'Encrypted credentials',
    text: 'Connection secrets for your integrations are encrypted at rest and removed from logs.',
    icon: FiLock,
  },
  {
    title: 'Two-factor sign-in',
    text: 'Authenticator-app two-factor sign-in, active session management and scoped API tokens.',
    icon: FiKey,
  },
  {
    title: 'Complete audit trail',
    text: 'Who approved what, when, and what Haive did as a result, recorded step by step.',
    icon: FiFileText,
  },
  {
    title: 'AI spending controls',
    text: 'Budgets and usage limits for AI work, with full visibility into what each request cost.',
    icon: FiEye,
  },
];

export const HITL = {
  title: 'Humans stay in charge.',
  lead: 'Haive is designed to earn trust gradually. It explains every recommendation, waits for approval on anything that changes your business, and never touches the actions you reserve for people.',
  points: [
    { title: 'Explainable', text: 'Each finding shows the records behind it.', icon: FiEye },
    { title: 'Approved', text: 'Changes wait for the right person.', icon: FiUserCheck },
    { title: 'Accountable', text: 'Every step is written to the audit log.', icon: FiShield },
  ] as { title: string; text: string; icon: IconType }[],
};

export const FAQS: { q: string; a: string }[] = [
  {
    q: 'How is Haive different from ChatGPT or a chatbot?',
    a: 'A chatbot answers from general knowledge. Haive works from your own CRM, inbox, calls and documents, watches the business on its own through specialist agents, and can carry out approved actions inside your systems.',
  },
  {
    q: 'Can Haive send emails or change records without me?',
    a: 'No. Sending email to customers, changing deals, deleting records, payments and bulk messages are never done by Haive. Other actions either wait for approval or only prepare a draft for a person to use.',
  },
  {
    q: 'Which systems does Haive connect to?',
    a: 'Salesforce, Zoho CRM, Pantheras CRM, Hoops and GorillaDash for CRM; Outlook, Gmail and Zoho Mail for email; Xero, Zoho Books, Zoho Payroll, MYOB and Square for finance; Google Drive and OneDrive for files; Twilio, Plivo and WhatsApp for calls and messaging; and Zapier or webhooks for other tools.',
  },
  {
    q: 'Who can see what Haive finds?',
    a: 'Haive follows your team structure. Owners and admins see the whole business, a store manager sees their store, and everyone else sees findings about their own work.',
  },
  {
    q: 'Can we set Haive up differently for different roles?',
    a: 'Yes. AI roles decide what the agent focuses on and which tools and data it may use, and the Agent Builder lets administrators create their own.',
  },
  {
    q: 'Can Haive carry our own brand?',
    a: 'Yes. Haive supports co-branding and white-label branding, including your own logo, colours and custom domain, depending on your plan.',
  },
  {
    q: 'How do we get started?',
    a: 'Create a workspace in about a minute, connect your CRM and mailbox, and Haive starts looking at your business straight away. Or book a demo and we will walk you through it.',
  },
];

/** The specialist agents (backend/src/intelligence/agents.ts), in plain words. */
export const AGENTS: { name: string; finds: string }[] = [
  { name: 'Orchestrator', finds: 'Mailbox or CRM connections that stopped or are running late, and coordinates the rest.' },
  { name: 'Business Intelligence', finds: 'Won revenue well below, or well above, the same days of last month.' },
  { name: 'Sales Intelligence', finds: 'Top-quarter deals with no change for 14+ days, and deals past their closing date.' },
  { name: 'Customer Intelligence', finds: 'Customers at risk, enquiries waiting over 2 hours, emails waiting over 24 hours.' },
  { name: 'Call Intelligence', finds: 'Low-scoring calls, serious concerns, unhandled objections, and great calls to learn from.' },
  { name: 'Employee Performance', finds: 'Meaningful changes in call scores and a build-up of overdue follow-ups.' },
  { name: 'Finance Intelligence', finds: 'Quotations waiting 7 to 60 days for a customer’s decision.' },
  { name: 'Action & Execution', finds: 'Carries out approved actions and records every step.' },
];

export const VOICE = {
  title: 'Talk to your business.',
  lead: 'Haive listens and speaks, so the people who are on the phone or on the shop floor can use it too.',
  points: [
    { title: 'Spoken briefings', text: 'Hear what needs attention today, including what Haive’s agents found overnight.' },
    { title: 'Ask out loud', text: 'Ask a question by voice in chat or about a specific call, and hear the answer read back.' },
    { title: 'Natural control', text: 'Interrupt an answer with a tap, and choose the voice that suits your team.' },
  ],
};
