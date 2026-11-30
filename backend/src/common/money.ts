// Written as the app writes amounts (frontend utils/currency.ts): A$ for Australian dollars, never a bare "$".
const SYMBOL: Record<string, string> = { INR: '₹', AUD: 'A$', NZD: 'NZ$', USD: '$', GBP: '£', EUR: '€' };
const LOCALE: Record<string, string> = { INR: 'en-IN', AUD: 'en-AU', NZD: 'en-NZ', GBP: 'en-GB' };

/** An amount the way the Dashboard writes it (₹2,26,851 / A$12,400). */
export function money(value: number, currency: string): string {
  const number = Math.round(value).toLocaleString(LOCALE[currency] ?? 'en-US');
  return SYMBOL[currency] ? `${SYMBOL[currency]}${number}` : `${currency} ${number}`;
}
