import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useInView, useReducedMotion } from 'framer-motion';
import clsx from 'clsx';
import { STEPS } from '../content/home';
import { MK_EASE } from './Reveal';
import styles from './StepsFlow.module.css';

const AUTO_ADVANCE_MS = 4200;

/**
 * Understand → Reason → Connect → Decide → Execute. A tab list: arrow keys or a
 * click choose a step; on its own it walks through them while in view, until the
 * visitor takes over (and never for people who ask for less motion).
 */
export function StepsFlow() {
  const [active, setActive] = useState(0);
  const [userChose, setUserChose] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const inView = useInView(ref, { amount: 0.4 });
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!inView || userChose || reduce) return;
    const id = window.setTimeout(() => setActive((a) => (a + 1) % STEPS.length), AUTO_ADVANCE_MS);
    return () => window.clearTimeout(id);
  }, [active, inView, userChose, reduce]);

  const choose = (i: number, focus = false) => {
    setUserChose(true);
    setActive(i);
    if (focus) tabs.current[i]?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const keys: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (e.key in keys) {
      e.preventDefault();
      choose((active + keys[e.key] + STEPS.length) % STEPS.length, true);
    } else if (e.key === 'Home') {
      e.preventDefault();
      choose(0, true);
    } else if (e.key === 'End') {
      e.preventDefault();
      choose(STEPS.length - 1, true);
    }
  };

  const step = STEPS[active];
  const progress = STEPS.length > 1 ? active / (STEPS.length - 1) : 1;

  return (
    <div ref={ref} className={styles.flow}>
      <div className={styles.rail}>
        <div className={styles.track} aria-hidden>
          <motion.span className={styles.fill} animate={{ scaleX: progress }} transition={{ duration: 0.8, ease: MK_EASE }} />
          {!reduce && <span className={styles.pulse} />}
        </div>
        <div role="tablist" aria-label="How Haive works" className={styles.tabs} onKeyDown={onKeyDown}>
          {STEPS.map((s, i) => {
            const Icon = s.icon;
            const selected = i === active;
            return (
              <button
                key={s.key}
                ref={(el) => {
                  tabs.current[i] = el;
                }}
                role="tab"
                type="button"
                id={`mk-step-tab-${s.key}`}
                aria-selected={selected}
                aria-controls="mk-step-panel"
                tabIndex={selected ? 0 : -1}
                className={clsx(styles.tab, selected && styles.tabActive, i < active && styles.tabDone)}
                onClick={() => choose(i)}
              >
                <span className={styles.node}>
                  <Icon aria-hidden />
                  {selected && !reduce && !userChose && (
                    <svg className={styles.timer} viewBox="0 0 60 60" aria-hidden key={`t-${active}`}>
                      <circle cx="30" cy="30" r="28" style={{ animationDuration: `${AUTO_ADVANCE_MS}ms` }} />
                    </svg>
                  )}
                </span>
                <span className={styles.num}>0{i + 1}</span>
                <span className={styles.label}>{s.title}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div id="mk-step-panel" role="tabpanel" aria-labelledby={`mk-step-tab-${step.key}`} className={styles.panel}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={step.key}
            className={styles.panelInner}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.4, ease: MK_EASE }}
          >
            <span className={styles.panelStep}>
              Step 0{active + 1} · {step.title}
            </span>
            <h3 className={styles.panelTitle}>{step.text}</h3>
            <p className={styles.panelText}>{step.detail}</p>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
