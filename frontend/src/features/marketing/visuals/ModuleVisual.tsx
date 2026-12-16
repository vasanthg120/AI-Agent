import type { ComponentType } from 'react';
import clsx from 'clsx';
import { FiCheck, FiClock, FiFileText, FiMic, FiPhone, FiSend, FiStar } from 'react-icons/fi';
import type { ModuleVisualKind } from '../content/site';
import { INTEGRATIONS } from '../content/site';
import styles from './ModuleVisual.module.css';

// Small, representative screens for each module, drawn from what the module
// really shows. Sample names and figures are fictional.

function Chat() {
  return (
    <div className={styles.stack}>
      <div className={clsx(styles.bubble, styles.me)}>Catch me up on Harbor &amp; Co before my call.</div>
      <div className={clsx(styles.bubble, styles.ai)}>
        <p>Quote Q-1042 ($18,400) has been open 6 days. Their last email asked about delivery times, still unanswered.</p>
        <span className={styles.source}>
          <FiFileText /> CRM · Outlook · Call on 12 Dec
        </span>
      </div>
      <div className={styles.composer}>
        <FiMic /> <span>Ask Haive anything…</span>
        <span className={styles.send}>
          <FiSend />
        </span>
      </div>
    </div>
  );
}

function Command() {
  return (
    <div className={styles.stack}>
      <div className={styles.kpiRow}>
        <div className={styles.kpi}>
          <span>Won this month</span>
          <strong>$184k</strong>
        </div>
        <div className={styles.kpi}>
          <span>Findings open</span>
          <strong>6</strong>
        </div>
      </div>
      {[
        ['high', 'Revenue 18% below the same days last month'],
        ['med', '2 deals past their closing date'],
        ['low', '3 customers may be at risk'],
      ].map(([tone, text]) => (
        <div key={text} className={styles.row}>
          <span className={clsx(styles.dot, styles[tone])} />
          <span>{text}</span>
        </div>
      ))}
    </div>
  );
}

function Approvals() {
  return (
    <div className={styles.stack}>
      {[
        ['Assign follow-up to Priya', 'Harbor & Co renewal', true],
        ['Reminder for yourself', 'Call back Lumen Studio, Thu 10:00', false],
      ].map(([title, why, done]) => (
        <div key={title as string} className={styles.approval}>
          <div>
            <strong>{title}</strong>
            <span>{why}</span>
          </div>
          <span className={clsx(styles.pill, done ? styles.pillDone : styles.pillCta)}>{done ? <><FiCheck /> Approved</> : 'Approve'}</span>
        </div>
      ))}
      <div className={styles.levels}>
        {[1, 2, 3, 4].map((l) => (
          <span key={l} className={clsx(styles.levelChip, l === 3 && styles.levelOn)}>
            L{l}
          </span>
        ))}
        <span className={styles.muted}>Permission level</span>
      </div>
    </div>
  );
}

function Agents() {
  const agents = ['Orchestrator', 'Sales', 'Customer', 'Calls', 'Finance', 'Performance'];
  return (
    <div className={styles.agentGrid}>
      {agents.map((a, i) => (
        <div key={a} className={styles.agent} style={{ animationDelay: `${i * 0.4}s` }}>
          <span className={styles.agentDot} />
          <strong>{a}</strong>
          <span>{i === 0 ? 'Coordinating' : 'Last look 4 min ago'}</span>
        </div>
      ))}
    </div>
  );
}

function Call() {
  return (
    <div className={styles.stack}>
      <div className={styles.callHead}>
        <span className={styles.callIcon}>
          <FiPhone />
        </span>
        <div>
          <strong>Harbor &amp; Co</strong>
          <span className={styles.muted}>Live · 04:12</span>
        </div>
        <div className={styles.wave} aria-hidden>
          {Array.from({ length: 14 }).map((_, i) => (
            <span key={i} style={{ animationDelay: `${(i % 7) * 0.12}s` }} />
          ))}
        </div>
      </div>
      <div className={styles.suggest}>
        <strong>Suggestion</strong> They mentioned a deadline: confirm the delivery date before discussing price.
      </div>
      <div className={styles.score}>
        <FiStar /> Last call score <strong>8/10</strong>
        <span className={styles.muted}>· coach report ready</span>
      </div>
    </div>
  );
}

