import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import type { IconType } from 'react-icons';
import { FiCheckCircle, FiClock, FiLink, FiRefreshCw, FiSettings, FiShare2, FiTrash2 } from 'react-icons/fi';
import { SiFacebook, SiInstagram, SiMessenger, SiMeta, SiThreads, SiWhatsapp } from 'react-icons/si';
import { Button, Modal, Skeleton } from '@/components/ui';
import { metaService, type MetaAsset, type MetaCardState, type MetaProductCard, type MetaProductKey } from '@/services/metaService';
import { launchEmbeddedSignup, SignupCancelledError } from '@/services/whatsappSignup';
import { formatRelativeTime } from '@/utils/date';
import { extractErrorMessage } from '@/utils/errors';
import { IntegrationCard, type CardTone } from './IntegrationCard';
import ui from './integrations.module.css';

const STATE: Record<MetaCardState, { label: string; variant: 'neutral' | 'success' | 'warning' | 'danger' | 'info'; tone: CardTone }> = {
  not_configured: { label: 'Not configured by admin', variant: 'neutral', tone: 'idle' },
  available: { label: 'Available to connect', variant: 'info', tone: 'idle' },
  connected: { label: 'Connected', variant: 'success', tone: 'connected' },
  pending_selection: { label: 'Choose accounts', variant: 'warning', tone: 'waiting' },
  expired: { label: 'Connection expired', variant: 'danger', tone: 'attention' },
  needs_reauth: { label: 'Requires reconnection', variant: 'danger', tone: 'attention' },
  permission_missing: { label: 'Permission missing', variant: 'warning', tone: 'attention' },
  unavailable: { label: 'Temporarily unavailable', variant: 'neutral', tone: 'idle' },
};

const COLOR: Record<MetaProductKey, string> = {
  whatsapp: '#25D366',
  facebook_pages: '#1877F2',
  messenger: '#0084FF',
  instagram: '#E1306C',
  threads: '#101010',
  ads: '#0866FF',
  lead_ads: '#0866FF',
  catalog: '#0866FF',
};

// Official brand marks, drawn in each brand's colour on the card's white tile.
const BRAND_ICON: Record<MetaProductKey, IconType> = {
  whatsapp: SiWhatsapp,
  facebook_pages: SiFacebook,
  messenger: SiMessenger,
  instagram: SiInstagram,
  threads: SiThreads,
  ads: SiMeta,
  lead_ads: SiMeta,
  catalog: SiMeta,
};

const RESULT: Record<string, { ok: boolean; say: string }> = {
  connected: { ok: true, say: 'Meta authorization complete — now choose which accounts to use.' },
  denied: { ok: false, say: 'Nothing was connected — the Meta authorization was not approved.' },
  error: { ok: false, say: 'Could not connect to Meta — please try again.' },
};

function BrandMark({ icon: Icon, color }: { icon: IconType; color: string }) {
  return <Icon size={26} color={color} aria-hidden />;
}

/** The real reason the Meta services could not be loaded — status and server message, never a generic line. */
export function describeMetaLoadError(error: unknown): string {
  if (axios.isAxiosError(error) && error.response) {
    const { status } = error.response;
    if (status === 404) {
      return 'The backend does not have the Meta integration yet (GET /meta/connections returned 404). Restart or redeploy the backend with the latest build.';
    }
    return `Could not load the Meta services (HTTP ${status}): ${extractErrorMessage(error)}`;
  }
  return `Could not load the Meta services: ${extractErrorMessage(error)}`;
}

