import type { IconType } from 'react-icons';
import {
  FiActivity,
  FiBarChart2,
  FiBell,
  FiBriefcase,
  FiCheckCircle,
  FiClipboard,
  FiCompass,
  FiDatabase,
  FiEdit3,
  FiGitMerge,
  FiHeadphones,
  FiLayers,
  FiLink,
  FiMail,
  FiMessageCircle,
  FiMic,
  FiPlay,
  FiShield,
  FiTarget,
  FiUserCheck,
  FiUsers,
  FiZap,
} from 'react-icons/fi';

export const HERO = {
  eyebrow: 'The AI workforce for growing businesses',
  title: 'Your business deserves more than an AI assistant.',
  lead: 'Meet Haive AI: the intelligent agent workforce that understands your business, connects your tools, makes decisions and executes real work.',
  primaryCta: 'Explore Haive AI',
  secondaryCta: 'Book a Demo',
  proof: ['Works with your CRM, inbox and phones', 'Every action approved by a person', 'Create a workspace in about a minute'],
};

export const INTRO = {
  eyebrow: 'Meet Haive',
  title: 'Meet the AI workforce built for your business.',
  lead: 'Chatbots answer questions. Assistants write drafts. Haive runs alongside your team: it watches the pipeline, the inbox and the phones, spots what needs attention, prepares the next step and carries it out once you approve.',
  points: [
    {
      title: 'Grounded in your business',
      text: 'Answers come from your own CRM, emails, calls and documents, not from guesses.',
    },
    {
      title: 'Always looking',
      text: 'Specialist agents review the business every 30 minutes and whenever something changes.',
    },
    {
      title: 'Acts, with permission',
      text: 'Haive prepares the action; a person approves it; Haive carries it out and records it.',
    },
  ],
};

export interface Step {
  key: string;
  title: string;
  text: string;
  detail: string;
  icon: IconType;
}

export const STEPS: Step[] = [
  {
    key: 'understand',
    title: 'Understand',
    text: 'Understands your business context, data, workflows and objectives.',
    detail:
      'Haive reads your deals, quotes, customer emails, call transcripts and company documents, so every answer and recommendation starts from how your business actually runs.',
    icon: FiCompass,
  },
  {
    key: 'reason',
    title: 'Reason',
    text: 'Analyses information, identifies opportunities and determines the next best action.',
    detail:
      'Specialist agents look for real issues: a high-value deal gone quiet, a quote without an answer, a customer email past its response time, a call with a missed buying signal.',
    icon: FiActivity,
  },
  {
    key: 'connect',
    title: 'Connect',
    text: 'Connects your business systems, applications and information sources.',
    detail:
      'CRM, mailboxes, accounting, cloud files and telephony feed one picture of each customer, so nothing depends on someone remembering to check another system.',
    icon: FiGitMerge,
  },
  {
    key: 'decide',
    title: 'Decide',
    text: 'Makes context-aware recommendations within the permissions you configure.',
    detail:
      'Every suggested action carries its reason and a permission level. Haive only ever proposes what the person approving it is allowed to do.',
    icon: FiTarget,
  },
  {
    key: 'execute',
    title: 'Execute',
    text: 'Performs approved tasks and automates business workflows.',
    detail:
      'Approved actions run through the app’s own services, are re-checked at the moment they run, and are written to the audit log, step by step.',
    icon: FiPlay,
  },
];

export const CAPABILITIES: { title: string; text: string; icon: IconType }[] = [
  {
    title: 'Business-aware conversations',
    text: 'Ask about any customer, deal or policy and get an answer drawn from your own records.',
    icon: FiMessageCircle,
  },
  {
    title: 'Contextual memory',
    text: 'Haive remembers the conversation and knows which call, deal or customer you have open.',
    icon: FiLayers,
  },
  {
    title: 'Autonomous monitoring',
    text: 'Background agents raise findings on their own, ranked by how much they matter.',
    icon: FiActivity,
  },
  {
    title: 'CRM integration',
    text: 'Reads and updates deals, quotes, accounts and notes in the CRM you already use.',
    icon: FiDatabase,
  },
  {
    title: 'Voice interactions',
    text: 'Speak a question, hear a spoken briefing, and interrupt the answer with a tap.',
    icon: FiMic,
  },
  {
    title: 'Human approval workflows',
    text: 'Anything that changes your business waits for the right person to approve it.',
    icon: FiUserCheck,
  },
  {
    title: 'Multi-agent collaboration',
    text: 'Sales, customer, call, finance and performance agents share findings through one orchestrator.',
    icon: FiUsers,
  },
  {
    title: 'Governed by design',
    text: 'Role-based access, spending budgets for AI work, and a full audit trail of every action.',
    icon: FiShield,
  },
];

