import type { ReactNode } from 'react';
import clsx from 'clsx';
import styles from './Branding.module.css';

/** A labelled row of form controls that wraps on small screens. */
export function FieldGrid({ children, columns = 2 }: { children: ReactNode; columns?: 2 | 3 }) {
  return <div className={clsx(styles.fieldGrid, columns === 3 && styles.fieldGrid3)}>{children}</div>;
}

export function TextArea({
  label,
  hint,
  value,
  onChange,
  maxLength,
  rows = 4,
  placeholder,
  disabled,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  maxLength: number;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <label className={styles.textField}>
      <span className={styles.textFieldLabel}>{label}</span>
      <textarea
        className={styles.textarea}
        value={value}
        rows={rows}
        maxLength={maxLength}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      <span className={styles.textFieldMeta}>
        <span>{hint}</span>
        <span>
          {value.length}/{maxLength}
        </span>
      </span>
    </label>
  );
}

export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  hint,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <label className={styles.textField}>
      <span className={styles.textFieldLabel}>{label}</span>
      <select className={styles.select} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {hint && <span className={styles.textFieldMeta}>{hint}</span>}
    </label>
  );
}

/** Shown where the plan doesn't include something: says what and where to change it. */
export function PlanNote({ children }: { children: ReactNode }) {
  return <p className={styles.planNote}>{children}</p>;
}

export function formatWhen(value?: string): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
