import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { FiArrowRight, FiCheck, FiMic, FiPlus } from 'react-icons/fi';
import { AGENTS, APPROVAL_LEVELS, ARCHITECTURE, FAQS, HITL, PRODUCT_HERO, SECURITY, VOICE } from '../content/product';
import { APP_LINKS, PRODUCT_MODULES, type ProductModule } from '../content/site';
import { CtaBand } from '../components/CtaBand';
import { Reveal } from '../components/Reveal';
import { SectionHeading } from '../components/SectionHeading';
import { usePageMeta } from '../components/usePageMeta';
import { ModuleVisual } from '../visuals/ModuleVisual';
import mk from '../marketing.module.css';
import styles from './ProductPage.module.css';

const SECTION_NAV = [
  { id: 'architecture', label: 'Overview' },
  ...PRODUCT_MODULES.map((m) => ({ id: m.id, label: m.name.replace('Haive ', '') })),
  { id: 'voice', label: 'Voice' },
  { id: 'governance', label: 'Human control' },
  { id: 'security', label: 'Security' },
  { id: 'faq', label: 'FAQ' },
];

/** Which section is on screen, for the in-page navigation. */
function useActiveSection(ids: string[]) {
  const [active, setActive] = useState(ids[0]);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive(visible[0].target.id);
      },
      { rootMargin: '-140px 0px -55% 0px' },
    );
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, [ids]);
  return active;
}

