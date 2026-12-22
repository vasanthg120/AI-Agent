import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import { FiArrowRight, FiCheck, FiMinus } from 'react-icons/fi';
import { ABOUT, CAPABILITIES, COMPARISON, HERO, INTRO, USE_CASES, type ComparisonValue } from '../content/home';
import { APP_LINKS, BRAND, INTEGRATIONS, MARKETING_ROUTES, PRODUCT_MODULES, productAnchor } from '../content/site';
import { CtaBand } from '../components/CtaBand';
import { MK_EASE, Reveal } from '../components/Reveal';
import { SectionHeading } from '../components/SectionHeading';
import { StepsFlow } from '../components/StepsFlow';
import { siteUrl, usePageMeta } from '../components/usePageMeta';
import { HeroVisual } from '../visuals/HeroVisual';
import { ModuleVisual } from '../visuals/ModuleVisual';
import mk from '../marketing.module.css';
import styles from './HomePage.module.css';

const featured = PRODUCT_MODULES.filter((m) => m.group === 'platform');
const more = PRODUCT_MODULES.filter((m) => m.group === 'modules' && m.id !== 'integrations');

function Hero() {
  const words = HERO.title.split(' ');
  return (
    <section className={clsx(styles.hero, mk.sectionDark)} aria-labelledby="mk-hero-title">
      <div className={mk.backdrop} aria-hidden />
      <div className={clsx(mk.container, styles.heroInner)}>
        <motion.span
          className={clsx(mk.eyebrow, styles.heroEyebrow)}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, ease: MK_EASE }}
        >
          {HERO.eyebrow}
        </motion.span>
        <h1 id="mk-hero-title" className={clsx(mk.h1, styles.heroTitle)}>
          {words.map((w, i) => (
            <Fragment key={`${w}-${i}`}>
              <motion.span
                className={clsx(styles.word, i >= words.length - 2 && mk.gradientText)}
                initial={{ opacity: 0, y: '0.4em' }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.7, delay: 0.08 + i * 0.045, ease: MK_EASE }}
              >
                {w}
              </motion.span>
              {i < words.length - 1 && ' '}
            </Fragment>
          ))}
        </h1>
        <motion.p
          className={clsx(mk.lead, styles.heroLead)}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.45, ease: MK_EASE }}
        >
          {HERO.lead}
        </motion.p>
        <motion.div
          className={clsx(mk.ctaRow, styles.heroCtas)}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.55, ease: MK_EASE }}
        >
          <Link to={MARKETING_ROUTES.product} className={clsx(mk.btn, mk.btnPrimary)}>
            {HERO.primaryCta} <FiArrowRight aria-hidden />
          </Link>
          <Link to={APP_LINKS.bookDemo} className={clsx(mk.btn, mk.btnGhostDark)}>
            {HERO.secondaryCta}
          </Link>
        </motion.div>
        <motion.ul
          className={styles.proof}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, delay: 0.7 }}
        >
          {HERO.proof.map((p) => (
            <li key={p}>
              <FiCheck aria-hidden /> {p}
            </li>
          ))}
        </motion.ul>
      </div>
      <motion.div
        className={clsx(mk.container, styles.heroVisual)}
        initial={{ opacity: 0, y: 40, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 1, delay: 0.35, ease: MK_EASE }}
      >
        <HeroVisual />
      </motion.div>
    </section>
  );
}

function Intro() {
  return (
    <section id="meet-haive" className={clsx(mk.section, mk.sectionLight)} aria-labelledby="mk-intro">
      <div className={clsx(mk.container, styles.introGrid)}>
        <SectionHeading id="mk-intro" eyebrow={INTRO.eyebrow} title={INTRO.title} lead={INTRO.lead} className={styles.introHeading} />
        <ol className={styles.introPoints}>
          {INTRO.points.map((p, i) => (
            <Reveal as="li" key={p.title} delay={i * 0.08}>
              <div className={styles.introPoint}>
                <span className={styles.introNum}>0{i + 1}</span>
                <div>
                  <h3 className={mk.h3}>{p.title}</h3>
                  <p>{p.text}</p>
                </div>
              </div>
            </Reveal>
          ))}
        </ol>
      </div>
    </section>
  );
}

