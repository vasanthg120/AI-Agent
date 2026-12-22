import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { FiKey, FiPlus, FiRefreshCw } from 'react-icons/fi';
import { Badge, Button, Card, Input, Modal, SectionCard, Skeleton, Switch, Tabs } from '@/components/ui';
import { billingSettingsAdminService, type BillingSettings } from '@/services/billingSettingsAdminService';
import { billingCatalogAdminService, type AdminTaxRate } from '@/services/billingCatalogAdminService';
import { billingMigrationAdminService, type MigrationRunResult } from '@/services/billingMigrationAdminService';
import { adminIntegrationsService, type AiProvider, type OutlookAppCredentialsStatus, type ZohoMailAppCredentialsStatus } from '@/services/adminIntegrationsService';
import {
  billingProviderPricingAdminService,
  type CreateProviderPricingPayload,
  type ProviderPricingRow,
} from '@/services/billingProviderPricingAdminService';
import { aiUsageAdminService, type AnthropicUsageSummary } from '@/services/aiUsageAdminService';
import { langfuseService, type LangfuseConfigStatus } from '@/services/langfuseService';
import { extractErrorMessage } from '@/utils/errors';
import { formatFullDate } from '@/utils/date';
import { formatNumber, formatCurrency, statusLabel } from '@/utils/format';
import { ADMIN_ROUTES } from '@/constants/routes';
import { ProviderBudgetsTab } from './ProviderBudgetsTab';
import { MetaBusinessTab } from './MetaBusinessTab';
// Same card visual the Anthropic integration used on /settings/integrations
// before it moved here — reused verbatim (not copied) so the design stays
// pixel-identical and never drifts from Gmail/Outlook's still-current cards
// on that page, which use this exact same module.
import integrationsStyles from '../integrations/IntegrationsPage.module.css';
import shared from './adminShared.module.css';

type TabId =
  | 'company'
  | 'taxes'
  | 'migration'
  | 'aiProvider'
  | 'providerPricing'
  | 'providerBudgets'
  | 'gmailOAuth'
  | 'outlookOAuth'
  | 'zohoMailOAuth'
  | 'xeroOAuth'
  | 'myobOAuth'
  | 'metaBusiness'
  | 'langfuse';
const TABS: { id: TabId; label: string }[] = [
  { id: 'company', label: 'Company & Invoicing' },
  { id: 'taxes', label: 'Tax Rates' },
  { id: 'migration', label: 'Wallet Migration' },
  { id: 'aiProvider', label: 'AI Provider' },
  { id: 'providerPricing', label: 'Provider Pricing' },
  { id: 'providerBudgets', label: 'Provider Budgets' },
  { id: 'gmailOAuth', label: 'Gmail OAuth' },
  { id: 'outlookOAuth', label: 'Outlook OAuth' },
  { id: 'zohoMailOAuth', label: 'Zoho Mail OAuth' },
  { id: 'xeroOAuth', label: 'Xero OAuth' },
  { id: 'myobOAuth', label: 'MYOB OAuth' },
  { id: 'metaBusiness', label: 'Meta Business Integrations' },
  { id: 'langfuse', label: 'Langfuse' },
];

function CompanySettingsTab() {
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    billingSettingsAdminService
      .get()
      .then(setSettings)
      .catch((error) => toast.error(extractErrorMessage(error)))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      await billingSettingsAdminService.update(settings);
      toast.success('Settings saved.');
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  if (loading || !settings) return <Skeleton height={200} />;

  return (
    <SectionCard title="Company & Invoicing">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)', maxWidth: 480 }}>
        <Input label="Company name" value={settings.companyName} onChange={(e) => setSettings({ ...settings, companyName: e.target.value })} />
        <Input label="Address" value={settings.companyAddress ?? ''} onChange={(e) => setSettings({ ...settings, companyAddress: e.target.value })} />
        <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
          <Input label="Email" value={settings.companyEmail ?? ''} onChange={(e) => setSettings({ ...settings, companyEmail: e.target.value })} />
          <Input label="Phone" value={settings.companyPhone ?? ''} onChange={(e) => setSettings({ ...settings, companyPhone: e.target.value })} />
        </div>
        <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
          <Input label="Website" value={settings.companyWebsite ?? ''} onChange={(e) => setSettings({ ...settings, companyWebsite: e.target.value })} />
          <Input label="Tax ID (GST/VAT)" value={settings.companyTaxId ?? ''} onChange={(e) => setSettings({ ...settings, companyTaxId: e.target.value })} />
        </div>
        <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
          <Input label="Invoice number prefix" value={settings.invoiceNumberPrefix} onChange={(e) => setSettings({ ...settings, invoiceNumberPrefix: e.target.value })} />
          <Input
            label="Invoice number start"
            type="number"
            value={settings.invoiceNumberStart}
            onChange={(e) => setSettings({ ...settings, invoiceNumberStart: Number.parseInt(e.target.value, 10) || 0 })}
          />
        </div>
        <Input label="Invoice footer text" value={settings.invoiceFooterText ?? ''} onChange={(e) => setSettings({ ...settings, invoiceFooterText: e.target.value })} />
        <Button loading={saving} onClick={save} style={{ alignSelf: 'flex-start' }}>
          Save
        </Button>
      </div>
    </SectionCard>
  );
}

const emptyTaxForm = { key: '', name: '', percentage: '', countryCode: '', inclusive: false };

