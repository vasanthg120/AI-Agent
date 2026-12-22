import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useInView, useReducedMotion } from 'framer-motion';
import clsx from 'clsx';
import {
  FiActivity,
  FiCheck,
  FiCheckSquare,
  FiCpu,
  FiGrid,
  FiMessageSquare,
  FiPhoneCall,
  FiTrendingUp,
  FiUsers,
  FiInbox,
} from 'react-icons/fi';
import { MK_EASE } from '../components/Reveal';
import styles from './HeroVisual.module.css';

// A representative Command Center, drawn from the product's own vocabulary:
// the sidebar's real places, the real agents and the kinds of findings they
// raise. Sample businesses and people are fictional.

const NAV = [
  { label: 'Home', icon: FiGrid, active: true },
  { label: 'My Actions', icon: FiCheckSquare },
  { label: 'Haive at Work', icon: FiCpu },
  { label: 'Conversations', icon: FiMessageSquare },
  { label: 'Customers', icon: FiUsers },
  { label: 'Call Copilot', icon: FiPhoneCall },
];

const FINDINGS = [
  { tone: 'high', agent: 'Sales Intelligence', text: '3 top-quarter deals unchanged for 14+ days' },
  { tone: 'med', agent: 'Customer Intelligence', text: '2 enquiries waiting more than 2 hours' },
  { tone: 'low', agent: 'Finance Intelligence', text: 'Quote for Northwind awaiting a decision, 9 days' },
];

const ACTIVITY = [
  { agent: 'Sales Intelligence', text: 'Reviewed 48 open deals', icon: FiTrendingUp },
  { agent: 'Call Intelligence', text: 'Scored call with Harbor & Co · 8/10', icon: FiPhoneCall },
  { agent: 'Customer Intelligence', text: 'Flagged an unanswered quote', icon: FiUsers },
  { agent: 'Orchestrator', text: 'Outlook and CRM sync healthy', icon: FiActivity },
  { agent: 'Email Intelligence', text: 'Drafted 4 customer replies', icon: FiInbox },
];

const KPIS = [
  { label: 'Won this month', value: '$184k', delta: '+12%' },
  { label: 'Open pipeline', value: '$1.2M', delta: '48 deals' },
  { label: 'Replies due today', value: '7', delta: '2 urgent' },
];

export function HeroVisual() {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { margin: '-10% 0px' });
  const reduce = useReducedMotion();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!inView || reduce) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 2600);
    return () => window.clearInterval(id);
  }, [inView, reduce]);

  const feed = [0, 1, 2].map((i) => {
    const index = (tick + ACTIVITY.length - i) % ACTIVITY.length;
    return { ...ACTIVITY[index], key: tick - i };
  });
  const approved = tick % 4 >= 2;

  return (
    <div
      ref={ref}
      className={styles.stage}
      role="img"
      aria-label="The Haive Command Center: findings from Haive's agents, today's key figures, live agent activity and an action waiting for approval."
    >
      <div className={styles.window}>
        <div className={styles.chrome}>
          <span />
          <span />
          <span />
          <p className={styles.url}>app · Command Center</p>
        </div>
        <div className={styles.body}>
          <aside className={styles.sidebar}>
            <img src="/haive-logo.png" alt="" width={22} height={22} className={styles.sideLogo} />
            {NAV.map(({ label, icon: Icon, active }) => (
              <span key={label} className={clsx(styles.sideItem, active && styles.sideActive)}>
                <Icon />
                <span>{label}</span>
              </span>
            ))}
          </aside>

          <div className={styles.content}>
            <div className={styles.greeting}>
              <div>
                <p className={styles.kicker}>Good morning, Maya</p>
                <p className={styles.headline}>3 things need you today</p>
              </div>
              <span className={styles.live}>
                <span className={styles.liveDot} /> Agents active
              </span>
            </div>

            <div className={styles.kpis}>
              {KPIS.map((k) => (
                <div key={k.label} className={styles.kpi}>
                  <span className={styles.kpiLabel}>{k.label}</span>
                  <span className={styles.kpiValue}>{k.value}</span>
                  <span className={styles.kpiDelta}>{k.delta}</span>
                </div>
              ))}
            </div>

            <div className={styles.columns}>
              <div className={styles.panel}>
                <p className={styles.panelTitle}>Findings</p>
                <ul className={styles.findings}>
                  {FINDINGS.map((f) => (
                    <li key={f.text} className={styles.finding}>
                      <span className={clsx(styles.sev, styles[f.tone])} />
                      <span className={styles.findingText}>
                        <span>{f.text}</span>
                        <span className={styles.findingAgent}>{f.agent}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className={styles.panel}>
                <p className={styles.panelTitle}>Haive at work</p>
                <ul className={styles.feed}>
                  <AnimatePresence initial={false} mode="popLayout">
                    {feed.map((a) => (
                      <motion.li
                        key={a.key}
                        layout
                        className={styles.feedItem}
                        initial={{ opacity: 0, y: -10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 8 }}
                        transition={{ duration: 0.45, ease: MK_EASE }}
                      >
                        <span className={styles.feedIcon}>
                          <a.icon />
                        </span>
                        <span className={styles.feedText}>
                          <span>{a.text}</span>
                          <span className={styles.findingAgent}>{a.agent}</span>
                        </span>
                      </motion.li>
                    ))}
                  </AnimatePresence>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>

      <motion.div
        className={styles.action}
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.6, duration: 0.7, ease: MK_EASE }}
      >
        <div className={styles.actionHead}>
          <span className={styles.level}>Level 3 · needs approval</span>
        </div>
        <p className={styles.actionTitle}>Create a follow-up task for Priya</p>
        <p className={styles.actionWhy}>Harbor &amp; Co renewal · no reply to the quote for 6 days</p>
        <div className={styles.actionRow}>
          <span className={styles.notNow}>Not now</span>
          <span className={clsx(styles.approve, approved && styles.approved)}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={approved ? 'done' : 'todo'}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.25 }}
                className={styles.approveLabel}
              >
                {approved ? (
                  <>
                    <FiCheck /> Approved
                  </>
                ) : (
                  'Approve'
                )}
              </motion.span>
            </AnimatePresence>
          </span>
        </div>
      </motion.div>
    </div>
  );
}
