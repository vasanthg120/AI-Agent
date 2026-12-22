import { AgentId, InsightKind } from './insight.types';

// Haive's agents — who watches what. One list, read by the scanner (which
// detectors make up an agent), the Agent Workforce page and the chat's
// specialists (python-agent app/agent/specialists.py has the conversation side).
//
// Background agents never call an AI: they read records and count. The AI is
// used only when a person opens something (a conversation, a call discussion,
// the daily briefing) — see `usesAi`.

export interface AgentDefinition {
  id: AgentId;
  name: string;
  role: string;
  // What it reads to find things.
  watches: string[];
  // The insight kinds it finds.
  finds: InsightKind[];
  // What it can do, and how.
  canDo: string[];
  usesAi: string;
}

export const AGENTS: AgentDefinition[] = [
  {
    id: 'orchestrator',
    name: 'Orchestrator',
    role: 'Receives every event, decides which agents look at it, keeps one result per issue and watches whether it gets resolved.',
    watches: ['Events from calls, email, CRM sync and tasks', 'Mailbox and CRM connections'],
    finds: ['sync_problem'],
    canDo: ['Runs the other agents on events and every 30 minutes', 'Routes your questions to the right specialist in Haive chat'],
    usesAi: 'In chat only: understanding your question and combining specialists’ answers.',
  },
  {
    id: 'business',
    name: 'Business Intelligence',
    role: 'Compares revenue with the same days last month and spots when the business is falling behind or pulling ahead.',
    watches: ['Won deals by the day they closed'],
    finds: ['revenue_pace'],
    canDo: ['Explains revenue changes in chat with the deals behind them'],
    usesAi: 'Never in the background. Explanations are written when you ask.',
  },
  {
    id: 'sales',
    name: 'Sales Intelligence',
    role: 'Finds high-value open deals that have gone quiet and deals that passed their closing date.',
    watches: ['Open deals: value, last change, closing date'],
    finds: ['stalled_deals', 'past_due_deals'],
    canDo: ['Prepares follow-up tasks for each deal (run after your approval)'],
    usesAi: 'Never in the background.',
  },
  {
    id: 'customer',
    name: 'Customer Intelligence',
    role: 'Finds customers who need attention: quotations with no answer, repeat buyers who stopped buying, emails and enquiries waiting for a reply.',
    watches: ['Quotations and who they are for', 'The AI Email Inbox’s “needs a reply” list'],
    finds: ['customer_at_risk', 'enquiries_waiting', 'emails_overdue'],
    canDo: ['Prepares a follow-up task for the customer’s deal', 'Drafts a follow-up email in chat when you ask'],
    usesAi: 'Never in the background. Drafts are written when you ask.',
  },
  {
    id: 'calls',
    name: 'Call Intelligence',
    role: 'Reads every reviewed call: flags calls that went badly or missed a sale, and calls worth sharing as good examples.',
    watches: ['Call Intelligence reports (scores, objections, missed opportunities)'],
    finds: ['call_review', 'call_highlight'],
    canDo: ['Answers questions about any reviewed call, with quotes from the transcript', 'Writes coaching plans and follow-up emails from the call'],
    usesAi: 'Each call is reviewed once when it ends. Questions about a call are answered when asked.',
  },
  {
    id: 'employee',
    name: 'Employee Performance',
    role: 'Notices who is improving or slipping on calls, and who has follow-ups piling up.',
    watches: ['Call scores per person over two-week periods', 'Overdue tasks per person'],
    finds: ['call_trend', 'overdue_follow_ups'],
    canDo: ['Prepares a task for the person (run after their manager’s approval)'],
    usesAi: 'Never in the background.',
  },
  {
    id: 'finance',
    name: 'Finance Intelligence',
    role: 'Keeps the value of quotations awaiting the customer’s decision in view, flags agreed quotations that earn little or lose money after vendor costs, and vendor bills past their due date. Seen only by people who may open Finance or Vendor Profitability.',
    watches: [
      'Quotations sent and not yet accepted or rejected',
      'Agreed quotations with every linked vendor bill counted (Vendor Profitability, last 90 days)',
      'Vendor bills in Finance AI: due date and what is still owed',
    ],
    finds: ['quotes_waiting', 'low_margin_quotes', 'overdue_bills'],
    canDo: ['Explains which quotations are waiting, in chat', 'Explains which quotations earn too little and which bills to pay first, in chat'],
    usesAi: 'Never in the background.',
  },
  {
    id: 'action',
    name: 'Action & Execution',
    role: 'Runs the actions you approve, re-checking your permission at that moment, and records every result.',
    watches: ['The Action Center'],
    finds: [],
    canDo: ['Creates follow-up tasks on deals', 'Gives tasks to team members', 'Sets reminders for you'],
    usesAi: 'Never. Actions run exactly as shown when you approved them.',
  },
];

export const AGENT_BY_ID = new Map(AGENTS.map((a) => [a.id, a]));

/** The background agents a scan can run (the action agent runs approvals, not scans). */
export const SCANNING_AGENTS: AgentId[] = ['orchestrator', 'business', 'sales', 'customer', 'calls', 'employee', 'finance'];

/** Which agents an event wakes up. */
export const EVENT_AGENTS: Record<string, AgentId[]> = {
  'call.scored': ['calls', 'employee'],
  'email.synced': ['customer', 'orchestrator'],
  'crm.synced': ['business', 'sales', 'customer', 'finance', 'orchestrator'],
  'task.changed': ['employee'],
  'manual.scan': SCANNING_AGENTS,
};
