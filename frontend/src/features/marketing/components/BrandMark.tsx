import clsx from 'clsx';
import styles from './BrandMark.module.css';

/** Haive's own mark and wordmark, always (the website never takes an organization's branding). */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span className={clsx(styles.mark, className)}>
      <img src="/haive-logo.png" alt="" width={30} height={30} className={styles.logo} />
      <span className={styles.word}>
        HaiVE<span className={styles.ai}>AI</span>
      </span>
    </span>
  );
}
