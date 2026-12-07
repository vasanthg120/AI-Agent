// What Haive may do, and with whose say-so. One table, shown as is on the
// Action Center ("What Haive may do") and enforced by actions.service.ts.
//
//  Level 1 — read and analyse: runs on its own, within the person's own access.
//  Level 2 — recommend and prepare: drafts and plans, nothing leaves HaiVE.
//  Level 3 — approval required: a person approves this exact action first,
//            and their permission is checked again at that moment.
//  Level 4 — restricted: Haive never does it. A person does it in the app.

export type ActionLevel = 1 | 2 | 3 | 4;

export interface PolicyEntry {
  id: string;
  level: ActionLevel;
  label: string;
  how: string;
  // Runs from the Action Center (the level-3 actions); the rest happen in conversation, or never.
  executable: boolean;
}

export const ACTION_POLICY: PolicyEntry[] = [
  { id: 'read_analyze', level: 1, label: 'Read and analyse business data', how: 'Within your own access: what you can see in HaiVE, Haive can read for you.', executable: false },
  { id: 'background_checks', level: 1, label: 'Watch for issues in the background', how: 'Counted checks every 30 minutes and on every event. No AI, no cost.', executable: false },
  { id: 'draft_email', level: 2, label: 'Draft emails', how: 'Written in a conversation or the AI Email Inbox. A person reads and sends it.', executable: false },
  { id: 'coaching_plan', level: 2, label: 'Coaching plans and call reviews', how: 'Written when you ask, from the call’s own transcript.', executable: false },
  { id: 'deal_follow_up_task', level: 3, label: 'Create a follow-up task on a deal', how: 'A HaiVE task for the deal’s owner (or you). The external CRM is never written to.', executable: true },
  { id: 'give_task', level: 3, label: 'Give a task to a team member', how: 'Only someone who manages that person can approve it.', executable: true },
  { id: 'self_reminder', level: 3, label: 'Set a reminder for yourself', how: 'A task on your own To-Do list.', executable: true },
  { id: 'send_email', level: 4, label: 'Send email to customers', how: 'Never automatic. Drafts are sent by a person from the AI Email Inbox.', executable: false },
  { id: 'change_deals', level: 4, label: 'Change deal values, stages or status', how: 'Never. Deals are changed in the CRM by a person.', executable: false },
  { id: 'delete_records', level: 4, label: 'Delete records', how: 'Never.', executable: false },
  { id: 'payments', level: 4, label: 'Payments, refunds and billing', how: 'Never.', executable: false },
  { id: 'bulk_messages', level: 4, label: 'Bulk messages', how: 'Never.', executable: false },
];

const BY_ID = new Map(ACTION_POLICY.map((p) => [p.id, p]));

export function policyOf(kind: string): PolicyEntry | undefined {
  return BY_ID.get(kind);
}

/** Why an action can't be prepared or run, or null when it may (once approved). */
export function refusal(kind: string): string | null {
  const entry = BY_ID.get(kind);
  if (!entry) return 'Haive doesn’t know how to do that.';
  if (entry.level === 4) return `${entry.label} is restricted: ${entry.how}`;
  if (!entry.executable) return `${entry.label} happens in a conversation, not as an approved action.`;
  return null;
}
