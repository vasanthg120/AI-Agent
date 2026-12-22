import { useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { MonthlyExpensePoint } from '@/services/financeDashboardService';
import { formatAmountIn } from '@/utils/currency';
import styles from './MonthlyExpenseTrendChart.module.css';

// Near-verbatim clone of business-dashboard/components/RevenueTrendChart.tsx
// / deal-performance's CustomerAcquisitionTrendChart.tsx — single series,
// same CSS-token styling, no new pattern.
// One currency at a time: they share neither a scale nor a sum.
export function MonthlyExpenseTrendChart({ points }: { points: MonthlyExpensePoint[] }) {
  const primary = points[0]?.currency ?? '';
  const currencies = [...new Set([primary, ...points.flatMap((p) => p.byCurrency.map((c) => c.currency))])].filter(Boolean);
  const [chosen, setChosen] = useState<string | null>(null);
  const currency = chosen && currencies.includes(chosen) ? chosen : primary;
  const data = points.map((p) => ({ period: p.period, amount: p.byCurrency.find((c) => c.currency === currency)?.value ?? 0 }));

  return (
    <div className={styles.wrapper}>
      {currencies.length > 1 && (
        <div className={styles.currencies} role="radiogroup" aria-label="Currency">
          {currencies.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={c === currency} className={styles.currency} onClick={() => setChosen(c)}>
              {c === 'UNKNOWN' ? 'No currency' : c}
            </button>
          ))}
        </div>
      )}
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
          <XAxis dataKey="period" stroke="var(--color-text-muted)" fontSize={12} />
          <YAxis stroke="var(--color-text-muted)" fontSize={12} tickFormatter={(v: number) => v.toLocaleString()} />
          <Tooltip
            formatter={(value: number) => formatAmountIn(value, currency)}
            contentStyle={{
              background: 'var(--color-bg-surface)',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-md)',
              color: 'var(--color-text-primary)',
            }}
            labelStyle={{ color: 'var(--color-text-primary)' }}
          />
          <Line
            dataKey="amount"
            name="Expenses"
            stroke="var(--brand-accent-primary)"
            strokeWidth={2}
            dot={{ r: 4, fill: 'var(--brand-accent-primary)' }}
            activeDot={{ r: 6 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
