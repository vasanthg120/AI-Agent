import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiArrowRight, FiCheckCircle, FiCompass, FiFileText, FiSquare, FiSun, FiVolume2 } from 'react-icons/fi';
import { assistantVoice } from '@/components/assistant/AssistantVoice';
import { ROUTES } from '@/constants/routes';
import type { Insight, IntelligenceOverview } from '@/services/intelligenceService';
import { useAssistantStore } from '@/stores/assistantStore';
import { extractErrorMessage } from '@/utils/errors';
import { AskHaive } from './AskHaiveBox';
import { DecisionCard } from './DecisionCard';
import { FindingRow } from './FindingRow';
import { MetricTiles, figuresHeadline, scopeLabel, useMonthFigures, type MonthFigures } from './MetricTiles';
import { useMyTasks } from './MyTasks';
import { askHaive } from './askHaive';
import { ago } from './format';
import { PRIORITY_RANK, isConnectionProblem, plural, splitFindings } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

// Home shows the few things that matter most; everything else waits in My Actions.
const TOP_NEEDS = 5;
const TOP_CHANGES = 3;

/**
 * Home: what is happening in the business (the briefing and four figures),
 * what needs you (at most five things: your decisions and urgent issues, each
 * once), what changed, and Ask Haive. Nothing here repeats another part of
 * the page.
 */
export function HomeView({ data, showBusiness }: { data: IntelligenceOverview; showBusiness: boolean }) {
  const navigate = useNavigate();
  const briefing = useAssistantStore((st) => st.briefing);
  const figures = useMonthFigures();
  const tasks = useMyTasks();

  const decisions = useMemo(() => data.actions.filter((a) => a.status === 'proposed' || a.status === 'executing'), [data.actions]);
  const { issues, changes } = useMemo(() => splitFindings(data.insights, decisions), [data.insights, decisions]);
  const insightById = useMemo(() => new Map(data.insights.map((i) => [i.id, i])), [data.insights]);
  const next = briefing?.briefing.nextAction ?? null;

  // Needs you: your decisions, urgent and important issues, and overdue tasks — most pressing first.
  const pressing = issues.filter((i) => isConnectionProblem(i) || i.priority === 'critical' || i.priority === 'high');
  const overdue = tasks.mine.filter((t) => t.isOverdue);
  const entries: { key: string; rank: number; covers: number; render: (tag?: string) => ReactNode }[] = [
    ...decisions.map((a) => {
      const insight = a.insightId ? insightById.get(a.insightId) : undefined;
      return {
        key: a.id,
        rank: insight ? PRIORITY_RANK[insight.priority] - 0.1 : 0.9,
        covers: 1,
        render: (tag?: string) => <DecisionCard key={a.id} action={a} insight={insight} showBusiness={showBusiness} compact tag={tag} />,
      };
    }),
    ...pressing.map((i) => ({
      key: i.id,
      rank: isConnectionProblem(i) ? 0.5 : PRIORITY_RANK[i.priority],
      covers: 1,
      render: (tag?: string) => <FindingRow key={i.id} insight={i} showBusiness={showBusiness} tag={tag} />,
    })),
    ...(overdue.length
      ? [
          {
            key: 'overdue-tasks',
            rank: overdue.some((t) => t.priority === 'urgent' || t.priority === 'high') ? 1 : 1.5,
            covers: overdue.length,
            render: (tag?: string) => <OverdueTasks key="overdue-tasks" count={overdue.length} firstTitle={overdue[0].title} tag={tag} />,
          },
        ]
      : []),
  ].sort((a, b) => a.rank - b.rank);
  const shown = entries.slice(0, TOP_NEEDS);
  // Everything My Actions lists, less what Home already shows.
  const elsewhere = Math.max(0, data.counts.actionsWaiting + issues.length + tasks.mine.length - shown.reduce((n, e) => n + e.covers, 0));

  return (
    <div className={s.home}>
      <Briefing data={data} figures={figures} pressing={pressing.length + decisions.length} />

      <div className={s.homeGrid}>
        <section className={s.card} aria-labelledby="needs-title">
          <div className={s.cardHead}>
            <h2 id="needs-title" className={s.cardTitle}>
              Needs you {entries.length > 0 && <span className={s.count}>{entries.length}</span>}
            </h2>
            <span className={s.metaLine}>Your decisions and anything urgent, most pressing first.</span>
          </div>
          {shown.length ? (
            <div className={s.list}>{shown.map((e, i) => e.render(i === 0 && !next ? 'Start here' : undefined))}</div>
          ) : (
            <div className={s.calm}>
              <FiCheckCircle aria-hidden />
              <div>
                <strong>Nothing urgent needs you right now.</strong>
                <span>Haive keeps watching and brings anything important here.</span>
              </div>
            </div>
          )}
          {elsewhere > 0 && (
            <button type="button" className={s.cardFoot} onClick={() => navigate(ROUTES.actionCenter)}>
              {shown.length ? `${plural(elsewhere, 'more thing')} in My Actions` : `${plural(elsewhere, 'smaller thing')} in My Actions`} <FiArrowRight aria-hidden />
            </button>
          )}
        </section>

        <div className={s.side}>
          <AskHaive questions={briefing?.briefing.suggestedQuestions} />
          <Changes items={changes} showBusiness={showBusiness} />
        </div>
      </div>
    </div>
  );
}