function SectionNav() {
  const active = useActiveSection(SECTION_NAV.map((s) => s.id));
  useEffect(() => {
    // Keep the highlighted chip visible in the scrolling strip.
    document.getElementById(`mk-nav-${active}`)?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [active]);
  return (
    <nav className={styles.sectionNav} aria-label="Product sections">
      <div className={clsx(mk.container, styles.sectionNavInner)}>
        <ul>
          {SECTION_NAV.map((s) => (
            <li key={s.id}>
              <a id={`mk-nav-${s.id}`} href={`#${s.id}`} className={clsx(styles.chip, active === s.id && styles.chipActive)} aria-current={active === s.id ? 'true' : undefined}>
                {s.label}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  );
}

function ModuleSection({ m, index }: { m: ProductModule; index: number }) {
  const flip = index % 2 === 1;
  return (
    <section id={m.id} className={clsx(styles.module, flip && styles.moduleFlip)} aria-labelledby={`mk-mod-${m.id}`}>
      <Reveal className={styles.moduleCopy}>
        <span className={mk.iconTile}>
          <m.icon aria-hidden />
        </span>
        <h3 id={`mk-mod-${m.id}`} className={clsx(mk.h2, styles.moduleTitle)}>
          {m.name}
        </h3>
        <p className={mk.lead}>{m.summary}</p>
        <p className={styles.problem}>
          <span>The problem</span>
          {m.problem}
        </p>
        <ul className={styles.caps}>
          {m.capabilities.map((c) => (
            <li key={c}>
              <FiCheck aria-hidden /> {c}
            </li>
          ))}
        </ul>
        {m.id === 'agent-workforce' && (
          <ul className={styles.agents} aria-label="Haive's specialist agents">
            {AGENTS.map((a) => (
              <li key={a.name}>
                <strong>{a.name}</strong>
                <span>{a.finds}</span>
              </li>
            ))}
          </ul>
        )}
      </Reveal>
      <Reveal delay={0.1} className={styles.moduleVisualWrap}>
        <ModuleVisual kind={m.visual} label={`${m.name} preview`} className={styles.moduleVisual} />
      </Reveal>
    </section>
  );
}

export function ProductPage() {
  usePageMeta({
    title: 'Product Overview',
    description:
      'Explore Haive AI: the AI agent, Command Center, Action Center, Agent Workforce, Call Copilot, AI Email Inbox, sales and finance intelligence, integrations, security and human-in-the-loop controls.',
    path: '/product',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: FAQS.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  });

  const platform = PRODUCT_MODULES.filter((m) => m.group === 'platform');
  const modules = PRODUCT_MODULES.filter((m) => m.group === 'modules');

  return (
    <div className={styles.page}>
      <section className={mk.pageHero} aria-labelledby="mk-product-title">
        <div className={mk.backdrop} aria-hidden />
        <div className={clsx(mk.container, mk.pageHeroInner)}>
          <span className={mk.eyebrow}>{PRODUCT_HERO.eyebrow}</span>
          <h1 id="mk-product-title" className={mk.h1}>
            {PRODUCT_HERO.title.split('. ')[0]}. <span className={mk.gradientText}>{PRODUCT_HERO.title.split('. ')[1]}</span>
          </h1>
          <p className={mk.lead}>{PRODUCT_HERO.lead}</p>
          <div className={mk.ctaRow}>
            <Link to={APP_LINKS.getStarted} className={clsx(mk.btn, mk.btnPrimary)}>
              Get Started <FiArrowRight aria-hidden />
            </Link>
            <Link to={APP_LINKS.bookDemo} className={clsx(mk.btn, mk.btnGhostDark)}>
              Book a Demo
            </Link>
          </div>
        </div>
      </section>

      <SectionNav />

      <section id="architecture" className={clsx(mk.section, mk.sectionLight)} aria-labelledby="mk-arch">
        <div className={clsx(mk.container, styles.archGrid)}>
          <SectionHeading
            id="mk-arch"
            eyebrow="How it fits together"
            title="Four layers, one workforce."
            lead="Your team works in the experience layer. Underneath, the agents think, governance decides what may happen, and connections keep everything in sync with the systems you already use."
            className={styles.archHeading}
          />
          <ol className={styles.layers}>
            {ARCHITECTURE.map((l, i) => (
              <Reveal as="li" key={l.layer} delay={i * 0.08}>
                <div className={clsx(styles.layer, i === 1 && styles.layerCore)}>
                  <span className={styles.layerTag}>{l.layer}</span>
                  <div>
                    <h3 className={styles.layerTitle}>{l.title}</h3>
                    <p>{l.text}</p>
                  </div>
                </div>
              </Reveal>
            ))}
          </ol>
        </div>
      </section>

      <section className={clsx(mk.section, mk.sectionWhite)} aria-labelledby="mk-platform">
        <div className={mk.container}>
          <SectionHeading
            id="mk-platform"
            eyebrow="The platform"
            title="The agent, the Command Center and the workforce behind them."
          />
          {platform.map((m, i) => (
            <ModuleSection key={m.id} m={m} index={i} />
          ))}
        </div>
      </section>

      <section className={clsx(mk.section, mk.sectionLight)} aria-labelledby="mk-modules">
        <div className={mk.container}>
          <SectionHeading id="mk-modules" eyebrow="Modules" title="Focused tools for the work your team does every day." />
          {modules.map((m, i) => (
            <ModuleSection key={m.id} m={m} index={i} />
          ))}
        </div>
      </section>

      <section id="voice" className={clsx(mk.section, mk.sectionDark, styles.voice)} aria-labelledby="mk-voice">
        <div className={mk.backdrop} aria-hidden />
        <div className={clsx(mk.container, styles.voiceGrid)}>
          <SectionHeading id="mk-voice" eyebrow="Voice interactions" title={VOICE.title} lead={VOICE.lead} className={styles.flushHeading} />
          <div className={styles.voiceRight}>
            <Reveal className={styles.orbWrap}>
              <span className={styles.orb} aria-hidden>
                <span className={styles.orbCore}>
                  <FiMic />
                </span>
                <span className={styles.orbRing} />
                <span className={clsx(styles.orbRing, styles.orbRing2)} />
              </span>
            </Reveal>
            <ul className={styles.voicePoints}>
              {VOICE.points.map((p, i) => (
                <Reveal as="li" key={p.title} delay={i * 0.08}>
                  <strong>{p.title}</strong>
                  <span>{p.text}</span>
                </Reveal>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section id="governance" className={clsx(mk.section, mk.sectionWhite)} aria-labelledby="mk-gov">
        <div className={mk.container}>
          <SectionHeading id="mk-gov" eyebrow="Human-in-the-loop" title={HITL.title} lead={HITL.lead} />
          <ol className={styles.levels}>
            {APPROVAL_LEVELS.map((l, i) => (
              <Reveal as="li" key={l.level} delay={i * 0.07}>
                <div className={clsx(styles.level, l.level === 4 && styles.levelNever)}>
                  <span className={styles.levelNum}>Level {l.level}</span>
                  <h3 className={styles.levelTitle}>{l.title}</h3>
                  <p>{l.text}</p>
                  <p className={styles.levelEx}>{l.examples}</p>
                </div>
              </Reveal>
            ))}
          </ol>
          <ul className={styles.hitl}>
            {HITL.points.map((p) => (
              <li key={p.title}>
                <span className={mk.iconTile}>
                  <p.icon aria-hidden />
                </span>
                <span>
                  <strong>{p.title}</strong> {p.text}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section id="security" className={clsx(mk.section, mk.sectionPrimary)} aria-labelledby="mk-sec">
        <div className={mk.container}>
          <SectionHeading
            id="mk-sec"
            eyebrow="Security & governance"
            title="Enterprise controls from day one."
            lead="Haive’s agents follow the same access rules as your people, and everything they do is recorded."
          />
          <ul className={styles.secGrid}>
            {SECURITY.map((s, i) => (
              <Reveal as="li" key={s.title} delay={(i % 3) * 0.07}>
                <div className={clsx(mk.cardDark, styles.secCard)}>
                  <span className={mk.iconTile}>
                    <s.icon aria-hidden />
                  </span>
                  <h3 className={styles.secTitle}>{s.title}</h3>
                  <p>{s.text}</p>
                </div>
              </Reveal>
            ))}
          </ul>
        </div>
      </section>

      <section id="faq" className={clsx(mk.section, mk.sectionLight)} aria-labelledby="mk-faq">
        <div className={clsx(mk.container, styles.faqGrid)}>
          <SectionHeading
            id="mk-faq"
            eyebrow="FAQ"
            title="Questions, answered."
            lead={
              <>
                Something else on your mind? <Link to="/contact">Talk to our team</Link>.
              </>
            }
            className={styles.flushHeading}
          />
          <div className={styles.faqList}>
            {FAQS.map((f) => (
              <details key={f.q} className={styles.faq}>
                <summary>
                  <span>{f.q}</span>
                  <FiPlus aria-hidden className={styles.faqIcon} />
                </summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <CtaBand />
    </div>
  );
}
