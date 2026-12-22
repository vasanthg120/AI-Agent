import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FiCopy, FiKey, FiRefreshCw } from 'react-icons/fi';
import { Badge, Button, Card, Input, Modal, Skeleton, Switch, type BadgeVariant } from '@/components/ui';
import {
  metaAdminService,
  type MetaAdminProduct,
  type MetaDashboard,
  type MetaPermissionStatus,
  type MetaSavePayload,
} from '@/services/metaService';
import { extractErrorMessage } from '@/utils/errors';
import { formatFullDate } from '@/utils/date';
import shared from './adminShared.module.css';

const STATUS_BADGE: Record<MetaAdminProduct['configStatus'], { label: string; variant: BadgeVariant }> = {
  not_configured: { label: 'Not configured', variant: 'neutral' },
  incomplete: { label: 'Incomplete', variant: 'warning' },
  ready: { label: 'Ready — not enabled', variant: 'info' },
  enabled: { label: 'Enabled', variant: 'success' },
};

const PERMISSION_LABEL: Record<MetaPermissionStatus, string> = {
  testing: 'Available for testing',
  requires_review: 'Requires App Review',
  approved: 'Approved',
  restricted: 'Restricted',
  revoked: 'Revoked',
  not_configured: 'Not configured',
};
const PERMISSION_VARIANT: Record<MetaPermissionStatus, BadgeVariant> = {
  testing: 'info',
  requires_review: 'warning',
  approved: 'success',
  restricted: 'danger',
  revoked: 'danger',
  not_configured: 'neutral',
};