function OverdueTasks({ count, firstTitle, tag }: { count: number; firstTitle: string; tag?: string }) {
  const navigate = useNavigate();
  return (
    <article className={s.row} data-tone="important">
      <div className={s.rowHead}>
        <button type="button" className={s.rowToggle} onClick={() => navigate(`${ROUTES.actionCenter}#tasks`)}>
          <span className={s.mark} aria-hidden />
          <span className={s.rowText}>
            <span className={s.rowTitle}>{count === 1 ? 'One of your tasks is overdue' : `${count} of your tasks are overdue`}</span>
            <span className={s.rowMeta}>
              {tag && <span className={s.tag}>{tag}</span>}
              <span className={s.word}>Overdue</span>
              <span>To-Do</span>
              <span className={s.clip}>{firstTitle}</span>
            </span>
          </span>
        </button>
        <button type="button" className={`${cc.secondaryAction} ${s.rowAction}`} onClick={() => navigate(`${ROUTES.actionCenter}#tasks`)}>
          See tasks
        </button>
      </div>
    </article>
  );
}

/**
 * What is happening in the business: today's AI briefing headline (or one
 * sentence from the recorded figures when none was written today), this
 * month's four figures, and Haive's recommendation — marked as advice, not as
 * something done. The briefing's full text, its points and its suggested
 * actions stay in the Haive window ("Full briefing"), so nothing on Home
 * repeats them.
 */
function Briefing({ data, figures, pressing }: { data: IntelligenceOverview; figures: MonthFigures; pressing: number }) {
  const queryClient = useQueryClient();
  const briefing = useAssistantStore((st) => st.briefing);
  const voiceState = useAssistantStore((st) => st.voiceState);
  const voiceEnabled = useAssistantStore((st) => st.settings?.voiceEnabled !== false);
  const [preparing, setPreparing] = useState(false);
  const next = briefing?.briefing.nextAction ?? null;

  const briefMe = async () => {
    setPreparing(true);
    try {
      await assistantVoice.briefMe(queryClient);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setPreparing(false);
    }
  };

  const headline =
    briefing?.briefing.headline ??
    (figures.data ? figuresHeadline(figures.data) : pressing ? `${plural(pressing, 'thing needs', 'things need')} you today.` : 'Nothing urgent today — Haive is keeping watch.');
  const updated = briefing?.generatedAt ?? (figures.dataUpdatedAt ? new Date(figures.dataUpdatedAt).toISOString() : data.generatedAt);
  const speaking = voiceState === 'speaking';

  return (
    <section className={s.brief} aria-labelledby="brief-title">
      <header className={s.briefTop}>
        <span className={s.briefIcon} aria-hidden>
          <FiSun />
        </span>
        <div className={s.briefHeading}>
          <h2 id="brief-title" className={s.briefLabel}>
            {briefing?.label ?? 'Today’s briefing'}
          </h2>
          <span className={s.metaLine}>
            {figures.data ? `${scopeLabel(figures.data)} · ` : ''}This month so far · updated {ago(updated)}
          </span>
        </div>
        <div className={s.briefActions}>
          {briefing ? (
            <>
              {voiceEnabled && (
                <button type="button" className={cc.secondaryAction} onClick={() => (speaking ? assistantVoice.stopSpeaking() : void assistantVoice.hearBriefing())}>
                  {speaking ? <FiSquare aria-hidden /> : <FiVolume2 aria-hidden />} {speaking ? 'Stop' : 'Hear it'}
                </button>
              )}
              <button type="button" className={cc.ghostAction} onClick={() => void assistantVoice.showBriefing()}>
                <FiFileText aria-hidden /> Full briefing
              </button>
            </>
          ) : (
            <button type="button" className={cc.secondaryAction} onClick={() => void briefMe()} disabled={preparing}>
              <FiSun aria-hidden /> {preparing ? 'Writing your briefing…' : 'Get today’s AI briefing'}
            </button>
          )}
        </div>
      </header>

      <p className={s.headline}>{headline}</p>
      <MetricTiles figures={figures} />

      {next && (
        <div className={s.next} role="group" aria-labelledby="next-title">
          <span className={s.nextLabel}>
            <FiCompass aria-hidden /> Haive recommends · not done yet
          </span>
          <p id="next-title" className={s.nextText}>
            {next.text}
          </p>
          {next.why && <p className={s.nextWhy}>{next.why}</p>}
          <button type="button" className={cc.secondaryAction} onClick={() => askHaive(`How should I go about this: ${next.text}`, null)}>
            Ask Haive how <FiArrowRight aria-hidden />
          </button>
        </div>
      )}
    </section>
  );
}

/** Trends, opportunities and good news: what changed, kept apart from what needs fixing. */
function Changes({ items, showBusiness }: { items: Insight[]; showBusiness: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, TOP_CHANGES);
  return (
    <section className={s.card} aria-labelledby="changes-title">
      <div className={s.cardHead}>
        <h2 id="changes-title" className={s.cardTitle}>
          Changes & opportunities
        </h2>
      </div>
      {shown.length ? (
        <div className={s.list}>
          {shown.map((i) => (
            <FindingRow key={i.id} insight={i} showBusiness={showBusiness} quickAction={false} />
          ))}
        </div>
      ) : (
        <p className={s.metaLine}>No notable changes this week. Haive compares revenue, calls and customers with last month as new records come in.</p>
      )}
      {items.length > TOP_CHANGES && (
        <button type="button" className={cc.linkButton} onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show ${items.length - TOP_CHANGES} more`}
        </button>
      )}
    </section>
  );
}
