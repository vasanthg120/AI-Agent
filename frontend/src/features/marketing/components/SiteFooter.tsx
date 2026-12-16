import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { FaLinkedinIn, FaXTwitter, FaYoutube } from 'react-icons/fa6';
import { BRAND, FOOTER_COLUMNS, MARKETING_ROUTES, SOCIAL_LINKS } from '../content/site';
import { LEGAL_DETAILS } from '../content/legal';
import { BrandMark } from './BrandMark';
import mk from '../marketing.module.css';
import styles from './SiteFooter.module.css';

const SOCIAL_ICON = { LinkedIn: FaLinkedinIn, X: FaXTwitter, YouTube: FaYoutube } as const;

function Socials() {
  if (SOCIAL_LINKS.length === 0) return null;
  return (
    <ul className={styles.socials}>
      {SOCIAL_LINKS.map(({ label, href }) => {
        const Icon = SOCIAL_ICON[label];
        return (
          <li key={label}>
            <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`Haive on ${label}`} className={styles.social}>
              <Icon aria-hidden />
            </a>
          </li>
        );
      })}
    </ul>
  );
}

export function SiteFooter() {
  const year = new Date().getFullYear();
  const owner = LEGAL_DETAILS.COMPANY_LEGAL_NAME ?? BRAND.name;

  return (
    <footer className={styles.footer}>
      <div className={clsx(mk.container, styles.top)}>
        <div className={styles.brandCol}>
          <Link to={MARKETING_ROUTES.home} className={styles.brand} aria-label="Haive AI home">
            <BrandMark />
          </Link>
          <p className={styles.blurb}>{BRAND.description}</p>
          <Socials />
        </div>
        {FOOTER_COLUMNS.map((col) => (
          <nav key={col.title} className={styles.col} aria-label={col.title}>
            <p className={styles.colTitle}>{col.title}</p>
            <ul className={styles.links}>
              {col.links.map((l) => (
                <li key={l.label}>
                  <Link to={l.to} className={styles.link}>
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className={clsx(mk.container, styles.bottom)}>
        <p>
          © {year} {owner}. All rights reserved.
        </p>
        <div className={styles.bottomLinks}>
          <Link to={MARKETING_ROUTES.privacy}>Privacy Policy</Link>
          <Link to={MARKETING_ROUTES.terms}>Terms and Conditions</Link>
          <Socials />
        </div>
      </div>
    </footer>
  );
}