/** A value the admin must paste into the Meta dashboard: always visible, selectable and one click to copy. */
function CopyableUrl({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied`);
    } catch {
      toast.error('Could not copy — select the text and copy it manually.');
    }
  };
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <strong style={{ fontSize: 'var(--text-sm)' }}>{label}</strong>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
        {value ? (
          <code data-testid={`url-${label}`} style={{ flex: 1, wordBreak: 'break-all', userSelect: 'all', fontSize: 'var(--text-sm)' }}>
            {value}
          </code>
        ) : (
          <span style={{ flex: 1, fontSize: 'var(--text-sm)', color: 'var(--color-danger, #b42318)' }}>
            Not available — set PUBLIC_API_BASE_URL on the backend (or enter a URL below).
          </span>
        )}
        <Button size="sm" variant="secondary" leftIcon={<FiCopy />} onClick={copy} disabled={!value} aria-label={`Copy ${label}`}>
          Copy
        </Button>
      </div>
      {hint && <span style={{ fontSize: 'var(--text-xs, 12px)', color: 'var(--color-text-muted)' }}>{hint}</span>}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <Card style={{ padding: 'var(--space-3) var(--space-4)', minWidth: 150 }}>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{label}</div>
      <div style={{ fontSize: 'var(--text-xl)', fontWeight: 700 }}>{value}</div>
    </Card>
  );
}

const when = (iso: string | null) => (iso ? formatFullDate(iso) : 'Never');

// Super Admin → Settings → Meta Business Integrations. Every figure comes from the backend; secrets are write-only
// here (the saved App Secret / verify token are shown as a mask and a blank field on save keeps them).
export function MetaBusinessTab() {
  const [products, setProducts] = useState<MetaAdminProduct[] | 'loading' | 'error'>('loading');
  const [dashboard, setDashboard] = useState<MetaDashboard | null>(null);
  const [editing, setEditing] = useState<MetaAdminProduct | null>(null);

  const load = () => {
    metaAdminService
      .list()
      .then(setProducts)
      .catch((error) => {
        setProducts('error');
        toast.error(extractErrorMessage(error));
      });
    metaAdminService.dashboard().then(setDashboard).catch(() => setDashboard(null));
  };
  useEffect(load, []);

  const toggle = async (p: MetaAdminProduct, enabled: boolean) => {
    try {
      await metaAdminService.setEnabled(p.productKey, enabled);
      toast.success(`${p.label} ${enabled ? 'enabled' : 'disabled'}`);
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  };

  if (products === 'loading') return <Skeleton height={240} />;
  if (products === 'error') return <p>Could not load the Meta configuration.</p>;
  const totals = dashboard?.totals;
  const byKey = new Map((dashboard?.products ?? []).map((d) => [d.productKey, d]));

  return (
    <div className={shared.page}>
      <p className={shared.pageSubtitle}>
        Configure Meta once here. Customers then connect their own Meta business accounts from Settings → Integrations — they never see or enter any of
        these values.
      </p>

      {totals && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-3)' }}>
          <Stat label="Products enabled" value={`${totals.productsEnabled} of ${products.length}`} />
          <Stat label="Connected organizations" value={totals.connectedOrganizations} />
          <Stat label="Connected accounts" value={totals.connectedAccounts} />
          <Stat label="Failed connections" value={totals.failedConnections} />
          <Stat label="Token expiry warnings (7 days)" value={totals.tokenExpiryWarnings} />
          <Stat label="Last successful sync" value={when(totals.lastSuccessfulSync)} />
          <Stat label="Last webhook processed" value={when(totals.lastWebhookProcessed)} />
          <Stat label="Webhook events failing (retrying)" value={totals.webhookEventsFailing ?? 0} />
          <Stat label="Webhook events given up" value={totals.webhookEventsDead ?? 0} />
        </div>
      )}
      {dashboard && !dashboard.featureEnabled && <Badge variant="warning">META_INTEGRATION_ENABLED is off — customers cannot see Meta services.</Badge>}

      <div style={{ display: 'grid', gap: 'var(--space-3)' }}>
        {products.map((p) => {
          const d = byKey.get(p.productKey);
          const badge = STATUS_BADGE[p.configStatus];
          return (
            <Card key={p.productKey} style={{ padding: 'var(--space-4)', display: 'grid', gap: 'var(--space-2)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                <strong style={{ flex: 1, minWidth: 200 }}>{p.label}</strong>
                <Badge variant={badge.variant} dot>
                  {badge.label}
                </Badge>
                <Switch checked={p.enabled} onChange={(v) => toggle(p, v)} ariaLabel={`Enable ${p.label}`} />
                <Button size="sm" variant="secondary" leftIcon={<FiKey />} onClick={() => setEditing(p)}>
                  Configure
                </Button>
              </div>
              <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
                <Badge variant={d?.oauthConfigured ? 'success' : 'neutral'}>OAuth {d?.oauthConfigured ? 'configured' : 'not configured'}</Badge>
                {p.requiresWebhook && <Badge variant={d?.webhookConfigured ? 'success' : 'neutral'}>Webhook {d?.webhookConfigured ? 'configured' : 'not configured'}</Badge>}
                <Badge variant={d && d.permissionsNeedingReview ? 'warning' : 'neutral'}>
                  {d?.permissionsApproved ?? 0} approved · {d?.permissionsNeedingReview ?? 0} need review
                </Badge>
                <Badge variant="neutral">{d?.connectedOrganizations ?? 0} organizations connected</Badge>
                <Badge variant="neutral">{p.environment}</Badge>
              </div>
              {p.missing.length > 0 && p.configStatus !== 'not_configured' && (
                <span style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)' }}>Missing: {p.missing.join(', ')}</span>
              )}
            </Card>
          );
        })}
      </div>

      {editing && (
        <MetaConfigModal
          product={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function MetaConfigModal({ product, onClose, onSaved }: { product: MetaAdminProduct; onClose: () => void; onSaved: () => void }) {
  const [appName, setAppName] = useState(product.appName);
  // App-level values the admin already entered on another product of the same Meta app are inherited, not copied here.
  // An older backend build does not send these fields yet — treat them as empty instead of crashing the page.
  const sharedFields = product.sharedAppFields ?? [];
  const sharesWith = product.sharesAppWith ?? [];
  const inherits = (field: string) => sharedFields.includes(field);
  const [appId, setAppId] = useState(inherits('appId') ? '' : product.appId);
  const [appSecret, setAppSecret] = useState('');
  const [portfolio, setPortfolio] = useState(product.businessPortfolioId);
  const [redirectUri, setRedirectUri] = useState(product.redirectUri);
  const [webhookUrl, setWebhookUrl] = useState(product.webhookCallbackUrl);
  const [verifyToken, setVerifyToken] = useState('');
  const [graphVersion, setGraphVersion] = useState(product.graphApiVersion);
  const [scopes, setScopes] = useState(product.scopes.join(', '));
  const [loginConfigId, setLoginConfigId] = useState(product.loginConfigId);
  const [environment, setEnvironment] = useState(product.environment);
  const [review, setReview] = useState<Record<string, MetaPermissionStatus>>(Object.fromEntries(product.permissions.map((x) => [x.scope, x.status])));
  // Reflects what is typed in the override fields right now; blank falls back to the backend's default.
  const effectiveRedirect = redirectUri.trim() || product.effectiveRedirectUri;
  const effectiveWebhook = webhookUrl.trim() || product.effectiveWebhookCallbackUrl;
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [generated, setGenerated] = useState<string | null>(null);

  const save = async (generateVerifyToken = false) => {
    const payload: MetaSavePayload = {
      appName,
      appId,
      businessPortfolioId: portfolio,
      redirectUri,
      webhookCallbackUrl: webhookUrl,
      graphApiVersion: graphVersion,
      scopes: scopes.split(/[\s,]+/).filter(Boolean),
      loginConfigId,
      environment,
      permissionReview: review,
    };
    // Blank means "keep what is saved" — the secret is never pre-filled.
    if (appSecret.trim()) payload.appSecret = appSecret.trim();
    if (verifyToken.trim()) payload.webhookVerifyToken = verifyToken.trim();
    if (generateVerifyToken) payload.generateVerifyToken = true;
    setSaving(true);
    try {
      const saved = await metaAdminService.save(product.productKey, payload);
      setAppSecret('');
      setVerifyToken('');
      if (saved.generatedVerifyToken) {
        setGenerated(saved.generatedVerifyToken);
        toast.success('Saved. Copy the verify token now — it is shown only once.');
      } else {
        toast.success(`${product.label} settings saved`);
        onSaved();
      }
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const verify = async () => {
    setVerifying(true);
    try {
      const res = await metaAdminService.verify(product.productKey);
      (res.ok ? toast.success : toast.error)(res.message);
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Modal open onClose={generated ? onSaved : onClose} title={`${product.label} — Meta app settings`} maxWidth={640}>
      <div style={{ display: 'grid', gap: 'var(--space-3)' }}>
        {(product.missing.length > 0 || !product.publicApiBaseConfigured) && (
          <Card role="alert" style={{ padding: 'var(--space-3)', display: 'grid', gap: 4 }}>
            <strong style={{ fontSize: 'var(--text-sm)' }}>Configuration still missing</strong>
            {!product.publicApiBaseConfigured && (
              <span style={{ fontSize: 'var(--text-sm)' }}>
                The backend has no PUBLIC_API_BASE_URL, so no default callback URLs can be shown. Set it in the backend environment and restart.
              </span>
            )}
            {product.missing.length > 0 && <span style={{ fontSize: 'var(--text-sm)' }}>Missing: {product.missing.join(', ')}</span>}
          </Card>
        )}
        <Card style={{ padding: 'var(--space-3)', display: 'grid', gap: 'var(--space-3)' }}>
          <strong>Values to enter in the Meta developer dashboard</strong>
          <CopyableUrl
            label="OAuth Redirect URI"
            value={effectiveRedirect}
            hint="Facebook Login → Settings → Valid OAuth Redirect URIs. Must match exactly."
          />
          {product.requiresWebhook && <CopyableUrl label="Webhook Callback URL" value={effectiveWebhook} hint="Webhooks → callback URL. Use with the verify token below." />}
          <CopyableUrl label="Deauthorize Callback URL" value={product.effectiveDeauthorizeUrl} hint="Facebook Login → Settings → Deauthorize Callback URL." />
          <CopyableUrl label="Data Deletion Request URL" value={product.effectiveDataDeletionUrl} hint="App settings → Basic → Data Deletion Request URL (required for Live mode)." />
        </Card>
        <Input label="Meta App Name" value={appName} onChange={(e) => setAppName(e.target.value)} />
        {sharedFields.length > 0 && (
          <Card role="note" style={{ padding: 'var(--space-3)', fontSize: 'var(--text-sm)' }}>
            This product uses the same Meta app as {sharesWith.join(', ')}. Its{' '}
            {sharedFields.map((f) => ({ appId: 'App ID', appSecret: 'App Secret', appName: 'app name', webhookVerifyToken: 'webhook verify token', redirectUri: 'redirect URI', webhookCallbackUrl: 'webhook URL', businessPortfolioId: 'portfolio ID' })[f] ?? f).join(', ')}{' '}
            {sharedFields.length === 1 ? 'is' : 'are'} inherited — leave the fields blank to keep sharing them, or fill them in to give this product its own.
          </Card>
        )}
        <Input label="Meta App ID" value={appId} placeholder={inherits('appId') ? `${product.appId} (shared)` : ''} onChange={(e) => setAppId(e.target.value)} />
        <Input
          label="Meta App Secret"
          type="password"
          autoComplete="off"
          value={appSecret}
          placeholder={product.appSecretConfigured ? `${product.appSecretMasked} — leave blank to keep` : ''}
          onChange={(e) => setAppSecret(e.target.value)}
        />
        <Input label="Business Portfolio ID (optional)" value={portfolio} onChange={(e) => setPortfolio(e.target.value)} />
        <Input
          label="OAuth Redirect URI"
          value={redirectUri}
          placeholder={product.effectiveRedirectUri}
          hint="Add this exact address to Valid OAuth Redirect URIs in the Meta dashboard. Blank uses the default shown."
          onChange={(e) => setRedirectUri(e.target.value)}
        />
        {product.requiresWebhook && (
          <>
            <Input label="Webhook Callback URL" value={webhookUrl} placeholder={product.effectiveWebhookCallbackUrl} onChange={(e) => setWebhookUrl(e.target.value)} />
            <Input
              label="Webhook Verify Token"
              type="password"
              autoComplete="off"
              value={verifyToken}
              placeholder={product.webhookVerifyTokenConfigured ? `${product.webhookVerifyTokenMasked} — leave blank to keep` : ''}
              onChange={(e) => setVerifyToken(e.target.value)}
            />
            <div>
              <Button size="sm" variant="secondary" leftIcon={<FiRefreshCw />} loading={saving} onClick={() => save(true)}>
                Save and generate a new verify token
              </Button>
            </div>
            {generated && (
              <Card style={{ padding: 'var(--space-3)' }}>
                <strong>Verify token (shown once)</strong>
                <code style={{ display: 'block', wordBreak: 'break-all', userSelect: 'all' }}>{generated}</code>
              </Card>
            )}
          </>
        )}
        {product.requiresLoginConfig && (
          <Input
            label="Embedded Signup Configuration ID"
            value={loginConfigId}
            hint="Meta dashboard → Facebook Login for Business → Configurations."
            onChange={(e) => setLoginConfigId(e.target.value)}
          />
        )}
        <Input label="Graph API Version" value={graphVersion} placeholder="v21.0" onChange={(e) => setGraphVersion(e.target.value)} />
        <Input label="Requested permissions (comma separated)" value={scopes} onChange={(e) => setScopes(e.target.value)} />
        <label style={{ display: 'grid', gap: 4, fontSize: 'var(--text-sm)' }}>
          Environment
          <select value={environment} onChange={(e) => setEnvironment(e.target.value as 'development' | 'production')} style={{ padding: 'var(--space-2)' }}>
            <option value="development">Development</option>
            <option value="production">Production</option>
          </select>
        </label>

        <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
          <strong style={{ fontSize: 'var(--text-sm)' }}>Permission review status</strong>
          {product.permissions.map((x) => (
            <div key={x.scope} style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-sm)' }}>
              <code style={{ flex: 1 }}>{x.scope}</code>
              <Badge variant={PERMISSION_VARIANT[review[x.scope] ?? x.status]}>{PERMISSION_LABEL[review[x.scope] ?? x.status]}</Badge>
              <select
                aria-label={`Review status for ${x.scope}`}
                value={review[x.scope] ?? x.status}
                onChange={(e) => setReview({ ...review, [x.scope]: e.target.value as MetaPermissionStatus })}
              >
                {(Object.keys(PERMISSION_LABEL) as MetaPermissionStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {PERMISSION_LABEL[s]}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--space-2)' }}>
          <Button variant="secondary" loading={verifying} onClick={verify} disabled={!product.appSecretConfigured}>
            Verify App ID &amp; Secret with Meta
          </Button>
          <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={generated ? onSaved : onClose}>
              {generated ? 'Done' : 'Cancel'}
            </Button>
            <Button loading={saving} onClick={() => save(false)}>
              Save
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
