import { Fragment } from 'react';
import clsx from 'clsx';
import { LEGAL_DETAILS, PLACEHOLDER_LABELS, type LegalBlock, type LegalDocument } from '../content/legal';
import { usePageMeta } from './usePageMeta';
import mk from '../marketing.module.css';
import styles from './LegalPage.module.css';

/** Text with {{PLACEHOLDERS}} filled from LEGAL_DETAILS; an unfilled one is shown highlighted. */
function Filled({ text }: { text: string }) {
  const parts = text.split(/(\{\{[A-Z_]+\}\})/g);
  return (
    <>
      {parts.map((part, i) => {
        const key = /^\{\{([A-Z_]+)\}\}$/.exec(part)?.[1];
        if (!key) return <Fragment key={i}>{part}</Fragment>;
        const value = LEGAL_DETAILS[key];
        return value ? (
          <Fragment key={i}>{value}</Fragment>
        ) : (
          <mark key={i} className={styles.placeholder}>
            [{PLACEHOLDER_LABELS[key] ?? key}]
          </mark>
        );
      })}
    </>
  );
}

function Block({ block }: { block: LegalBlock }) {
  if (typeof block === 'string')
    return (
      <p>
        <Filled text={block} />
      </p>
    );
  return (
    <ul>
      {block.list.map((item) => (
        <li key={item}>
          <Filled text={item} />
        </li>
      ))}
    </ul>
  );
}

export function LegalPage({ doc, path }: { doc: LegalDocument; path: string }) {
  usePageMeta({ title: doc.title, description: doc.description, path });

  return (
    <>
      <section className={clsx(mk.pageHero, styles.hero)} aria-labelledby="mk-legal-title">
        <div className={mk.backdrop} aria-hidden />
        <div className={clsx(mk.container, mk.pageHeroInner)}>
          <span className={mk.eyebrow}>Legal</span>
          <h1 id="mk-legal-title" className={mk.h1}>
            {doc.title}
          </h1>
          {doc.intro.map((p) => (
            <p key={p} className={mk.lead}>
              <Filled text={p} />
            </p>
          ))}
        </div>
      </section>
      <section className={clsx(mk.sectionWhite, styles.body)}>
        <div className={clsx(mk.container, styles.grid)}>
          <nav className={styles.toc} aria-label={`${doc.title} contents`}>
            <p className={styles.tocTitle}>On this page</p>
            <ol>
              {doc.sections.map((s) => (
                <li key={s.id}>
                  <a href={`#${s.id}`}>{s.heading}</a>
                </li>
              ))}
            </ol>
          </nav>
          <article className={styles.article}>
            {doc.sections.map((s, i) => (
              <section key={s.id} id={s.id} className={styles.section} aria-labelledby={`${s.id}-h`}>
                <h2 id={`${s.id}-h`}>
                  <span className={styles.num}>{String(i + 1).padStart(2, '0')}</span>
                  {s.heading}
                </h2>
                {s.blocks.map((b, j) => (
                  <Block key={j} block={b} />
                ))}
              </section>
            ))}
          </article>
        </div>
      </section>
    </>
  );
}
