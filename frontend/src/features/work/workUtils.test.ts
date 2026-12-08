import { describe, expect, it } from 'vitest';
import type { HierarchyPerson } from '@/services/workAutomationService';
import type { WorkTask } from '@/services/workAutomationService';
import { canGiveReason, dueLabel, evidenceLabel, managerCandidates, platformLabel, skipReasonLabel, STATUS_LABEL, tasksToCsv } from './workUtils';
import { shouldSyncFor } from './useWorkSyncOnOpen';

const t = (over: Partial<WorkTask> = {}): WorkTask => ({
  id: 't1',
  assignedTo: 'u1',
  title: 'Call Asha',
  priority: 'high',
  status: 'pending',
  effectiveStatus: 'pending',
  sourcePlatform: 'hoops',
  sourceType: 'deal',
  sourceRecordId: 'd1',
  ...over,
});

describe('canGiveReason (the only employee input)', () => {
  it('lets the assignee explain unfinished, blocked, overdue or unverifiable work', () => {
    for (const s of ['pending', 'in_progress', 'blocked', 'overdue', 'unable_to_verify'] as const) expect(canGiveReason(t({ effectiveStatus: s }), 'u1')).toBe(true);
  });
  it('never for completed work, and never for someone else’s task (managers included)', () => {
    expect(canGiveReason(t({ status: 'completed', effectiveStatus: 'completed' }), 'u1')).toBe(false);
    expect(canGiveReason(t(), 'boss')).toBe(false);
  });
});

describe('statuses', () => {
  it('names every system status, including unable to verify', () => {
    expect(STATUS_LABEL.unable_to_verify).toBe('Unable to verify');
    expect(STATUS_LABEL.overdue).toBe('Overdue');
    expect(STATUS_LABEL.blocked).toBe('Blocked');
  });
});

describe('tasksToCsv', () => {
  it('exports what is shown, quoting commas, and includes evidence and the reason', () => {
    const csv = tasksToCsv([
      t({ title: 'Close deal, Caps', reason: { reason: 'Customer did not answer the call.', date: '2026-11-24', at: '2026-11-24T10:00:00Z' } }),
      t({ id: 't2', title: 'Won', status: 'completed', effectiveStatus: 'completed', completionEvidence: { type: 'source_status', detail: 'Deal marked won in hoops.', at: '2026-11-24T09:00:00Z' } }),
    ]);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Title,Status,Priority,Platform,Assigned,Due,Last verified,Evidence,Reason');
    expect(lines[1]).toContain('"Close deal, Caps"');
    expect(lines[1]).toContain('Customer did not answer the call.');
    expect(lines[2]).toContain('Deal marked won in hoops.');
  });
});

describe('managerCandidates', () => {
  const people: HierarchyPerson[] = [
    { id: 'boss', name: 'Boss', email: 'b@x.io', active: true },
    { id: 'lead', name: 'Lead', email: 'l@x.io', active: true, reportingManagerId: 'boss' },
    { id: 'emp', name: 'Emp', email: 'e@x.io', active: true, reportingManagerId: 'lead' },
    { id: 'gone', name: 'Gone', email: 'g@x.io', active: false },
    { id: 'other', name: 'Other', email: 'o@x.io', active: true },
  ];
  it('excludes the person, everyone below them, and inactive people', () => {
    expect(managerCandidates(people, 'boss').map((p) => p.id)).toEqual(['other']);
    expect(managerCandidates(people, 'emp').map((p) => p.id)).toEqual(['boss', 'lead', 'other']);
    expect(managerCandidates(people, 'lead').map((p) => p.id)).toEqual(['boss', 'other']);
  });
});

describe('labels', () => {
  it('labels deadlines in whole days', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    expect(dueLabel(undefined, now)).toBe('');
    expect(dueLabel('2026-11-21T12:00:00Z', now)).toBe('Overdue by 3 days');
    expect(dueLabel('2026-11-23T11:00:00Z', now)).toBe('Overdue by 1 day');
    expect(dueLabel('2026-11-24T20:00:00Z', now)).toMatch(/^Due /);
  });
  it('names platforms, evidence and skipped deliveries in plain words', () => {
    expect(platformLabel('hoops')).toBe('Hoops');
    expect(platformLabel('zoho')).toBe('Zoho');
    expect(evidenceLabel('manual_verified')).toBe('Verified by a person');
    expect(skipReasonLabel('no_manager_configured')).toMatch(/No reporting manager/);
    expect(skipReasonLabel('some_new_reason')).toBe('some new reason');
  });
});

describe('shouldSyncFor', () => {
  it('asks for a sync once per person per tab, and never without a user', () => {
    const seen = new Set<string>();
    expect(shouldSyncFor(undefined, seen)).toBe(false);
    expect(shouldSyncFor('u1', seen)).toBe(true);
    expect(shouldSyncFor('u1', seen)).toBe(false);
    expect(shouldSyncFor('u2', seen)).toBe(true);
  });
});
