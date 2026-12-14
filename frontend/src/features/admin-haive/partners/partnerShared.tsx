import type { ReactNode } from 'react';
import { Badge, type BadgeVariant } from '@/components/ui';
import { useAdminAuthStore } from '@/stores/adminAuthStore';
import type { PartnerBrandingModel, PartnerStatus, PartnerType } from '@/services/partnerAdminService';

export const PARTNER_TYPE_LABEL: Record<PartnerType, string> = {
  reseller: 'Reseller',
  agency: 'Agency',
  technology_partner: 'Technology Partner',
  enterprise_partner: 'Enterprise Partner',
};

export const PARTNER_STATUS_LABEL: Record<PartnerStatus, string> = {
  pending: 'Pending',
  active: 'Active',
  suspended: 'Suspended',
  terminated: 'Terminated',
};

export const BRANDING_MODEL_LABEL: Record<PartnerBrandingModel, string> = {
  haive: 'Haive Default',
  co_branded: 'Co-Branded',
  white_label: 'Full White-Label',
};

const STATUS_VARIANT: Record<PartnerStatus, BadgeVariant> = { pending: 'warning', active: 'success', suspended: 'danger', terminated: 'neutral' };

export function PartnerStatusBadge({ status }: { status: PartnerStatus }) {
  return (
    <Badge variant={STATUS_VARIANT[status]} dot>
      {PARTNER_STATUS_LABEL[status]}
    </Badge>
  );
}

/** A Support Admin sees every partner screen but can change nothing (the server enforces it; this only hides the buttons). */
export function useIsSuperAdmin(): boolean {
  const role = useAdminAuthStore((s) => s.admin?.role);
  // An account from before roles existed has no role and has always had full access.
  return role !== 'support_admin';
}

export function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** Amounts in different currencies are listed side by side, never added together. */
export function MoneyByCurrency({ values, empty = '—' }: { values: Record<string, number> | undefined; empty?: ReactNode }) {
  const entries = Object.entries(values ?? {}).filter(([, v]) => v !== 0);
  if (!entries.length) return <>{empty}</>;
  return (
    <>
      {entries.map(([currency, amount], i) => (
        <span key={currency}>
          {i > 0 && ' · '}
          {formatMoney(amount, currency)}
        </span>
      ))}
    </>
  );
}

export function formatDate(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export function apiError(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { message?: unknown } } })?.response?.data;
  const message = data?.message;
  if (Array.isArray(message)) return message.join(' ');
  if (typeof message === 'string' && message) return message;
  if (message && typeof message === 'object' && 'message' in message) return String((message as { message: unknown }).message);
  return fallback;
}

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);