function HowItWorks() {
  return (
    <section id="how-it-works" className={clsx(mk.section, mk.sectionDark, styles.how)} aria-labelledby="mk-how">
      <div className={clsx(mk.container)}>
        <SectionHeading
          id="mk-how"
          center
          eyebrow="How Haive works"
          title={
            <>
              Understand. Reason. Connect. <span className={mk.gradientText}>Decide. Execute.</span>
            </>
          }
          lead="Five steps, running continuously in the background, so the work that matters reaches the right person with the next step already prepared."
        />
        <Reveal>
          <StepsFlow />
        </Reveal>
      </div>
    </section>
  );
}

function ProductOverview() {
  return (
    <section id="product" className={clsx(mk.section, mk.sectionWhite)} aria-labelledby="mk-overview">
      <div className={mk.container}>
        <SectionHeading
          id="mk-overview"
          eyebrow="The platform"
          title="Everything your AI workforce needs, in one place."
          lead="Four platform pillars that think and act, and focused modules for the work your team does every day."
        />
        <div className={styles.featuredGrid}>
          {featured.map((m, i) => (
            <Reveal key={m.id} delay={(i % 2) * 0.08}>
              <article className={clsx(mk.card, styles.featured, styles.featuredInner)}>
                <div className={styles.featuredCopy}>
                  <span className={mk.iconTile}>
                    <m.icon aria-hidden />
                  </span>
                  <h3 className={mk.h3}>{m.name}</h3>
                  <p className={styles.summary}>{m.summary}</p>
                  <p className={styles.problem}>
                    <span>Solves</span> {m.problem}
                  </p>
                  <ul className={styles.caps}>
                    {m.capabilities.slice(0, 3).map((c) => (
                      <li key={c}>
                        <FiCheck aria-hidden /> {c}
                      </li>
                    ))}
                  </ul>
                  <Link to={productAnchor(m.id)} className={mk.textLink} aria-label={`Learn more about ${m.name}`}>
                    Learn more <FiArrowRight aria-hidden />
                  </Link>
                </div>
                <ModuleVisual kind={m.visual} label={`${m.name} preview`} className={styles.featuredVisual} />
              </article>
            </Reveal>
          ))}
        </div>

        <div className={styles.moduleGrid}>
          {more.map((m, i) => (
            <Reveal key={m.id} delay={(i % 3) * 0.06}>
              <Link to={productAnchor(m.id)} className={clsx(mk.card, styles.moduleCard)}>
                <span className={mk.iconTile}>
                  <m.icon aria-hidden />
                </span>
                <h3 className={styles.moduleName}>{m.name}</h3>
                <p className={styles.moduleSummary}>{m.summary}</p>
                <span className={clsx(mk.textLink, styles.moduleMore)}>
                  Learn more <FiArrowRight aria-hidden />
                </span>
              </Link>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function Capabilities() {
  return (
    <section className={clsx(mk.section, mk.sectionLight)} aria-labelledby="mk-capabilities">
      <div className={mk.container}>
        <SectionHeading
          id="mk-capabilities"
          eyebrow="AI agent capabilities"
          title="Intelligence that turns into outcomes."
          lead="What Haive can do, described by what it changes for your team rather than how it is built."
        />
        <ul className={styles.capGrid}>
          {CAPABILITIES.map((c, i) => (
            <Reveal as="li" key={c.title} delay={(i % 4) * 0.06} className={styles.capItem}>
              <span className={mk.iconTile}>
                <c.icon aria-hidden />
              </span>
              <h3 className={styles.capTitle}>{c.title}</h3>
              <p className={styles.capText}>{c.text}</p>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  );
}

function UseCases() {
  return (
    <section id="solutions" className={clsx(mk.section, mk.sectionPrimary, styles.useCases)} aria-labelledby="mk-solutions">
      <div className={mk.container}>
        <SectionHeading
          id="mk-solutions"
          eyebrow="Solutions"
          title="Built around the work your team already does."
          lead="From the first enquiry to the end-of-day report, Haive takes on the checking, chasing and preparing that slows every team down."
        />
        <ul className={styles.useGrid}>
          {USE_CASES.map((u, i) => (
            <Reveal as="li" key={u.title} delay={(i % 3) * 0.07}>
              <div className={clsx(mk.cardDark, styles.useCard)}>
                <span className={mk.iconTile}>
                  <u.icon aria-hidden />
                </span>
                <h3 className={styles.useTitle}>{u.title}</h3>
                <p className={styles.useText}>{u.text}</p>
                <p className={styles.prompt}>
                  <span aria-hidden>“</span>
                  {u.prompt}
                  <span aria-hidden>”</span>
                </p>
              </div>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Integrations() {
  const categories = Array.from(new Set(INTEGRATIONS.map((i) => i.category)));
  return (
    <section id="integrations" className={clsx(mk.section, mk.sectionWhite)} aria-labelledby="mk-integrations">
      <div className={clsx(mk.container, styles.intGrid)}>
        <div>
          <SectionHeading
            id="mk-integrations"
            eyebrow="Integrations & connectivity"
            title="Connected to the tools you already run."
            lead="Haive brings customer records, conversations, documents and finances into one picture, and keeps it in sync, so its agents see what your team sees."
          />
          <Reveal className={styles.intCats}>
            {categories.map((c) => (
              <div key={c} className={styles.intCat}>
                <span className={styles.intCatName}>{c}</span>
                <span className={styles.intCatList}>
                  {INTEGRATIONS.filter((i) => i.category === c)
                    .map((i) => i.name)
                    .join(' · ')}
                </span>
              </div>
            ))}
          </Reveal>
        </div>
        <Reveal className={styles.logoWall} delay={0.1}>
          <ul className={styles.logos} aria-label="Supported integrations">
            {INTEGRATIONS.map((i, n) => (
              <li key={i.name} className={styles.logoTile} style={{ animationDelay: `${(n % 6) * 0.5}s` }}>
                {i.logo ? (
                  <img src={i.logo} alt="" loading="lazy" decoding="async" width={32} height={32} />
                ) : (
                  <span className={styles.logoMono} aria-hidden>
                    {i.name.charAt(0)}
                  </span>
                )}
                <span className={styles.logoName}>{i.name}</span>
              </li>
            ))}
          </ul>
          <p className={styles.logoNote}>Plus webhooks for the rest of your stack.</p>
        </Reveal>
      </div>
    </section>
  );
}

function Cell({ value, haive }: { value: ComparisonValue; haive?: boolean }) {
  if (value === false)
    return (
      <span className={styles.cmpNo}>
        <FiMinus aria-hidden />
        <span>No</span>
      </span>
    );
  if (haive)
    return (
      <span className={styles.cmpYes}>
        <span className={styles.cmpTick} aria-hidden>
          <FiCheck />
        </span>
        <span>{value === true ? 'Yes' : value}</span>
      </span>
    );
  return <span className={styles.cmpText}>{value === true ? 'Yes' : value}</span>;
}

function WhyHaive() {
  const [chatbot, assistant, haive] = COMPARISON.columns;
  return (
    <section className={clsx(mk.section, mk.sectionDark, styles.why)} aria-labelledby="mk-why">
      <div className={styles.whyGlow} aria-hidden />
      <div className={mk.container}>
        <SectionHeading
          id="mk-why"
          center
          eyebrow="Why Haive"
          title={
            <>
              Beyond answers. <span className={styles.whyAccent}>Built to operate.</span>
            </>
          }
          lead="How a general AI chatbot, a typical AI assistant and Haive differ out of the box."
        />
        <Reveal className={styles.cmpWrap}>
          <table className={styles.cmp}>
            <caption className="visually-hidden">Comparison of AI chatbots, AI assistants and the Haive AI Agent</caption>
            <thead>
              <tr>
                <th scope="col" className={styles.cmpCorner}>
                  <span className={styles.cmpCornerLabel}>Capability</span>
                </th>
                {[chatbot, assistant].map((c) => {
                  const Icon = c.icon!;
                  return (
                    <th key={c.name} scope="col" className={styles.cmpHead}>
                      <span className={styles.cmpHeadIcon} aria-hidden>
                        <Icon />
                      </span>
                      <span className={styles.cmpHeadName}>{c.name}</span>
                      <span className={styles.cmpHeadTag}>{c.tagline}</span>
                    </th>
                  );
                })}
                <th scope="col" className={clsx(styles.cmpHead, styles.cmpHaive, styles.cmpHaiveTop)}>
                  <span className={styles.cmpBadge}>{haive.badge}</span>
                  <span className={clsx(styles.cmpHeadIcon, styles.cmpHeadIconHaive)} aria-hidden>
                    <img src={BRAND.logo} alt="" width={22} height={22} />
                  </span>
                  <span className={styles.cmpHeadName}>{haive.name}</span>
                  <span className={styles.cmpHeadTag}>{haive.tagline}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {COMPARISON.rows.map((r, n) => {
                const Icon = r.icon;
                return (
                  <motion.tr
                    key={r.label}
                    className={styles.cmpRow}
                    initial={{ opacity: 0, y: 12 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true, margin: '-40px' }}
                    transition={{ duration: 0.45, ease: MK_EASE, delay: n * 0.05 }}
                  >
                    <th scope="row" className={styles.cmpLabel}>
                      <span className={styles.cmpLabelIcon} aria-hidden>
                        <Icon />
                      </span>
                      {r.label}
                    </th>
                    {r.values.map((v, i) => (
                      <td
                        key={i}
                        data-col={COMPARISON.columns[i].name}
                        className={clsx(styles.cmpCell, i === 2 && styles.cmpHaive)}
                      >
                        <Cell value={v} haive={i === 2} />
                      </td>
                    ))}
                  </motion.tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td className={styles.cmpFootSpacer} colSpan={3} aria-hidden />
                <td className={clsx(styles.cmpHaive, styles.cmpHaiveBottom)}>
                  <Link to={APP_LINKS.bookDemo} className={clsx(mk.btn, mk.btnPrimary, mk.btnSm, styles.cmpCta)}>
                    {COMPARISON.cta} <FiArrowRight aria-hidden />
                  </Link>
                </td>
              </tr>
            </tfoot>
          </table>
        </Reveal>
      </div>
    </section>
  );
}

function About() {
  return (
    <section id="about" className={clsx(mk.section, mk.sectionWhite, styles.about)} aria-labelledby="mk-about">
      <div className={clsx(mk.container, styles.aboutInner)}>
        <Reveal>
          <span className={mk.eyebrow}>About Haive</span>
          <h2 id="mk-about" className={mk.h2}>
            {ABOUT.title}
          </h2>
        </Reveal>
        <Reveal delay={0.1}>
          <p className={mk.lead}>{ABOUT.text}</p>
          <Link to={MARKETING_ROUTES.contact} className={clsx(mk.textLink, styles.aboutLink)}>
            Talk to our team <FiArrowRight aria-hidden />
          </Link>
        </Reveal>
      </div>
    </section>
  );
}

export function HomePage() {
  usePageMeta({
    title: 'Haive AI | The AI workforce that operates your business',
    exactTitle: true,
    description:
      'Haive AI is an intelligent agent workforce that understands your business, connects your CRM, inbox and phones, recommends the next move and executes approved work.',
    path: '/',
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: BRAND.name,
        url: siteUrl(),
        logo: `${siteUrl()}${BRAND.logo}`,
      },
      {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: BRAND.name,
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'Web',
        description: BRAND.description,
        url: siteUrl(),
      },
    ],
  });

  return (
    <>
      <Hero />
      <Intro />
      <HowItWorks />
      <ProductOverview />
      <Capabilities />
      <UseCases />
      <Integrations />
      <WhyHaive />
      <About />
      <CtaBand />
    </>
  );
}
