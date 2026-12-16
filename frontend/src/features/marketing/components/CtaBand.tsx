import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { FiArrowRight } from 'react-icons/fi';
import { APP_LINKS, MARKETING_ROUTES } from '../content/site';
import { FINAL_CTA } from '../content/home';
import { Reveal } from './Reveal';
import mk from '../marketing.module.css';
import styles from './CtaBand.module.css';

/** The closing call to action, shared by every page. */
export function CtaBand() {
  return (
    <section className={clsx(mk.section, mk.sectionDark, styles.band)} aria-labelledby="mk-final-cta">
      <div className={mk.backdrop} aria-hidden />
      <div className={clsx(mk.container, styles.inner)}>
        <Reveal className={styles.card}>
          <span className={styles.ring} aria-hidden />
          <h2 id="mk-final-cta" className={clsx(mk.h2, styles.title)}>
            {FINAL_CTA.title}
          </h2>
          <p className={clsx(mk.lead, styles.lead)}>{FINAL_CTA.lead}</p>
          <div className={clsx(mk.ctaRow, styles.ctas)}>
            <Link to={APP_LINKS.getStarted} className={clsx(mk.btn, mk.btnPrimary)}>
              {FINAL_CTA.primary} <FiArrowRight aria-hidden />
            </Link>
            <Link to={`${MARKETING_ROUTES.contact}`} className={clsx(mk.btn, mk.btnGhostDark)}>
              {FINAL_CTA.secondary}
            </Link>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
