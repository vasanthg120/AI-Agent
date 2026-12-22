import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { FiChevronDown, FiSliders, FiX } from 'react-icons/fi';
import clsx from 'clsx';
import { DateRangeControl, Input, MultiSelectDropdown, type MultiSelectOption } from '@/components/ui';
import { PAYMENT_METHODS, PAYMENT_STATUSES, type FinanceFilters } from '@/services/financeDocumentsService';
import styles from '../finance.module.css';

const STATUS_OPTIONS: MultiSelectOption[] = PAYMENT_STATUSES.map((v) => ({ value: v, label: v.replace('_', ' ') }));
const METHOD_OPTIONS: MultiSelectOption[] = PAYMENT_METHODS.map((v) => ({ value: v, label: v.replace('_', ' ') }));

const CURRENCY_OPTIONS: MultiSelectOption[] = ['INR', 'AUD', 'NZD', 'USD', 'GBP', 'EUR', 'AED', 'SGD'].map((v) => ({ value: v, label: v }));

function parseCsvInput(value: string): string[] | undefined {
  if (!value.trim()) return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function countAdvancedActive(filters: FinanceFilters): number {
  return [filters.amountMin, filters.amountMax, filters.paymentMethod, filters.department, filters.costCenter, filters.expenseCategory, filters.currency].filter(
    (v) => v !== undefined,
  ).length;
}

// Every filter is the same shape: a small label over a control of one height, so a row of them lines up
// (a dropdown used to have no label and sat higher than the text boxes beside it).
function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className={styles.filterField}>
      {htmlFor ? (
        <label className={styles.filterLabel} htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className={styles.filterLabel}>{label}</span>
      )}
      {children}
    </div>
  );
}

function TextField({ label, placeholder, value, onChange, type = 'text' }: { label: string; placeholder?: string; value: string | number; onChange: (value: string) => void; type?: 'text' | 'number' }) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id}>
      <Input
        id={id}
        type={type}
        min={type === 'number' ? 0 : undefined}
        inputMode={type === 'number' ? 'decimal' : undefined}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export interface FinanceFilterBarProps {
  filters: FinanceFilters;
  onChange: (filters: FinanceFilters) => void;
}

// Enterprise filter toolbar mirroring deal-performance/components/DealFilterBar.tsx's
// grouped-row + collapsible-Advanced layout. Primary (Date, Vendor, Status)
// stays always visible; everything else collapses behind "More filters" by
// default — purely visual, no capability removed, an already-selected
// Advanced value stays applied while collapsed.
export function FinanceFilterBar({ filters, onChange }: FinanceFilterBarProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const set = <K extends keyof FinanceFilters>(key: K, value: FinanceFilters[K]) => onChange({ ...filters, [key]: value });
  const advancedCount = countAdvancedActive(filters);
  const anyActive = Object.values(filters).some((v) => v !== undefined && !(Array.isArray(v) && v.length === 0));

  return (
    <div className={styles.filterBar}>
      <div className={styles.filterTop}>
        <div className={styles.filterDates}>
          <span className={styles.filterLabel}>Invoice date</span>
          <DateRangeControl value={{ dateFrom: filters.dateFrom, dateTo: filters.dateTo }} onChange={(r) => onChange({ ...filters, ...r })} />
        </div>
        <div className={styles.filterTopActions}>
          {anyActive && (
            <button type="button" className={styles.filterGhostButton} onClick={() => onChange({})}>
              <FiX aria-hidden /> Clear all
            </button>
          )}
          <button
            type="button"
            className={clsx(styles.filterToggle, showAdvanced && styles.filterToggleOpen)}
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <FiSliders aria-hidden />
            {showAdvanced ? 'Fewer filters' : 'More filters'}
            {advancedCount > 0 && <span className={styles.filterCount}>{advancedCount}</span>}
            <FiChevronDown aria-hidden className={styles.filterToggleChevron} />
          </button>
        </div>
      </div>

      <div className={styles.filterGrid}>
        <TextField label="Vendor" placeholder="e.g. Microsoft" value={(filters.vendorName ?? []).join(', ')} onChange={(v) => set('vendorName', parseCsvInput(v))} />
        <Field label="Status">
          <MultiSelectDropdown
            className={styles.filterDropdown}
            label="Any status"
            options={STATUS_OPTIONS}
            selected={filters.paymentStatus ?? []}
            onChange={(v) => set('paymentStatus', v.length ? v : undefined)}
          />
        </Field>
      </div>

      <AnimatePresence initial={false}>
        {showAdvanced && (
          <motion.div
            key="advanced"
            className={styles.filterAdvanced}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className={styles.filterGrid}>
              <TextField
                label="Min amount"
                type="number"
                placeholder="0"
                value={filters.amountMin ?? ''}
                onChange={(v) => set('amountMin', v ? Number(v) : undefined)}
              />
              <TextField
                label="Max amount"
                type="number"
                placeholder="Any"
                value={filters.amountMax ?? ''}
                onChange={(v) => set('amountMax', v ? Number(v) : undefined)}
              />
              <Field label="Payment method">
                <MultiSelectDropdown
                  className={styles.filterDropdown}
                  label="Any method"
                  options={METHOD_OPTIONS}
                  selected={filters.paymentMethod ?? []}
                  onChange={(v) => set('paymentMethod', v.length ? v : undefined)}
                />
              </Field>
              <Field label="Currency">
                <MultiSelectDropdown
                  className={styles.filterDropdown}
                  label="Any currency"
                  options={CURRENCY_OPTIONS}
                  selected={filters.currency ?? []}
                  onChange={(v) => set('currency', v.length ? v : undefined)}
                />
              </Field>
              <TextField label="Department" placeholder="e.g. IT, Sales" value={(filters.department ?? []).join(', ')} onChange={(v) => set('department', parseCsvInput(v))} />
              <TextField label="Cost center" placeholder="e.g. CC-101" value={(filters.costCenter ?? []).join(', ')} onChange={(v) => set('costCenter', parseCsvInput(v))} />
              <TextField
                label="Category"
                placeholder="e.g. Software, Travel"
                value={(filters.expenseCategory ?? []).join(', ')}
                onChange={(v) => set('expenseCategory', parseCsvInput(v))}
              />
            </div>
            <p className={styles.filterHelp}>
              Vendor, department, cost center and category take several values separated by commas. Dates match each document's invoice date.
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
