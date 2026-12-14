import { useMemo, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FiBriefcase, FiCpu, FiFeather } from 'react-icons/fi';
import { Badge, Spinner, Tabs } from '@/components/ui';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { useAssetSrc } from '@/features/branding/BrandingProvider';
import { useAuthStore } from '@/stores/authStore';
import { can, canViewAny } from '@/utils/access';
import { BRANDING_QUERY, brandingError, brandingService, type BrandingAssignment } from '@/services/brandingService';
import { AiConfigPanel } from './AiConfigPanel';
import { IndustryPanel } from './IndustryPanel';
import { LegacyBrandingSettings } from './LegacyBrandingSettings';
import styles from './Branding.module.css';

type TabId = 'company' | 'industry' | 'ai';

// Settings → Company Branding. Branding is managed centrally by HaiVE (directly or
// through a partner), so this page only shows what applies to the organization.
// Industry setup and AI configuration stay editable here, as before. If the server's
// rollback switch (BRANDING_CUSTOMER_EDITING) is on, the previous self-service editor
// is shown instead.
export function BrandingSettings() {
  const assignment = useQuery({ queryKey: [BRANDING_QUERY, 'assignment'], queryFn: () => brandingService.assignment() });
  if (assignment.isLoading) return <Spinner />;
  if (assignment.data?.customerEditing) return <LegacyBrandingSettings />;
  return (
    <ErrorBoundary fallback={() => <p className={styles.errorText}>Company branding couldn’t be shown. Refresh to try again.</p>}>
      <ReadOnlyBranding assignment={assignment.data} error={assignment.error} />
    </ErrorBoundary>
  );
}

const ORIGIN_LABEL: Record<BrandingAssignment['origin'], string> = {
  organization: 'Custom branding set for your organization',
  partner: 'Your partner’s branding',
  haive: 'HaiVE default branding',
};

const MODE_LABEL = { haive: 'HaiVE default', co_branded: 'Co-branded', white_label: 'White-label' } as const;

function ReadOnlyBranding({ assignment, error }: { assignment?: BrandingAssignment; error: unknown }) {
  const user = useAuthStore((s) => s.user);
  const [params, setParams] = useSearchParams();
  const canEdit = can(user, 'branding', 'edit');
  const canManage = can(user, 'branding', 'manage');
  const showAi = canViewAny(user, 'ai_roles');
  const aiEdit = can(user, 'ai_roles', 'edit');

  const tabs = useMemo(() => {
    const all: { id: TabId; label: string; icon: ReactNode; shown: boolean }[] = [
      { id: 'company', label: 'Your company branding', icon: <FiFeather />, shown: true },
      { id: 'industry', label: 'Industry setup', icon: <FiBriefcase />, shown: true },
      { id: 'ai', label: 'AI configuration', icon: <FiCpu />, shown: showAi },
    ];
    return all.filter((t) => t.shown).map(({ id, label, icon }) => ({ id, label, icon }));
  }, [showAi]);
  const requested = params.get('tab') as TabId | null;
  const tab: TabId = tabs.some((t) => t.id === requested) ? requested! : 'company';

  return (
    <div className={styles.page}>
      <div className={styles.tabsRow}>
        <Tabs
          items={tabs}
          activeId={tab}
          onChange={(id) => {
            const next = new URLSearchParams(params);
            next.set('tab', id);
            setParams(next, { replace: true });
          }}
        />
      </div>
      <ErrorBoundary key={tab} fallback={() => <p className={styles.errorText}>This section couldn’t be shown. Refresh to try again.</p>}>
        {tab === 'company' &&
          (assignment ? <CompanyBranding data={assignment} /> : <p className={styles.errorText}>{brandingError(error, 'Company branding couldn’t be loaded. Refresh to try again.')}</p>)}
        {tab === 'industry' && <IndustryPanel canEdit={canEdit} canManage={canManage} />}
        {tab === 'ai' && showAi && <AiConfigPanel canEdit={aiEdit} />}
      </ErrorBoundary>
    </div>
  );
}

function CompanyBranding({ data }: { data: BrandingAssignment }) {
  const b = data.branding;
  const logo = useAssetSrc(b.assets.logoUrl);
  const palette = b.theme.palette;
  const name = (b.mode === 'white_label' ? b.applicationName : (b.companyName ?? b.applicationName)) || b.applicationName;
  const swatches: [string, string][] = [
    ['Primary', palette.primary],
    ['Secondary', palette.secondary],
    ['Accent', palette.accent],
  ];

  return (
    <section className={styles.notice} style={{ display: 'flex', flexDirection: 'column', gap: 16 }} aria-label="Your company branding">
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: '1.125rem' }}>Your company branding</h2>
        <Badge variant={data.origin === 'haive' ? 'neutral' : 'accent'}>{ORIGIN_LABEL[data.origin]}</Badge>
        <Badge variant="info">Read-only</Badge>
      </div>
      <p style={{ margin: 0 }}>Your branding is managed by your platform administrator. To change it, contact them{data.partner ? ` (${data.partner.companyName})` : ''}.</p>

      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '8px 24px', margin: 0 }}>
        <dt>Brand name</dt>
        <dd style={{ margin: 0 }}>{name}</dd>
        <dt>Branding mode</dt>
        <dd style={{ margin: 0 }}>{MODE_LABEL[b.mode]}</dd>
        {b.tagline && (
          <>
            <dt>Tagline</dt>
            <dd style={{ margin: 0 }}>{b.tagline}</dd>
          </>
        )}
        <dt>Status</dt>
        <dd style={{ margin: 0 }}>{data.published ? `Published (version ${b.version})` : 'Using the default look'}</dd>
        <dt>Domains</dt>
        <dd style={{ margin: 0 }}>{data.domains.length ? data.domains.map((d) => d.domain).join(', ') : 'No custom domain — you use the standard address.'}</dd>
        <dt>Logo</dt>
        <dd style={{ margin: 0 }}>{logo ? <img src={logo} alt={`${name} logo`} style={{ maxHeight: 48, maxWidth: 220 }} /> : 'Default logo'}</dd>
        <dt>Colors</dt>
        <dd style={{ margin: 0, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {swatches.map(([label, color]) => (
            <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span aria-hidden style={{ width: 18, height: 18, borderRadius: 4, background: color, border: '1px solid rgba(0,0,0,.2)' }} />
              {label} {color}
            </span>
          ))}
        </dd>
      </dl>
    </section>
  );
}