export interface UseCase {
  title: string;
  text: string;
  icon: IconType;
  prompt: string;
}

export const USE_CASES: UseCase[] = [
  {
    title: 'Sales operations',
    text: 'Spot stalled high-value deals and deals past their closing date before the quarter is lost.',
    icon: FiBarChart2,
    prompt: 'Which deals haven’t moved this week?',
  },
  {
    title: 'Lead & enquiry management',
    text: 'Enquiries waiting more than two hours are surfaced automatically, day or night.',
    icon: FiClipboard,
    prompt: 'Who haven’t we followed up with this week?',
  },
  {
    title: 'Customer relationships',
    text: 'Walk into every call with the full history: quotes, emails, past calls and what is still open.',
    icon: FiHeadphones,
    prompt: 'Catch me up on this customer before my call.',
  },
  {
    title: 'Customer communication',
    text: 'An inbox that drafts the reply and warns you before a response deadline is missed.',
    icon: FiMail,
    prompt: 'Draft a follow-up about their quote.',
  },
  {
    title: 'Call performance',
    text: 'Every call summarised and scored, with coaching on objections and missed buying signals.',
    icon: FiCheckCircle,
    prompt: 'Why did we lose that account?',
  },
  {
    title: 'Business administration',
    text: 'Automatic To-Do lists every morning and an end-of-day report every evening.',
    icon: FiBriefcase,
    prompt: 'What’s my end-of-day summary?',
  },
];

/** "Why Haive?": what each kind of tool does out of the box. Kept to plain, defensible distinctions. */
export type ComparisonValue = string | boolean;

export const COMPARISON = {
  columns: [
    { name: 'AI chatbot', tagline: 'Answers questions', icon: FiMessageCircle },
    { name: 'AI assistant', tagline: 'Helps when asked', icon: FiEdit3 },
    { name: 'Haive AI Agent', tagline: 'Runs alongside your team', badge: 'Built to operate' },
  ],
  rows: [
    { label: 'Business context', icon: FiDatabase, values: ['Generic knowledge', 'What you paste in', 'Your CRM, inbox, calls and documents'] },
    { label: 'Connected applications', icon: FiLink, values: ['None', 'A few, one at a time', 'CRM, email, accounting, files and phones together'] },
    { label: 'Notices issues on its own', icon: FiBell, values: [false, false, 'Specialist agents watch the business and raise what matters'] },
    { label: 'Memory', icon: FiLayers, values: ['Within one chat', 'Within one chat', 'Conversation, page context and history per customer'] },
    { label: 'Decision support', icon: FiCompass, values: [false, 'When asked', 'Ranked findings with the evidence and a next step'] },
    { label: 'Human approvals', icon: FiShield, values: [false, false, 'Four permission levels, enforced on every action'] },
    { label: 'Workflow execution', icon: FiZap, values: [false, 'Drafts only', 'Runs approved actions and records each step'] },
  ] as { label: string; icon: IconType; values: ComparisonValue[] }[],
  cta: 'See it on your business',
};

export const FINAL_CTA = {
  title: 'Stop managing every task. Start operating smarter.',
  lead: 'Give your business an intelligent AI workforce that works alongside your team.',
  primary: 'Get Started',
  secondary: 'Talk to Our Team',
};

export const ABOUT = {
  title: 'Built for teams that run on customers.',
  text: 'Haive is built for owner-led and growing businesses (retailers, service companies, sales teams) where every enquiry, quote and call matters and nobody has time to watch every system. One assistant, tuned to each role: a store manager sees today’s operations, a consultant sees the pipeline, an owner sees the whole business.',
};
