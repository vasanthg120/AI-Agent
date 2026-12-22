import { NAV_GROUPS } from '@/constants/navigation';
import type { NavGroup } from '@/types';
import { brandText } from './theme';
import type { EffectiveBranding } from './types';

/**
 * The app's navigation in the organization's words: its own labels where it set
 * them, its product name in white label. One place, so the sidebar, the top
 * bar's breadcrumb and quick actions always call a page the same thing.
 * `hidden` items stay in unless asked: a hidden page can still be open.
 */
export function brandedNavGroups(branding: EffectiveBranding | null, { withoutHidden = false } = {}): NavGroup[] {
  const labels = branding?.navigation.labels ?? {};
  const hidden = new Set(withoutHidden ? (branding?.navigation.hidden ?? []) : []);
  return NAV_GROUPS.map((group) => ({
    ...group,
    label: labels[group.id] ?? (group.label && brandText(group.label, branding)),
    items: group.items
      .filter((item) => !hidden.has(item.id))
      .map((item) => ({ ...item, label: labels[item.id] ?? brandText(item.label, branding), hint: item.hint && brandText(item.hint, branding) })),
  }));
}