function Inbox() {
  return (
    <div className={styles.stack}>
      {[
        ['Needs reply', 'Delivery times for order #2231', '3h left'],
        ['Needs reply', 'Re: Quote for showroom fit-out', 'Due today'],
        ['Waiting on customer', 'Signed proposal?', 'Follow-up Fri'],
      ].map(([tag, subject, due], i) => (
        <div key={subject} className={styles.mail}>
          <span className={clsx(styles.tag, i < 2 ? styles.tagHot : styles.tagCalm)}>{tag}</span>
          <span className={styles.mailSubject}>{subject}</span>
          <span className={styles.due}>
            <FiClock /> {due}
          </span>
        </div>
      ))}
      <div className={styles.draft}>
        <FiFileText /> AI draft ready for review
      </div>
    </div>
  );
}

function Pipeline() {
  const bars = [42, 58, 51, 66, 72, 61, 80, 88];
  return (
    <div className={styles.stack}>
      <div className={styles.kpiRow}>
        <div className={styles.kpi}>
          <span>Open pipeline</span>
          <strong>$1.2M</strong>
        </div>
        <div className={styles.kpi}>
          <span>Win rate</span>
          <strong>34%</strong>
        </div>
      </div>
      <div className={styles.bars} aria-hidden>
        {bars.map((h, i) => (
          <span key={i} style={{ height: `${h}%`, animationDelay: `${i * 0.06}s` }} />
        ))}
      </div>
    </div>
  );
}

function Finance() {
  return (
    <div className={styles.stack}>
      {[
        ['Coastal Supplies', 'Invoice INV-884', 'Paid'],
        ['Metro Freight', 'Invoice MF-2207', 'Pending'],
        ['Northwind', 'Quotation · 9 days', 'Awaiting'],
      ].map(([who, what, status]) => (
        <div key={what} className={styles.row}>
          <span className={styles.grow}>
            <strong>{who}</strong> <span className={styles.muted}>{what}</span>
          </span>
          <span className={clsx(styles.tag, status === 'Paid' ? styles.tagCalm : styles.tagHot)}>{status}</span>
        </div>
      ))}
    </div>
  );
}

function Knowledge() {
  return (
    <div className={styles.stack}>
      <div className={clsx(styles.bubble, styles.me)}>What’s our refund policy?</div>
      <div className={clsx(styles.bubble, styles.ai)}>
        <p>Refunds within 30 days with proof of purchase; custom orders are excluded.</p>
        <span className={styles.source}>
          <FiFileText /> Customer Terms.pdf · section 4
        </span>
      </div>
      <div className={styles.gap}>Missing: a documented warranty policy</div>
    </div>
  );
}

function Todo() {
  return (
    <div className={styles.stack}>
      {[
        ['Reply to Harbor & Co about delivery', true],
        ['Chase quote Q-1042 (6 days)', false],
        ['Update Lumen Studio deal stage', false],
      ].map(([t, done]) => (
        <div key={t as string} className={styles.row}>
          <span className={clsx(styles.check, done && styles.checkDone)}>{done && <FiCheck />}</span>
          <span className={clsx(done && styles.strike)}>{t}</span>
        </div>
      ))}
      <div className={styles.draft}>
        <FiClock /> End-of-day report at 18:00
      </div>
    </div>
  );
}

function Integrations() {
  const withLogos = INTEGRATIONS.filter((i) => i.logo).slice(0, 9);
  return (
    <div className={styles.hub}>
      <span className={styles.hubCore}>
        <img src="/haive-logo.png" alt="" width={28} height={28} />
      </span>
      <div className={styles.hubGrid}>
        {withLogos.map((i) => (
          <span key={i.name} className={styles.hubLogo}>
            <img src={i.logo} alt="" loading="lazy" decoding="async" width={26} height={26} />
          </span>
        ))}
      </div>
    </div>
  );
}

const VISUALS: Record<ModuleVisualKind, ComponentType> = {
  chat: Chat,
  command: Command,
  approvals: Approvals,
  agents: Agents,
  call: Call,
  inbox: Inbox,
  pipeline: Pipeline,
  finance: Finance,
  knowledge: Knowledge,
  todo: Todo,
  integrations: Integrations,
};

export function ModuleVisual({ kind, label, className }: { kind: ModuleVisualKind; label: string; className?: string }) {
  const Visual = VISUALS[kind];
  return (
    <div className={clsx(styles.screen, className)} role="img" aria-label={label}>
      <Visual />
    </div>
  );
}