function TaxRatesTab() {
  const [rates, setRates] = useState<AdminTaxRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState(emptyTaxForm);
  const [submitting, setSubmitting] = useState(false);

  const load = () => {
    setLoading(true);
    billingCatalogAdminService
      .listTaxRates()
      .then(setRates)
      .catch((error) => toast.error(extractErrorMessage(error)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const submit = async () => {
    if (!form.key.trim() || !form.name.trim() || !form.percentage) {
      toast.error('Key, name, and percentage are required.');
      return;
    }
    setSubmitting(true);
    try {
      await billingCatalogAdminService.createTaxRate({
        key: form.key.trim(),
        name: form.name,
        percentage: Number.parseFloat(form.percentage),
        countryCode: form.countryCode || undefined,
        inclusive: form.inclusive,
      });
      toast.success('Tax rate created.');
      setModalOpen(false);
      setForm(emptyTaxForm);
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  const toggleActive = async (rate: AdminTaxRate) => {
    try {
      if (rate.active) await billingCatalogAdminService.deactivateTaxRate(rate._id);
      else await billingCatalogAdminService.activateTaxRate(rate._id);
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  };

  return (
    <SectionCard title="Tax Rates" action={<Button size="sm" leftIcon={<FiPlus size={12} />} onClick={() => setModalOpen(true)}>New Rate</Button>}>
      <div className={shared.tableWrap}>
        <table className={shared.table}>
          <thead>
            <tr>
              <th>Key</th>
              <th>Name</th>
              <th>Percentage</th>
              <th>Country</th>
              <th>Inclusive</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={7}>
                  <Skeleton height={20} />
                </td>
              </tr>
            )}
            {!loading && rates.length === 0 && (
              <tr>
                <td colSpan={7} className={shared.emptyState}>
                  No tax rates configured.
                </td>
              </tr>
            )}
            {!loading &&
              rates.map((r) => (
                <tr key={r._id}>
                  <td className={shared.mono}>{r.key}</td>
                  <td>{r.name}</td>
                  <td>{r.percentage}%</td>
                  <td>{r.countryCode ?? 'All'}</td>
                  <td>{r.inclusive ? 'Yes' : 'No'}</td>
                  <td>
                    <Badge variant={r.active ? 'success' : 'neutral'}>{r.active ? 'Active' : 'Inactive'}</Badge>
                  </td>
                  <td>
                    <Button size="sm" variant="secondary" onClick={() => toggleActive(r)}>
                      {r.active ? 'Deactivate' : 'Activate'}
                    </Button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="New Tax Rate">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Key" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="in_gst" />
          <Input label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="India GST" />
          <Input label="Percentage" type="number" value={form.percentage} onChange={(e) => setForm({ ...form, percentage: e.target.value })} placeholder="18" />
          <Input label="Country code (optional)" value={form.countryCode} onChange={(e) => setForm({ ...form, countryCode: e.target.value.toUpperCase() })} placeholder="IN" />
          <Switch checked={form.inclusive} onChange={(inclusive) => setForm({ ...form, inclusive })} label="Price is tax-inclusive" />
          <Button fullWidth loading={submitting} onClick={submit}>
            Create Tax Rate
          </Button>
        </div>
      </Modal>
    </SectionCard>
  );
}

function WalletMigrationTab() {
  const [organizationId, setOrganizationId] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MigrationRunResult | null>(null);

  const runDryRun = async () => {
    setRunning(true);
    try {
      const res = await billingMigrationAdminService.run(true, organizationId || undefined);
      setResult(res);
      toast.success(`Dry run complete — ${res.organizations.length} organization(s) evaluated.`);
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setRunning(false);
    }
  };

  const runReal = async () => {
    if (!window.confirm('This performs REAL wallet writes across organizations. Review the dry-run plan first. Continue?')) return;
    setRunning(true);
    try {
      const res = await billingMigrationAdminService.run(false, organizationId || undefined);
      setResult(res);
      toast.success('Migration run complete.');
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setRunning(false);
    }
  };

  const actionableCount = result?.organizations.filter((o) => o.action !== 'none').length ?? 0;

  return (
    <SectionCard title="Organization Wallet Migration">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)', margin: 0 }}>
          Renames or merges per-user wallets onto the real organization id — the one-time step behind flipping{' '}
          <code className={shared.mono}>BILLING_ORG_SCOPED_WALLETS</code>. Always dry-run first and review the plan before a real run.
        </p>
        <Input
          label="Organization id (optional — omit to plan/run every organization)"
          value={organizationId}
          onChange={(e) => setOrganizationId(e.target.value)}
        />
        <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
          <Button variant="secondary" loading={running} onClick={runDryRun}>
            Dry Run
          </Button>
          <Button variant="danger" loading={running} onClick={runReal}>
            Run For Real
          </Button>
        </div>

        {result && (
          <div style={{ fontSize: 'var(--text-sm)' }}>
            <Badge variant={result.dryRun ? 'warning' : 'success'}>{result.dryRun ? 'Dry run' : 'Executed'}</Badge>{' '}
            {result.organizations.length} organization(s) evaluated, {actionableCount} with an action.
            <div className={shared.tableWrap} style={{ marginTop: 'var(--space-3)' }}>
              <table className={shared.table}>
                <thead>
                  <tr>
                    <th>Organization</th>
                    <th>Action</th>
                    <th>Source Wallets</th>
                    <th>Merged Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {result.organizations
                    .filter((o) => o.action !== 'none')
                    .map((o) => (
                      <tr key={o.organizationId}>
                        <td className={shared.mono}>{o.organizationId}</td>
                        <td>
                          <Badge variant={o.action === 'merge' ? 'warning' : 'accent'}>{o.action}</Badge>
                        </td>
                        <td>{o.sourceWallets.length}</td>
                        <td>{o.mergedBalanceCredits?.toLocaleString() ?? '—'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

type ProviderCardStatus = { status: 'loading' | 'connected' | 'disconnected' | 'error'; detail?: string };

interface AiProviderCardConfig {
  provider: AiProvider;
  name: string;
  category: string;
  description: string;
  logoSrc?: string;
  logoGlyph?: string;
  modalTitle: string;
  modalDescription: string;
  placeholder: string;
  connectedToastMessage: string;
  minKeyLength: number;
  invalidKeyMessage: string;
}

// Platform-wide AI provider credentials (Anthropic, Sarvam, ElevenLabs, Groq) — all resolved
// server-side to organizationId="platform" explicitly (never an arbitrary
// organization's own credential, never a static .env fallback — see
// python-agent's anthropic_client.py._resolve_api_key/sarvam_client.py.
// _require_api_key). One shared card component since both providers use the
// identical connect/status/disconnect shape — see adminIntegrationsService.ts
// and backend/src/integrations/admin-integrations.controller.ts. Anthropic's
// card was originally on the customer-facing /settings/integrations page;
// this reuses that same visual design (IntegrationsPage.module.css) rather
// than redesigning, per this page's own established pattern.
function AiProviderCard({ config }: { config: AiProviderCardConfig }) {
  const [status, setStatus] = useState<ProviderCardStatus>({ status: 'loading' });
  const [modalOpen, setModalOpen] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [connecting, setConnecting] = useState(false);
  // Transient, never persisted — a fresh "is it reachable right now" result,
  // distinct from the Connected/Not connected badge above (a DB-existence
  // check). Resets whenever the credential changes (reconnect/disconnect).
  const [verified, setVerified] = useState<boolean | null>(null);
  const [verifying, setVerifying] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getStatus(config.provider)
      .then((s) => setStatus({ status: s.connected ? 'connected' : 'disconnected', detail: s.maskedKey }))
      .catch((error) => setStatus({ status: 'error', detail: extractErrorMessage(error) }));
  };

  const verify = async () => {
    setVerifying(true);
    try {
      const result = await adminIntegrationsService.verify(config.provider);
      setVerified(result.ok);
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
    } catch (error) {
      setVerified(false);
      toast.error(extractErrorMessage(error));
    } finally {
      setVerifying(false);
    }
  };

  useEffect(load, []);

  const badge = () => {
    if (status.status === 'loading') return <Badge variant="neutral">Checking...</Badge>;
    if (status.status === 'connected') return <Badge variant="success" dot>Connected</Badge>;
    if (status.status === 'error') return <Badge variant="danger" dot>Connection error</Badge>;
    return <Badge variant="neutral" dot>Not connected</Badge>;
  };

  const openModal = () => {
    setApiKeyInput('');
    setModalOpen(true);
  };

  const save = async () => {
    if (apiKeyInput.trim().length < config.minKeyLength) {
      toast.error(config.invalidKeyMessage);
      return;
    }
    setConnecting(true);
    try {
      const result = await adminIntegrationsService.connect(config.provider, apiKeyInput.trim());
      setStatus({ status: 'connected', detail: result.maskedKey });
      setVerified(null);
      toast.success(config.connectedToastMessage);
      setModalOpen(false);
      setApiKeyInput('');
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    try {
      await adminIntegrationsService.disconnect(config.provider);
      setStatus({ status: 'disconnected' });
      setVerified(null);
      toast.success(`${config.name} disconnected`);
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  };

  return (
    <div style={{ maxWidth: 360 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            {config.logoSrc ? (
              <img src={config.logoSrc} alt="" />
            ) : (
              <span aria-hidden style={{ fontSize: 'var(--text-lg)', fontWeight: 700, color: 'var(--color-accent)' }}>
                {config.logoGlyph}
              </span>
            )}
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>{config.name}</div>
            <div className={integrationsStyles.cardCategory}>{config.category}</div>
          </div>
          {badge()}
          {status.status === 'connected' && verified !== null && (
            <Badge variant={verified ? 'success' : 'danger'}>{verified ? 'Verified' : 'Not verified'}</Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>{config.description}</p>
        {(status.status === 'connected' || status.status === 'error') && status.detail && (
          <div className={integrationsStyles.keyPreview}>{status.detail}</div>
        )}
        <div className={integrationsStyles.cardFooter}>
          {status.status === 'connected' ? (
            <>
              <Button size="sm" variant="outline" loading={verifying} onClick={verify}>
                Test Connection
              </Button>
              <Button size="sm" variant="secondary" onClick={disconnect}>
                Disconnect
              </Button>
            </>
          ) : (
            <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
              Connect
            </Button>
          )}
        </div>
      </Card>

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={config.modalTitle} description={config.modalDescription}>
        <Input
          label="API key"
          type="password"
          placeholder={config.placeholder}
          value={apiKeyInput}
          onChange={(e) => setApiKeyInput(e.target.value)}
          autoFocus
        />
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)', marginTop: 'var(--space-5)' }}>
          <Button variant="ghost" onClick={() => setModalOpen(false)}>
            Cancel
          </Button>
          <Button loading={connecting} onClick={save}>
            Save Key
          </Button>
        </div>
      </Modal>
    </div>
  );
}

const ANTHROPIC_CARD_CONFIG: AiProviderCardConfig = {
  provider: 'anthropic',
  name: 'Anthropic',
  category: 'AI Model',
  description: 'Claude models for chat, reasoning, and Outlook mail analysis.',
  logoSrc: '/integrations/anthropic.svg',
  modalTitle: 'Connect Anthropic',
  modalDescription: "Paste your Anthropic API key. It's stored server-side and used by the chat agent — never exposed to the browser.",
  placeholder: 'sk-ant-api03-...',
  connectedToastMessage: 'Anthropic connected — Claude will now be used for chat and Outlook mail analysis.',
  minKeyLength: 10,
  invalidKeyMessage: 'That doesn’t look like a valid Anthropic API key.',
};

const SARVAM_CARD_CONFIG: AiProviderCardConfig = {
  provider: 'sarvam',
  name: 'Sarvam AI',
  category: 'Voice AI',
  description: 'Speech-to-text and text-to-speech for the Indian-language voice assistant.',
  logoGlyph: 'S',
  modalTitle: 'Connect Sarvam AI',
  modalDescription: "Paste your Sarvam AI API key. It's stored server-side and used for voice input/output — never exposed to the browser.",
  placeholder: 'Sarvam API key',
  connectedToastMessage: 'Sarvam AI connected — voice input/output will now use it.',
  minKeyLength: 10,
  invalidKeyMessage: 'That doesn’t look like a valid Sarvam AI API key.',
};

const ELEVENLABS_CARD_CONFIG: AiProviderCardConfig = {
  provider: 'elevenlabs',
  name: 'ElevenLabs',
  category: 'Voice AI',
  description:
    'Australian, American and British English voices for Voice & Accent. Optional — the Indian English voices keep working on Sarvam AI without it.',
  logoGlyph: 'E',
  modalTitle: 'Connect ElevenLabs',
  modalDescription:
    "Paste your ElevenLabs API key. It's stored server-side and used only to speak the Australian, American and British voices — never exposed to the browser. The key needs permission to read voices and generate speech, and the account needs a matching voice for each accent and gender.",
  placeholder: 'ElevenLabs API key',
  connectedToastMessage: 'ElevenLabs connected — the Australian, American and British voices are now available.',
  minKeyLength: 10,
  invalidKeyMessage: 'That doesn’t look like a valid ElevenLabs API key.',
};

const GROQ_CARD_CONFIG: AiProviderCardConfig = {
  provider: 'groq',
  name: 'Groq',
  category: 'AI Model',
  description: 'Optional fast lane for simple, tool-free chat questions. Chat keeps working on Claude alone if this is left disconnected.',
  logoGlyph: 'G',
  modalTitle: 'Connect Groq',
  modalDescription: "Paste your Groq API key. It's stored server-side and used only for quick general-knowledge replies — never exposed to the browser.",
  placeholder: 'gsk_...',
  connectedToastMessage: 'Groq connected — simple chat questions will now get faster replies.',
  minKeyLength: 10,
  invalidKeyMessage: 'That doesn’t look like a valid Groq API key.',
};

const money = (n: number | null | undefined) => (n == null ? '—' : formatCurrency(n));

// Detailed token/cost/budget panel shown ONLY under the Anthropic card —
// Sarvam/Groq have no comparable usage-tracking backend (see
// backend/src/ai-usage/ai-usage-admin.service.ts, which is Anthropic-only),
// so this is deliberately its own component rather than a change to the
// generic AiProviderCard shared by all three providers.
function AnthropicUsageSummaryCard() {
  const [summary, setSummary] = useState<AnthropicUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = () => {
    aiUsageAdminService
      .getSummary(30)
      .then(setSummary)
      .catch((error) => toast.error(extractErrorMessage(error)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const s = await aiUsageAdminService.refresh(30);
      setSummary(s);
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setRefreshing(false);
    }
  };

  if (loading) return <Skeleton height={220} width={360} />;
  if (!summary?.connected) return null;

  const pct = summary.usage.percentage != null ? Math.min(summary.usage.percentage, 100) : null;

  return (
    <Card style={{ maxWidth: 360, display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
          Last synced: {summary.sync.lastSyncedAt ? formatFullDate(summary.sync.lastSyncedAt) : 'never'}
        </span>
        <Button size="sm" variant="ghost" leftIcon={<FiRefreshCw size={12} />} loading={refreshing} onClick={refresh}>
          Refresh
        </Button>
      </div>

      <div>
        <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--color-text-muted)', marginBottom: 8 }}>
          Usage Summary
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 'var(--space-2)', fontSize: 'var(--text-sm)' }}>
          <div>
            <div style={{ fontWeight: 700 }}>{summary.budget ? money(summary.budget.amount) : '—'}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Budget</div>
          </div>
          <div>
            <div style={{ fontWeight: 700 }}>{money(summary.usage.cost)}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Consumed</div>
          </div>
          <div>
            <div style={{ fontWeight: 700 }}>{summary.usage.remaining != null ? money(summary.usage.remaining) : '—'}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Remaining</div>
          </div>
        </div>
        {pct != null && (
          <div style={{ marginTop: 10 }}>
            <div style={{ height: 6, borderRadius: 'var(--radius-full)', background: 'var(--color-bg-surface-elevated)', overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${pct}%`, background: 'var(--gradient-accent)' }} />
            </div>
            <div style={{ marginTop: 4, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{summary.usage.percentage}% used</div>
          </div>
        )}
      </div>

      <div>
        <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--color-text-muted)', marginBottom: 8 }}>
          Token Usage
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 'var(--space-2)', fontSize: 'var(--text-sm)' }}>
          <div>
            <div style={{ fontWeight: 700 }}>{formatNumber(summary.tokens.input)}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Input Tokens</div>
          </div>
          <div>
            <div style={{ fontWeight: 700 }}>{formatNumber(summary.tokens.output)}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Output Tokens</div>
          </div>
          <div>
            <div style={{ fontWeight: 700 }}>{formatNumber(summary.tokens.cacheRead)}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Cache Read</div>
          </div>
          <div>
            <div style={{ fontWeight: 700 }}>{formatNumber(summary.tokens.cacheCreation)}</div>
            <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>Cache Creation</div>
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <div style={{ fontWeight: 700 }}>{summary.requests.total.toLocaleString()} requests</div>
          <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-xs)' }}>
            {summary.requests.successful.toLocaleString()} successful · {summary.requests.failed.toLocaleString()} failed
          </div>
        </div>
        <Link to={ADMIN_ROUTES.aiUsage}>
          <Button size="sm" variant="secondary">
            View full usage →
          </Button>
        </Link>
      </div>

      {!summary.sync.providerReconciliationAvailable && (
        <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>Provider-level reconciliation unavailable for this API credential.</p>
      )}
    </Card>
  );
}

function AiProviderTab() {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-4)' }}>
      <AiProviderCard config={ANTHROPIC_CARD_CONFIG} />
      <AnthropicUsageSummaryCard />
      <AiProviderCard config={SARVAM_CARD_CONFIG} />
      <AiProviderCard config={ELEVENLABS_CARD_CONFIG} />
      <AiProviderCard config={GROQ_CARD_CONFIG} />
    </div>
  );
}

// Gmail's own Google OAuth app — the ONE platform-wide credential pair every
// organization's Gmail mailbox connections authorize against (see
// gmail.service.ts's resolveAppCredentials and this tab's own backend,
// admin-integrations.controller.ts's gmail/app-credentials routes). Not an
// AiProviderCard (that component is built for exactly one apiKey field;
// this needs a Client ID + Client Secret pair, Google's actual OAuth app
// shape) but same visual language/card chrome, same "never shown again
// once saved" secret-masking convention. An ordinary customer user never
// reaches this — only a platform admin, via this Admin-haive page.
function GmailOAuthTab() {
  const [status, setStatus] = useState<{ configured: boolean; clientId?: string } | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saving, setSaving] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getGmailAppCredentialsStatus()
      .then(setStatus)
      .catch((error) => {
        setStatus('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const openModal = () => {
    setClientId('');
    setClientSecret('');
    setModalOpen(true);
  };

  const save = async () => {
    if (clientId.trim().length < 10 || clientSecret.trim().length < 10) {
      toast.error('Enter both the Client ID and Client Secret.');
      return;
    }
    setSaving(true);
    try {
      await adminIntegrationsService.saveGmailAppCredentials({ clientId: clientId.trim(), clientSecret: clientSecret.trim() });
      toast.success('Gmail OAuth app saved — every organization can now connect Gmail.');
      setModalOpen(false);
      setClientSecret('');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const configured = status !== 'loading' && status !== 'error' && status.configured;

  return (
    <div style={{ maxWidth: 420 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            <img src="/integrations/gmail.svg" alt="" />
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>Gmail OAuth App</div>
            <div className={integrationsStyles.cardCategory}>Google Cloud</div>
          </div>
          {status === 'loading' && <Badge variant="neutral">Checking...</Badge>}
          {status === 'error' && <Badge variant="danger" dot>Error</Badge>}
          {status !== 'loading' && status !== 'error' && (
            <Badge variant={configured ? 'success' : 'neutral'} dot>
              {configured ? 'Configured' : 'Not configured'}
            </Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>
          The one Google Cloud OAuth app every organization's Gmail mailbox connections authorize against. Without this
          configured, "Connect Gmail" on the customer Settings → Integrations page tells users to contact an administrator
          instead of attempting to connect.
        </p>
        {/* status !== 'loading'/'error' is redundant here (TS 4.4's aliased-
            condition narrowing already proves it from `configured` alone,
            which is why the now-removed explicit checks tripped TS2367 — a
            true/false-literal comparison against a type status can no
            longer be at this point) but was otherwise harmless until a
            TypeScript upgrade turned it into a hard error. */}
        {configured && (
          <div className={integrationsStyles.keyPreview}>Client ID: {status.clientId}</div>
        )}
        <div className={integrationsStyles.cardFooter}>
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured ? 'Replace Credentials' : 'Connect'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Gmail OAuth App"
        description="From Google Cloud Console → APIs & Services → Credentials, a Web Application OAuth client with the Gmail API enabled. The Client Secret is encrypted at rest and never shown again after saving."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoFocus />
          <Input label="Client Secret" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} leftIcon={<FiKey />} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// Zoho Mail's own Zoho API Console app — same card/modal shape as GmailOAuthTab. One platform-wide Client ID/Secret
// every organization's Zoho mailboxes authorize against (stored encrypted in integration_credentials, never .env).
// The region only picks where the authorize redirect starts: each mailbox's real data centre is learned at sign-in.
// The saved secret is never sent back; leaving the field blank on a later save keeps it.
export function ZohoMailOAuthTab() {
  const [status, setStatus] = useState<ZohoMailAppCredentialsStatus | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [region, setRegion] = useState('us');
  const [redirectUri, setRedirectUri] = useState('');
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getZohoMailAppCredentialsStatus()
      .then(setStatus)
      .catch((error) => {
        setStatus('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const current = status !== 'loading' && status !== 'error' ? status : undefined;
  const configured = !!current?.configured;

  const openModal = () => {
    setClientId(current?.clientId ?? '');
    setClientSecret('');
    setRegion(current?.region ?? 'us');
    setRedirectUri(current?.redirectUri ?? '');
    setModalOpen(true);
  };

  const save = async () => {
    if (clientId.trim().length < 10) {
      toast.error('Enter the Client ID.');
      return;
    }
    if (!configured && clientSecret.trim().length < 10) {
      toast.error('Enter the Client Secret.');
      return;
    }
    setSaving(true);
    try {
      const saved = await adminIntegrationsService.saveZohoMailAppCredentials({
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        region,
        redirectUri: redirectUri.trim(),
      });
      setStatus(saved);
      toast.success('Zoho Mail OAuth app saved.');
      setModalOpen(false);
      setClientSecret('');
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    setToggling(true);
    try {
      setStatus(await adminIntegrationsService.setZohoMailEnabled(enabled));
      toast.success(enabled ? 'Zoho Mail turned on for every organization.' : 'Zoho Mail turned off. Connected mailboxes are kept.');
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setToggling(false);
    }
  };

  return (
    <div style={{ maxWidth: 420 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            <img src="/integrations/zoho.svg" alt="" />
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>Zoho Mail OAuth App</div>
            <div className={integrationsStyles.cardCategory}>Zoho API Console</div>
          </div>
          {status === 'loading' && <Badge variant="neutral">Checking...</Badge>}
          {status === 'error' && <Badge variant="danger" dot>Error</Badge>}
          {current && (
            <Badge variant={configured && current.enabled ? 'success' : 'neutral'} dot>
              {!configured ? 'Not configured' : current.enabled ? 'Enabled' : 'Disabled'}
            </Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>
          The one Zoho API Console app every organization's Zoho Mail connections authorize against. Each person signs in
          to their own Zoho account; HaiVE finds their data centre (India, US, Europe and others) automatically.
        </p>
        {current && configured && (
          <>
            <div className={integrationsStyles.keyPreview}>Client ID: {current.clientId}</div>
            <div className={integrationsStyles.keyPreview}>Client Secret: {current.clientSecretMasked}</div>
            <div className={integrationsStyles.keyPreview}>Redirect URI: {current.redirectUri || 'PUBLIC_API_BASE_URL + /integrations/zoho/callback'}</div>
            <Switch
              checked={current.enabled}
              onChange={toggleEnabled}
              disabled={toggling}
              label="Enable Zoho Mail"
              description="Off hides Connect for everyone; mailboxes already connected are kept."
            />
          </>
        )}
        <div className={integrationsStyles.cardFooter}>
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured ? 'Replace Credentials' : 'Connect'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Zoho Mail OAuth App"
        description="From the Zoho API Console (api-console.zoho.com), a Server-based Application. Add the redirect URI below to the app. The Client Secret is encrypted at rest and never shown again."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoFocus />
          <Input
            label="Client Secret"
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            leftIcon={<FiKey />}
            hint={configured ? 'Leave blank to keep the saved secret.' : undefined}
          />
          <label style={{ fontSize: 'var(--text-sm)', display: 'flex', flexDirection: 'column', gap: 4 }}>
            Data centre the app is registered in
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              style={{ padding: 'var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}
            >
              {(current?.regions ?? [{ key: 'us', label: 'United States (.com)' }]).map((r) => (
                <option key={r.key} value={r.key}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <Input
            label="Redirect URI (optional)"
            value={redirectUri}
            onChange={(e) => setRedirectUri(e.target.value)}
            placeholder="https://api.your-domain.com/integrations/zoho/callback"
            hint="Leave blank to use the backend's public address. It must match the URI registered in the Zoho API Console."
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// Outlook / OneDrive's Azure App Registration — same shape as GmailOAuthTab
// above (one platform-wide Client ID/Secret pair every organization's Outlook
// mailbox and OneDrive connections authorize against). This is the ONLY place
// it is set: the backend and AI service read it from the database, never .env.
function OutlookOAuthTab() {
  const [status, setStatus] = useState<OutlookAppCredentialsStatus | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [adminConsentRedirectUri, setAdminConsentRedirectUri] = useState('');
  const [saving, setSaving] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getOutlookAppCredentialsStatus()
      .then(setStatus)
      .catch((error) => {
        setStatus('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const openModal = () => {
    const current = status !== 'loading' && status !== 'error' ? status : undefined;
    // Pre-fill a valid saved ID (only the secret must be re-entered); never pre-fill
    // an invalid one, which is usually the secret pasted into the wrong field.
    setClientId(current?.clientIdValid ? (current.clientId ?? '') : '');
    setClientSecret('');
    setRedirectUri(current?.redirectUri ?? '');
    setAdminConsentRedirectUri(current?.adminConsentRedirectUri ?? '');
    setModalOpen(true);
  };

  const save = async () => {
    if (clientId.trim().length < 10 || clientSecret.trim().length < 10) {
      toast.error('Enter both the Application (Client) ID and Client Secret.');
      return;
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId.trim())) {
      toast.error('Application (Client) ID must be a GUID (Azure → App registrations → Overview). The secret goes in the Client Secret field.');
      return;
    }
    setSaving(true);
    try {
      const defaults = status !== 'loading' && status !== 'error' ? status.defaults : undefined;
      // Send a return address only when it differs from the backend's default, so
      // the default keeps following the backend's own configuration.
      const custom = (value: string, fallback?: string) => (value.trim() && value.trim() !== fallback ? value.trim() : undefined);
      await adminIntegrationsService.saveOutlookAppCredentials({
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
        redirectUri: custom(redirectUri, defaults?.redirectUri),
        adminConsentRedirectUri: custom(adminConsentRedirectUri, defaults?.adminConsentRedirectUri),
      });
      toast.success('Microsoft app saved — every organization can now connect Outlook and OneDrive.');
      setModalOpen(false);
      setClientSecret('');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const configured = status !== 'loading' && status !== 'error' && status.configured;
  const invalidClientId = configured && status.clientIdValid === false;

  return (
    <div style={{ maxWidth: 420 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            <img src="/integrations/outlook.svg" alt="" />
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>Outlook OAuth App</div>
            <div className={integrationsStyles.cardCategory}>Azure App Registration</div>
          </div>
          {status === 'loading' && <Badge variant="neutral">Checking...</Badge>}
          {status === 'error' && <Badge variant="danger" dot>Error</Badge>}
          {status !== 'loading' && status !== 'error' && (
            <Badge variant={invalidClientId ? 'danger' : configured ? 'success' : 'neutral'} dot>
              {invalidClientId ? 'Invalid Client ID' : configured ? 'Configured' : 'Not configured'}
            </Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>
          The one Azure App Registration every organization's Outlook mailbox and OneDrive connections authorize
          against. It is read only from here (not from environment variables). Until it is configured, "Connect
          Outlook" on Settings → Integrations tells users to contact an administrator.
        </p>
        {invalidClientId && (
          <p className={integrationsStyles.cardDescription} style={{ color: 'var(--color-danger, #c0392b)' }}>
            The saved Client ID is not a GUID — it looks like the client secret Value was entered there, so Microsoft
            answers "AADSTS700016: application not found". Click Replace Credentials and enter the Application (client)
            ID from the app's Overview page.
          </p>
        )}
        {/* status !== 'loading'/'error' is redundant here (TS 4.4's aliased-
            condition narrowing already proves it from `configured` alone,
            which is why the now-removed explicit checks tripped TS2367 — a
            true/false-literal comparison against a type status can no
            longer be at this point) but was otherwise harmless until a
            TypeScript upgrade turned it into a hard error. */}
        {configured && !invalidClientId && (
          <div className={integrationsStyles.keyPreview}>Client ID: {status.clientId}</div>
        )}
        {configured && status.redirectUri && (
          <div className={integrationsStyles.keyPreview}>Redirect URI: {status.redirectUri}</div>
        )}
        <div className={integrationsStyles.cardFooter}>
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured ? 'Replace Credentials' : 'Connect'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Outlook OAuth App"
        description="From the Azure Portal → App registrations → your app → Certificates & secrets, create a new client secret and copy its Value (not the Secret ID) immediately — Azure only shows it once. The secret is encrypted at rest and never shown again after saving here."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Application (Client) ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoFocus />
          <Input label="Client Secret Value" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} leftIcon={<FiKey />} />
          <Input
            label="Redirect URI (add it in Azure → Authentication)"
            value={redirectUri}
            onChange={(e) => setRedirectUri(e.target.value)}
          />
          <Input
            label="Admin consent Redirect URI (add it in Azure → Authentication)"
            value={adminConsentRedirectUri}
            onChange={(e) => setAdminConsentRedirectUri(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// Xero's own developer-portal app — same shape as GmailOAuthTab above (one
// platform-wide Client ID/Secret pair every organization's Xero connection
// authorizes against), copied rather than generalized into a shared
// component since the two differ slightly in copy/icon and there are only
// two of them so far.
function XeroOAuthTab() {
  const [status, setStatus] = useState<{ configured: boolean; clientId?: string } | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saving, setSaving] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getXeroAppCredentialsStatus()
      .then(setStatus)
      .catch((error) => {
        setStatus('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const openModal = () => {
    setClientId('');
    setClientSecret('');
    setModalOpen(true);
  };

  const save = async () => {
    if (clientId.trim().length < 10 || clientSecret.trim().length < 10) {
      toast.error('Enter both the Client ID and Client Secret.');
      return;
    }
    setSaving(true);
    try {
      await adminIntegrationsService.saveXeroAppCredentials({ clientId: clientId.trim(), clientSecret: clientSecret.trim() });
      toast.success('Xero OAuth app saved — every organization can now connect Xero.');
      setModalOpen(false);
      setClientSecret('');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const configured = status !== 'loading' && status !== 'error' && status.configured;

  return (
    <div style={{ maxWidth: 420 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            <img src="/integrations/xero.svg" alt="" />
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>Xero OAuth App</div>
            <div className={integrationsStyles.cardCategory}>Xero Developer Portal</div>
          </div>
          {status === 'loading' && <Badge variant="neutral">Checking...</Badge>}
          {status === 'error' && <Badge variant="danger" dot>Error</Badge>}
          {status !== 'loading' && status !== 'error' && (
            <Badge variant={configured ? 'success' : 'neutral'} dot>
              {configured ? 'Configured' : 'Not configured'}
            </Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>
          The one Xero Developer app every organization's Accounting → Xero connection authorizes against. Without this
          configured, "Connect" on the customer Settings → Integrations page tells users to contact an administrator
          instead of attempting to connect.
        </p>
        {/* status !== 'loading'/'error' is redundant here (TS 4.4's aliased-
            condition narrowing already proves it from `configured` alone,
            which is why the now-removed explicit checks tripped TS2367 — a
            true/false-literal comparison against a type status can no
            longer be at this point) but was otherwise harmless until a
            TypeScript upgrade turned it into a hard error. */}
        {configured && (
          <div className={integrationsStyles.keyPreview}>Client ID: {status.clientId}</div>
        )}
        <div className={integrationsStyles.cardFooter}>
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured ? 'Replace Credentials' : 'Connect'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Xero OAuth App"
        description="From the Xero Developer Portal (developer.xero.com) → My Apps, a Web app OAuth client with the Accounting API scopes enabled. The Client Secret is encrypted at rest and never shown again after saving."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoFocus />
          <Input label="Client Secret" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} leftIcon={<FiKey />} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// MYOB's own developer-portal app — same platform-wide shape as
// XeroOAuthTab above. This is only the OAuth client Haive registers once
// with MYOB; it's unrelated to the company-file username/password every
// organization enters for itself after connecting (see myob.service.ts's
// saveCompanyFileCredentials — that pair is per-organization and never
// touches this platform-wide one).
function MyobOAuthTab() {
  const [status, setStatus] = useState<{ configured: boolean; clientId?: string } | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saving, setSaving] = useState(false);

  const load = () => {
    adminIntegrationsService
      .getMyobAppCredentialsStatus()
      .then(setStatus)
      .catch((error) => {
        setStatus('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const openModal = () => {
    setClientId('');
    setClientSecret('');
    setModalOpen(true);
  };

  const save = async () => {
    if (clientId.trim().length < 10 || clientSecret.trim().length < 10) {
      toast.error('Enter both the Client ID and Client Secret.');
      return;
    }
    setSaving(true);
    try {
      await adminIntegrationsService.saveMyobAppCredentials({ clientId: clientId.trim(), clientSecret: clientSecret.trim() });
      toast.success('MYOB OAuth app saved — every organization can now connect MYOB.');
      setModalOpen(false);
      setClientSecret('');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const configured = status !== 'loading' && status !== 'error' && status.configured;

  return (
    <div style={{ maxWidth: 420 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <span className={integrationsStyles.logoTile}>
            <img src="/integrations/myob.svg" alt="" />
          </span>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>MYOB OAuth App</div>
            <div className={integrationsStyles.cardCategory}>MYOB Developer Portal</div>
          </div>
          {status === 'loading' && <Badge variant="neutral">Checking...</Badge>}
          {status === 'error' && <Badge variant="danger" dot>Error</Badge>}
          {status !== 'loading' && status !== 'error' && (
            <Badge variant={configured ? 'success' : 'neutral'} dot>
              {configured ? 'Configured' : 'Not configured'}
            </Badge>
          )}
        </div>
        <p className={integrationsStyles.cardDescription}>
          The one MYOB Developer app every organization's Accounting → MYOB connection authorizes against. Without this
          configured, "Connect" on the customer Settings → Integrations page tells users to contact an administrator
          instead of attempting to connect.
        </p>
        {/* status !== 'loading'/'error' is redundant here (TS 4.4's aliased-
            condition narrowing already proves it from `configured` alone,
            which is why the now-removed explicit checks tripped TS2367 — a
            true/false-literal comparison against a type status can no
            longer be at this point) but was otherwise harmless until a
            TypeScript upgrade turned it into a hard error. */}
        {configured && (
          <div className={integrationsStyles.keyPreview}>Client ID: {status.clientId}</div>
        )}
        <div className={integrationsStyles.cardFooter}>
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured ? 'Replace Credentials' : 'Connect'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="MYOB OAuth App"
        description="From the MYOB Developer Portal (developer.myob.com) → My Apps, a client registered for the AccountRight API. Redirect URI must be https:// per MYOB's own requirement. The Client Secret is encrypted at rest and never shown again after saving."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoFocus />
          <Input label="Client Secret" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} leftIcon={<FiKey />} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

const emptyProviderPricingForm: CreateProviderPricingPayload & { marginMode: 'global' | 'override' } = {
  provider: '',
  model: '',
  inputCostPerMTokUsd: 0,
  outputCostPerMTokUsd: 0,
  marginOverridePct: undefined,
  marginMode: 'global',
};

// Admin control over the ProviderPricing registry (section 9/15B) —
// ReservationService.settle() reads this per (provider, model) at every
// settlement; "Add Rate" always creates a NEW versioned row (never edits an
// existing one), so a rate/margin change only ever affects usage settled
// AFTER it, never rewriting how a past transaction was already priced. See
// billing-admin-provider-pricing.service.ts's own doc comment.
function ProviderPricingTab() {
  const [rows, setRows] = useState<ProviderPricingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState(emptyProviderPricingForm);
  const [submitting, setSubmitting] = useState(false);

  const load = () => {
    setLoading(true);
    billingProviderPricingAdminService
      .list()
      .then(setRows)
      .catch((error) => toast.error(extractErrorMessage(error)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const activeRows = rows.filter((r) => !r.effectiveTo);
  const historyRows = rows.filter((r) => r.effectiveTo);

  const submit = async () => {
    if (!form.provider.trim() || !(form.inputCostPerMTokUsd >= 0) || !(form.outputCostPerMTokUsd >= 0)) {
      toast.error('Provider, input cost, and output cost are required.');
      return;
    }
    setSubmitting(true);
    try {
      await billingProviderPricingAdminService.create({
        provider: form.provider.trim(),
        model: form.model?.trim() || undefined,
        inputCostPerMTokUsd: form.inputCostPerMTokUsd,
        outputCostPerMTokUsd: form.outputCostPerMTokUsd,
        marginOverridePct: form.marginMode === 'override' ? form.marginOverridePct : undefined,
      });
      toast.success('Rate saved — takes effect for usage settled from now on.');
      setModalOpen(false);
      setForm(emptyProviderPricingForm);
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SectionCard
      title="Provider / Model Pricing"
      action={
        <Button size="sm" leftIcon={<FiPlus size={12} />} onClick={() => setModalOpen(true)}>
          Add Rate
        </Button>
      }
    >
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)', margin: '0 0 var(--space-4)' }}>
        The source of truth ReservationService.settle() reads at every AI usage settlement. Adding a rate never edits or deletes
        an existing one — it creates a new version effective from now, so past settled transactions are never recalculated.
        Leave the margin as "Use Global" to follow the Target Gross Margin set on the AI Provider tab.
      </p>
      <div className={shared.tableWrap}>
        <table className={shared.table}>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Model</th>
              <th>Input $/MTok</th>
              <th>Output $/MTok</th>
              <th>Margin</th>
              <th>Effective From</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={6}>
                  <Skeleton height={20} />
                </td>
              </tr>
            )}
            {!loading && activeRows.length === 0 && (
              <tr>
                <td colSpan={6} className={shared.emptyState}>
                  No provider pricing configured yet.
                </td>
              </tr>
            )}
            {!loading &&
              activeRows.map((r) => (
                <tr key={r._id}>
                  <td className={shared.mono}>{statusLabel(r.provider)}</td>
                  <td className={shared.mono}>{r.model}</td>
                  <td>${r.inputCostPerMTokUsd}</td>
                  <td>${r.outputCostPerMTokUsd}</td>
                  <td>{r.marginOverridePct !== undefined ? <Badge variant="accent">{r.marginOverridePct}%</Badge> : <Badge variant="neutral">Use Global</Badge>}</td>
                  <td>{formatFullDate(r.effectiveFrom)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      {historyRows.length > 0 && (
        <details style={{ marginTop: 'var(--space-4)' }}>
          <summary style={{ cursor: 'pointer', fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)' }}>
            {historyRows.length} historical rate{historyRows.length === 1 ? '' : 's'} (superseded, kept for past-transaction accuracy)
          </summary>
          <div className={shared.tableWrap} style={{ marginTop: 'var(--space-3)' }}>
            <table className={shared.table}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Model</th>
                  <th>Input $/MTok</th>
                  <th>Output $/MTok</th>
                  <th>Margin</th>
                  <th>Effective From</th>
                  <th>Effective To</th>
                </tr>
              </thead>
              <tbody>
                {historyRows.map((r) => (
                  <tr key={r._id}>
                    <td className={shared.mono}>{statusLabel(r.provider)}</td>
                    <td className={shared.mono}>{r.model}</td>
                    <td>${r.inputCostPerMTokUsd}</td>
                    <td>${r.outputCostPerMTokUsd}</td>
                    <td>{r.marginOverridePct !== undefined ? `${r.marginOverridePct}%` : 'Use Global'}</td>
                    <td>{formatFullDate(r.effectiveFrom)}</td>
                    <td>{r.effectiveTo ? formatFullDate(r.effectiveTo) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Add Provider Pricing Rate">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Provider" placeholder="anthropic" value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })} />
          <Input
            label="Model (optional — blank means provider-wide default, '*')"
            placeholder="claude-sonnet-4-6"
            value={form.model ?? ''}
            onChange={(e) => setForm({ ...form, model: e.target.value })}
          />
          <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
            <Input
              label="Input cost ($ per million tokens)"
              type="number"
              min={0}
              step="0.01"
              value={form.inputCostPerMTokUsd}
              onChange={(e) => setForm({ ...form, inputCostPerMTokUsd: Number.parseFloat(e.target.value) || 0 })}
            />
            <Input
              label="Output cost ($ per million tokens)"
              type="number"
              min={0}
              step="0.01"
              value={form.outputCostPerMTokUsd}
              onChange={(e) => setForm({ ...form, outputCostPerMTokUsd: Number.parseFloat(e.target.value) || 0 })}
            />
          </div>
          <label className={shared.mono} style={{ fontSize: 'var(--text-sm)', fontFamily: 'inherit', display: 'flex', flexDirection: 'column', gap: 4 }}>
            Margin
            <select
              value={form.marginMode}
              onChange={(e) => setForm({ ...form, marginMode: e.target.value as 'global' | 'override' })}
              style={{ padding: 'var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}
            >
              <option value="global">Use Global</option>
              <option value="override">Override</option>
            </select>
          </label>
          {form.marginMode === 'override' && (
            <Input
              label="Margin override (%)"
              type="number"
              min={0}
              max={99.99}
              step="0.01"
              value={form.marginOverridePct ?? ''}
              onChange={(e) => setForm({ ...form, marginOverridePct: e.target.value ? Number.parseFloat(e.target.value) : undefined })}
            />
          )}
          <Button fullWidth loading={submitting} onClick={submit}>
            Save Rate
          </Button>
        </div>
      </Modal>
    </SectionCard>
  );
}

// Langfuse observability — modeled on GmailOAuthTab's Card/Modal structure
// (same integrationsStyles chrome) plus AiProviderCard's Test Connection/
// verified-state interaction, but with Langfuse's own richer field set (two
// credential fields, base URL, environment, sampling rate, capture-
// input-output), which neither existing tab shape has alone.
function LangfuseConfigTab() {
  const [config, setConfig] = useState<LangfuseConfigStatus | 'loading' | 'error'>('loading');
  const [modalOpen, setModalOpen] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('https://cloud.langfuse.com');
  const [environment, setEnvironment] = useState<'development' | 'staging' | 'production'>('production');
  const [samplingRate, setSamplingRate] = useState(100);
  const [captureInputOutput, setCaptureInputOutput] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [togglingEnabled, setTogglingEnabled] = useState(false);

  const load = () => {
    langfuseService
      .getConfig()
      .then((status) => {
        setConfig(status);
        setBaseUrl(status.baseUrl);
        setEnvironment(status.environment);
        setSamplingRate(status.samplingRate);
        setCaptureInputOutput(status.captureInputOutput);
      })
      .catch((error) => {
        setConfig('error');
        toast.error(extractErrorMessage(error));
      });
  };

  useEffect(load, []);

  const configured = config !== 'loading' && config !== 'error';

  const openModal = () => {
    setPublicKey('');
    setSecretKey('');
    if (configured) {
      setBaseUrl(config.baseUrl);
      setEnvironment(config.environment);
      setSamplingRate(config.samplingRate);
      setCaptureInputOutput(config.captureInputOutput);
    }
    setModalOpen(true);
  };

  const save = async () => {
    // First-time setup needs both keys; a later edit (rotating only the
    // secret, or just changing sampling rate) can omit either — saveConfig
    // keeps whatever isn't sent, same "don't accidentally clear" rule
    // GmailOAuthTab's own backend counterpart follows for client secrets.
    if (!configured && (publicKey.trim().length < 1 || secretKey.trim().length < 1)) {
      toast.error('Enter both the Public Key and Secret Key.');
      return;
    }
    setSaving(true);
    try {
      await langfuseService.saveConfig({
        ...(publicKey.trim() ? { publicKey: publicKey.trim() } : {}),
        ...(secretKey.trim() ? { secretKey: secretKey.trim() } : {}),
        baseUrl: baseUrl.trim(),
        environment,
        samplingRate,
        captureInputOutput,
      });
      toast.success('Langfuse configuration saved.');
      setModalOpen(false);
      setPublicKey('');
      setSecretKey('');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const result = await langfuseService.testConnection();
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  const toggleEnabled = async (next: boolean) => {
    setTogglingEnabled(true);
    try {
      await langfuseService.setEnabled(next);
      toast.success(next ? 'Langfuse enabled.' : 'Langfuse disabled.');
      load();
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setTogglingEnabled(false);
    }
  };

  const badge = () => {
    if (config === 'loading') return <Badge variant="neutral">Checking...</Badge>;
    if (config === 'error') return <Badge variant="danger" dot>Error</Badge>;
    if (config.connectionStatus === 'connected') return <Badge variant="success" dot>Connected</Badge>;
    if (config.connectionStatus === 'error') return <Badge variant="danger" dot>Connection error</Badge>;
    return <Badge variant="neutral" dot>{config.secretConfigured ? 'Not tested' : 'Not configured'}</Badge>;
  };

  return (
    <div style={{ maxWidth: 440 }}>
      <Card className={integrationsStyles.card}>
        <div className={integrationsStyles.cardHeader}>
          <div className={integrationsStyles.cardTitleRow}>
            <div className={integrationsStyles.cardName}>Langfuse — AI Observability &amp; Monitoring</div>
            <div className={integrationsStyles.cardCategory}>Observability</div>
          </div>
          {badge()}
        </div>
        <p className={integrationsStyles.cardDescription}>
          Monitor AI model executions, agent workflows, LLM token usage, latency, errors, tool calls and AI execution costs
          across Haive.
        </p>
        {configured && (
          <>
            <div className={integrationsStyles.keyPreview}>
              Public Key: {config.publicKeyMasked ?? '—'}
              <br />
              Secret Key: {config.secretConfigured ? '••••••••••••' : 'Not set'}
              <br />
              Base URL: {config.baseUrl}
              <br />
              Last tested: {config.lastTestedAt ? formatFullDate(config.lastTestedAt) : 'Never'}
              <br />
              Last successful trace: {config.lastSuccessfulTraceAt ? formatFullDate(config.lastSuccessfulTraceAt) : 'None yet'}
              {config.errorMessage && (
                <>
                  <br />
                  <span style={{ color: 'var(--color-danger)' }}>Error: {config.errorMessage}</span>
                </>
              )}
            </div>
            <Switch
              checked={config.enabled}
              onChange={toggleEnabled}
              disabled={togglingEnabled || !config.secretConfigured}
              label="Enable Langfuse"
              description={!config.secretConfigured ? 'Save a key pair before enabling.' : undefined}
            />
          </>
        )}
        <div className={integrationsStyles.cardFooter}>
          {configured && config.secretConfigured && (
            <Button size="sm" variant="outline" loading={testing} onClick={test}>
              Test Connection
            </Button>
          )}
          <Button size="sm" leftIcon={<FiKey />} onClick={openModal}>
            {configured && config.secretConfigured ? 'Edit Configuration' : 'Save Configuration'}
          </Button>
        </div>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Langfuse Configuration"
        description="From your Langfuse project's Settings → API Keys. The Secret Key is encrypted at rest and never shown again after saving — leave it blank to keep the one already on file."
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input label="Public Key" value={publicKey} onChange={(e) => setPublicKey(e.target.value)} autoFocus />
          <Input
            label="Secret Key"
            type="password"
            placeholder={configured && config.secretConfigured ? 'Leave blank to keep the current key' : ''}
            value={secretKey}
            onChange={(e) => setSecretKey(e.target.value)}
            leftIcon={<FiKey />}
          />
          <Input label="Base URL" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          <label className={shared.mono} style={{ fontSize: 'var(--text-sm)', fontFamily: 'inherit', display: 'flex', flexDirection: 'column', gap: 4 }}>
            Environment
            <select
              value={environment}
              onChange={(e) => setEnvironment(e.target.value as 'development' | 'staging' | 'production')}
              style={{ padding: 'var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}
            >
              <option value="development">Development</option>
              <option value="staging">Staging</option>
              <option value="production">Production</option>
            </select>
          </label>
          <Input
            label="Sampling Rate (%)"
            type="number"
            min={0}
            max={100}
            value={samplingRate}
            onChange={(e) => setSamplingRate(Math.min(100, Math.max(0, Number.parseInt(e.target.value, 10) || 0)))}
          />
          <Switch
            checked={captureInputOutput}
            onChange={setCaptureInputOutput}
            label="Trace Input/Output"
            description="Record prompt/response content on each trace, with sensitive-data masking applied before recording."
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export function AdminSettingsPage() {
  const [tab, setTab] = useState<TabId>('company');

  return (
    <div className={shared.page}>
      <div className={shared.headerRow}>
        <div>
          <h1 className={shared.pageTitle}>Settings</h1>
          <p className={shared.pageSubtitle}>
            Company/invoice identity, tax configuration, the org-scoped wallet migration tool, and the platform's AI provider.
          </p>
        </div>
      </div>

      <div className={shared.tabsBar}>
        <Tabs items={TABS} activeId={tab} onChange={(id) => setTab(id as TabId)} />
      </div>

      {tab === 'company' && <CompanySettingsTab />}
      {tab === 'taxes' && <TaxRatesTab />}
      {tab === 'migration' && <WalletMigrationTab />}
      {tab === 'aiProvider' && <AiProviderTab />}
      {tab === 'providerPricing' && <ProviderPricingTab />}
      {tab === 'providerBudgets' && <ProviderBudgetsTab />}
      {tab === 'gmailOAuth' && <GmailOAuthTab />}
      {tab === 'outlookOAuth' && <OutlookOAuthTab />}
      {tab === 'zohoMailOAuth' && <ZohoMailOAuthTab />}
      {tab === 'xeroOAuth' && <XeroOAuthTab />}
      {tab === 'myobOAuth' && <MyobOAuthTab />}
      {tab === 'metaBusiness' && <MetaBusinessTab />}
      {tab === 'langfuse' && <LangfuseConfigTab />}
    </div>
  );
}
