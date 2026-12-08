import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { FiArrowUpRight, FiChevronDown, FiChevronUp } from 'react-icons/fi';
import type { AiAction, PolicyEntry } from '@/services/intelligenceService';
import { ago } from './format';
import cc from './CommandCenter.module.css';

export const ACTION_STATUS_WORD: Record<AiAction['status'], string> = {
  proposed: 'Waiting for a decision',
  executing: 'In progress',
  done: 'Done',
  failed: 'Failed — nothing was changed',
  rejected: 'Dismissed',
  expired: 'No longer needed',
};

const LEVEL_TITLE: Record<number, string> = {
  1: 'Haive does these on its own',
  2: 'Haive prepares these; a person uses them',
  3: 'Only after a person approves',
  4: 'Haive never does these',
};

/** One decided action: what happened, who decided, and its record of events. */
export function HistoryRow({ action }: { action: AiAction }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  return (
    <li className={cc.historyRow}>
      <button type="button" className={cc.historyMain} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={clsx(cc.statusChip, cc[`s_${action.status}`])}>{ACTION_STATUS_WORD[action.status]}</span>
        <span className={cc.historyTitle}>{action.title}</span>
        <span className={cc.muted}>{ago(action.decidedAt ?? action.createdAt)}</span>
        {open ? <FiChevronUp aria-hidden /> : <FiChevronDown aria-hidden />}
      </button>
      {open && (
        <div className={cc.historyDetail}>
          {action.result?.summary && <p>{action.result.summary}</p>}
          {action.error && <p className={cc.errorText}>{action.error}</p>}
          {action.decidedByName && (
            <p className={cc.muted}>
              {action.status === 'rejected' ? 'Dismissed' : 'Approved'} by {action.decidedByName}
            </p>
          )}
          <ol className={cc.audit} aria-label="What happened, in order">
            {action.audit.map((a, i) => (
              <li key={i}>
                <span className={cc.muted}>{new Date(a.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span> {a.event}
                {a.note ? ` — ${a.note}` : ''}
              </li>
            ))}
          </ol>
          {action.result?.link && (
            <button type="button" className={cc.ghostAction} onClick={() => navigate(action.result!.link!)}>
              Open <FiArrowUpRight aria-hidden />
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** The server's own rules for what Haive may do, by how much say-so each needs. */
export function PolicyTable({ policy }: { policy: PolicyEntry[] }) {
  return (
    <div className={cc.policy}>
      {[1, 2, 3, 4].map((level) => (
        <div key={level} className={clsx(cc.policyLevel, cc[`level_${level}`])}>
          <h4>{LEVEL_TITLE[level]}</h4>
          <ul>
            {policy
              .filter((p) => p.level === level)
              .map((p) => (
                <li key={p.id}>
                  <strong>{p.label}</strong>
                  <span>{p.how}</span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