// Meta services on Settings → Integrations. The list comes from the backend and already reflects what the Super Admin
// enabled, so nothing here is hardcoded per customer; the browser never sees an app id, secret or token.
export function MetaIntegrationsSection({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const overview = useQuery({ queryKey: ['meta-connections'], queryFn: metaService.list });
  const [choosing, setChoosing] = useState<MetaProductKey | null>(null);
  const [busy, setBusy] = useState<MetaProductKey | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['meta-connections'] });

  // Back from Meta (backend: /meta/callback redirects to /settings/integrations?meta=<status>&product=<key>).
  useEffect(() => {
    const result = searchParams.get('meta');
    if (!result) return;
    const product = searchParams.get('product') as MetaProductKey | null;
    const outcome = RESULT[result];
    if (outcome) (outcome.ok ? toast.success : toast.error)(outcome.say);
    const next = new URLSearchParams(searchParams);
    next.delete('meta');
    next.delete('product');
    setSearchParams(next, { replace: true });
    refresh();
    if (result === 'connected' && product) setChoosing(product);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // WhatsApp uses Embedded Signup (Facebook JS SDK popup); every other product uses the redirect authorization.
  const signupWhatsapp = async () => {
    setBusy('whatsapp');
    try {
      const config = await metaService.signupConfig();
      const result = await launchEmbeddedSignup(config);
      const outcome = await metaService.signupComplete({ state: config.state, ...result });
      outcome.warnings.forEach((w) => toast(w, { icon: '⚠️' }));
      toast.success(outcome.connectionStatus === 'connected' ? 'WhatsApp is connected.' : 'WhatsApp authorized — now choose which numbers to use.');
      refresh();
      if (outcome.connectionStatus !== 'connected') setChoosing('whatsapp');
    } catch (error) {
      if (error instanceof SignupCancelledError) toast('WhatsApp signup was cancelled — nothing was connected.');
      else toast.error(extractErrorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const connect = async (product: MetaProductKey) => {
    if (product === 'whatsapp') return signupWhatsapp();
    setBusy(product);
    try {
      window.location.assign(await metaService.connectUrl(product));
    } catch (error) {
      toast.error(extractErrorMessage(error));
      setBusy(null);
    }
  };

  const disconnect = async (card: MetaProductCard) => {
    if (!window.confirm(`Disconnect ${card.label}? Haive will stop receiving and sending through this account.`)) return;
    setBusy(card.productKey);
    try {
      await metaService.disconnect(card.productKey);
      toast.success(`${card.label} disconnected`);
      refresh();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  // Nothing to show until the admin has enabled at least one Meta service — but say why instead of hiding the section silently.
  const data = overview.data;
  const cards = data?.products ?? [];

  return (
    <section className={ui.section} aria-labelledby="integrations-meta">
      <div className={ui.sectionHead}>
        <div className={ui.sectionTitle}>
          <span className={ui.sectionIcon}>
            <FiShare2 aria-hidden />
          </span>
          <div>
            <h2 id="integrations-meta">Meta Business</h2>
            <span>WhatsApp, Facebook, Instagram, Threads and Meta advertising — connect your own Meta business account.</span>
          </div>
        </div>
      </div>

      {overview.isLoading && <Skeleton height={120} />}
      {overview.isError && (
        <p role="alert">
          {describeMetaLoadError(overview.error)}{' '}
          <Button size="sm" variant="secondary" leftIcon={<FiRefreshCw />} loading={overview.isFetching} onClick={() => overview.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {data && !data.configured && cards.length === 0 && <p role="status">{data.message}</p>}

      <div className={ui.grid}>
        {cards.map((card) => {
          const s = STATE[card.state];
          const connected = card.state === 'connected' || card.state === 'pending_selection' || card.state === 'permission_missing';
          const facts = [
            ...(connected && card.accountName ? [{ icon: FiCheckCircle, text: card.accountName }] : []),
            ...(connected && card.selectedAssets ? [{ icon: FiLink, text: `${card.selectedAssets} account${card.selectedAssets === 1 ? '' : 's'} in use` }] : []),
            ...(connected && card.lastSyncedAt ? [{ icon: FiClock, text: `Last activity ${formatRelativeTime(card.lastSyncedAt)}` }] : []),
          ];
          const problem =
            card.missingPermissions.length > 0 && card.state === 'permission_missing'
              ? `${card.message ?? ''} Missing: ${card.missingPermissions.join(', ')}.`.trim()
              : card.state === 'available' || card.state === 'connected'
                ? undefined
                : card.message;
          return (
            <IntegrationCard
              key={card.productKey}
              logo={<BrandMark icon={BRAND_ICON[card.productKey]} color={COLOR[card.productKey]} />}
              name={card.label}
              tagline="Meta"
              tone={s.tone}
              status={{ label: s.label, variant: s.variant }}
              description={connected ? undefined : card.description}
              facts={facts}
              problem={problem}
              actions={
                <>
                  {card.canConnect && (
                    <Button size="sm" leftIcon={<FiLink />} loading={busy === card.productKey} disabled={!canManage} onClick={() => connect(card.productKey)}>
                      Connect
                    </Button>
                  )}
                  {card.canReconnect && (
                    <Button size="sm" leftIcon={<FiRefreshCw />} loading={busy === card.productKey} disabled={!canManage} onClick={() => connect(card.productKey)}>
                      Reconnect
                    </Button>
                  )}
                  {card.canManage && (
                    <Button size="sm" variant="secondary" leftIcon={<FiSettings />} onClick={() => setChoosing(card.productKey)}>
                      Manage
                    </Button>
                  )}
                  {(card.canManage || card.state === 'expired' || card.state === 'needs_reauth') && canManage && (
                    <Button size="sm" variant="ghost" leftIcon={<FiTrash2 />} disabled={busy === card.productKey} onClick={() => disconnect(card)}>
                      Disconnect
                    </Button>
                  )}
                </>
              }
            />
          );
        })}
      </div>

      {choosing && (
        <AssetPicker
          product={choosing}
          label={cards.find((c) => c.productKey === choosing)?.label ?? 'Meta'}
          canManage={canManage}
          onClose={() => setChoosing(null)}
          onSaved={() => {
            setChoosing(null);
            refresh();
          }}
        />
      )}
    </section>
  );
}

const ASSET_GROUP: Record<string, string> = {
  waba: 'WhatsApp Business Accounts',
  phone_number: 'Phone numbers',
  page: 'Facebook Pages',
  instagram_account: 'Instagram accounts',
  threads_account: 'Threads profiles',
  ad_account: 'Ad accounts',
  catalog: 'Catalogs',
};

function AssetPicker({ product, label, canManage, onClose, onSaved }: { product: MetaProductKey; label: string; canManage: boolean; onClose: () => void; onSaved: () => void }) {
  const [assets, setAssets] = useState<MetaAsset[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    metaService
      .assets(product)
      .then((rows) => {
        setAssets(rows);
        setPicked(new Set(rows.filter((r) => r.selected).map((r) => r.assetId)));
      })
      .catch((error) => {
        toast.error(extractErrorMessage(error));
        onClose();
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product]);

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const save = async () => {
    setSaving(true);
    try {
      await metaService.selectAssets(product, [...picked]);
      toast.success(`${label} is connected`);
      onSaved();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const groups = assets ? [...new Set(assets.map((a) => a.assetType))] : [];
  // A WhatsApp Business Account is selected automatically with its phone numbers, so it is not offered on its own.
  const visibleGroups = groups.filter((g) => !(product === 'whatsapp' && g === 'waba'));

  return (
    <Modal open onClose={onClose} title={`Choose what to use for ${label}`} description="Only the accounts you tick are used. You can change this at any time." maxWidth={520}>
      {!assets && <Skeleton height={100} />}
      {assets && assets.length === 0 && (
        <p>Meta did not return any accounts for this authorization. Make sure you chose your business assets during sign-in, then reconnect.</p>
      )}
      {assets &&
        visibleGroups.map((group) => (
          <fieldset key={group} style={{ border: 0, padding: 0, margin: '0 0 var(--space-3)' }}>
            <legend style={{ fontWeight: 600, marginBottom: 'var(--space-2)' }}>{ASSET_GROUP[group] ?? group}</legend>
            {assets
              .filter((a) => a.assetType === group)
              .map((a) => (
                <label key={a.assetId} style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center', padding: '4px 0' }}>
                  <input type="checkbox" checked={picked.has(a.assetId)} disabled={!canManage} onChange={() => toggle(a.assetId)} />
                  <span>{a.name}</span>
                  {a.details?.verifiedName && <small style={{ color: 'var(--color-text-muted)' }}>{a.details.verifiedName}</small>}
                </label>
              ))}
          </fieldset>
        ))}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button loading={saving} disabled={!canManage || picked.size === 0} onClick={save}>
          Save
        </Button>
      </div>
    </Modal>
  );
}
