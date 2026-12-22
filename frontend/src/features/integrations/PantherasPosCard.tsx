import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiClock, FiCreditCard, FiEye, FiGlobe, FiKey, FiLink, FiRefreshCw, FiTrash2 } from 'react-icons/fi';
import { Badge, Button, EmptyState, Input, Modal, Skeleton } from '@/components/ui';
import { formatMoney } from '@/features/customers/format';
import { minorToMajor } from '@/features/customers/gatewayPayments';
import { pantherasPosService, type PantherasPosPayment } from '@/services/pantherasPosService';
import { formatRelativeTime } from '@/utils/date';
import { extractErrorMessage } from '@/utils/errors';
import { IntegrationCard } from './IntegrationCard';

const DEFAULT_ADDRESS = 'https://pos.pantheras.io/api/v1';
const STATUS_KEY = ['pantheras-pos', 'status'];
const PAYMENTS_KEY = ['pantheras-pos', 'payments'];

export function usePantherasPosStatus(enabled = true) {
  return useQuery({
    queryKey: STATUS_KEY,
    queryFn: pantherasPosService.getStatus,
    enabled,
    // The first sync runs after Connect returns: look again until it has finished one way or the other.
    refetchInterval: (query) => {
      const s = query.state.data;
      return s?.connected && !s.lastSyncAt && !s.lastError ? 3_000 : 60_000;
    },
  });
}

const PAYMENT_BADGE: Record<PantherasPosPayment['paymentStatus'], { label: string; variant: 'success' | 'neutral' | 'warning' }> = {
  completed: { label: 'Paid', variant: 'success' },
  refunded: { label: 'Refunded', variant: 'neutral' },
  cancelled: { label: 'Reversed', variant: 'neutral' },
};

const badgeOf = (p: PantherasPosPayment) =>
  p.paymentStatus === 'completed' && p.quotationTotal !== undefined && p.amount < p.quotationTotal ? { label: 'Part paid', variant: 'warning' as const } : PAYMENT_BADGE[p.paymentStatus];

// Payments — Pantheras POS. Connects with the POS's API address and an API key; HaiVE then reads its payments every
// 30 minutes and the AI assistant can look up its quotations. Read-only: nothing is ever written to the POS.
export function PantherasPosCard() {
  const queryClient = useQueryClient();
  const { data: status, isLoading, isError } = usePantherasPosStatus();
  const [connectOpen, setConnectOpen] = useState(false);
  const [paymentsOpen, setPaymentsOpen] = useState(false);
  const connected = !!status?.connected;
  const problem = isError ? 'HaiVE couldn’t check this connection.' : connected ? status?.lastError : undefined;

  const sync = useMutation({
    mutationFn: pantherasPosService.sync,
    onSuccess: (r) =>
      r.failed > 0
        ? toast.error(`Synced, but ${r.failed} of ${r.read} quotations could not be read.`)
        : toast.success(`Pantheras POS synced: ${r.payments} payment${r.payments === 1 ? '' : 's'} in ${r.read} quotation${r.read === 1 ? '' : 's'}`),
    onError: (error) => toast.error(extractErrorMessage(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['pantheras-pos'] }),
  });

  const disconnect = useMutation({
    mutationFn: pantherasPosService.disconnect,
    onSuccess: () => toast.success('Pantheras POS disconnected'),
    onError: (error) => toast.error(extractErrorMessage(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['pantheras-pos'] }),
  });

  return (
    <>
      <IntegrationCard
        logo={<img src="/integrations/pantheras.png" alt="" style={{ objectFit: 'contain', width: '100%', height: '100%' }} />}
        name="Pantheras POS"
        tagline="Point of sale"
        tone={problem ? 'attention' : connected ? 'connected' : 'idle'}
        status={problem ? { label: 'Needs attention', variant: 'danger' } : connected ? { label: 'Connected', variant: 'success' } : undefined}
        description={connected || isError ? undefined : 'Bring the payments taken in your POS into HaiVE, matched to the right customer and quotation.'}
        highlights={connected || isError ? undefined : ['Payments synced every 30 minutes', 'Paid and part-paid quotations', 'Ask the AI assistant about POS quotations']}
        facts={
          connected
            ? [
                ...(status?.businessName ? [{ icon: FiGlobe, text: `${status.businessName}${status.currency ? ` · ${status.currency}` : ''}` }] : []),
                { icon: FiCreditCard, text: `${status?.paymentCount ?? 0} payment${status?.paymentCount === 1 ? '' : 's'}` },
                { icon: FiClock, text: status?.lastSyncAt ? `Last synced ${formatRelativeTime(status.lastSyncAt)}` : problem ? 'Not synced yet' : 'First sync in progress…' },
              ]
            : undefined
        }
        problem={problem}
        actions={
          connected ? (
            <>
              <Button size="sm" leftIcon={<FiEye />} onClick={() => setPaymentsOpen(true)}>
                View Payments
              </Button>
              <Button size="sm" variant="secondary" leftIcon={<FiRefreshCw />} loading={sync.isPending} onClick={() => sync.mutate()}>
                Sync now
              </Button>
              {problem && (
                <Button size="sm" variant="secondary" leftIcon={<FiKey />} onClick={() => setConnectOpen(true)}>
                  Reconnect
                </Button>
              )}
              <Button size="sm" variant="ghost" leftIcon={<FiTrash2 />} loading={disconnect.isPending} onClick={() => disconnect.mutate()}>
                Disconnect
              </Button>
            </>
          ) : (
            <Button size="sm" leftIcon={<FiLink />} loading={isLoading} onClick={() => setConnectOpen(true)}>
              {isError ? 'Reconnect' : 'Connect'}
            </Button>
          )
        }
      />
      {connectOpen && <ConnectModal initialAddress={status?.baseUrl ?? DEFAULT_ADDRESS} onClose={() => setConnectOpen(false)} />}
      {paymentsOpen && <PaymentsModal businessName={status?.businessName} onClose={() => setPaymentsOpen(false)} />}
    </>
  );
}

function ConnectModal({ initialAddress, onClose }: { initialAddress: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [address, setAddress] = useState(initialAddress);
  const [apiKey, setApiKey] = useState('');
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const ready = address.trim().length >= 8 && apiKey.trim().length >= 10;

  const test = useMutation({
    mutationFn: () => pantherasPosService.testConnection(address.trim(), apiKey.trim()),
    onSuccess: setResult,
    onError: (error) => setResult({ ok: false, message: extractErrorMessage(error) }),
  });
  const connect = useMutation({
    mutationFn: () => pantherasPosService.connect(address.trim(), apiKey.trim()),
    onSuccess: (status) => {
      queryClient.setQueryData(STATUS_KEY, status);
      toast.success('Pantheras POS connected. Syncing payments now.');
      onClose();
    },
    onError: (error) => setResult({ ok: false, message: extractErrorMessage(error) }),
  });
  const busy = test.isPending || connect.isPending;

  return (
    <Modal
      open
      onClose={onClose}
      title="Connect Pantheras POS"
      description="Enter the API address and an API key from your Pantheras POS. A read-only key is enough. The key is encrypted and never shown again after saving."
    >
      <form
        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) connect.mutate();
        }}
      >
        <Input
          label="API address"
          value={address}
          onChange={(e) => {
            setAddress(e.target.value);
            setResult(null);
          }}
          leftIcon={<FiGlobe />}
          autoComplete="off"
        />
        <Input
          label="API key"
          type="password"
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value);
            setResult(null);
          }}
          leftIcon={<FiKey />}
          autoComplete="new-password"
          autoFocus
        />
        {result && (
          <p role="status" style={{ margin: 0, fontSize: 'var(--text-sm)', color: result.ok ? 'var(--color-success)' : 'var(--color-danger)' }}>
            {result.ok ? '✓ ' : ''}
            {result.message}
          </p>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="secondary" loading={test.isPending} disabled={!ready || busy} onClick={() => test.mutate()}>
            Test Connection
          </Button>
          <Button type="submit" loading={connect.isPending} disabled={!ready || busy}>
            Connect
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const cell = { padding: 'var(--space-2)' };

function PaymentsModal({ businessName, onClose }: { businessName?: string; onClose: () => void }) {
  const { data: payments, isLoading, isError } = useQuery({ queryKey: PAYMENTS_KEY, queryFn: pantherasPosService.listPayments });
  return (
    <Modal open onClose={onClose} title="Pantheras POS payments" description={businessName ? `Latest payments for ${businessName}` : 'Latest payments'} maxWidth={760}>
      {isLoading && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
          <Skeleton height={40} />
          <Skeleton height={40} />
          <Skeleton height={40} />
        </div>
      )}
      {isError && <EmptyState title="Couldn't load payments" description="Something went wrong. Close this and try again." />}
      {payments?.length === 0 && <EmptyState title="No payments yet" description="Quotations show up here once the POS has received money for them." />}
      {!!payments?.length && (
        <div style={{ overflow: 'auto', maxHeight: '65vh' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-sm)' }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--color-text-secondary)' }}>
                <th style={cell}>Date</th>
                <th style={cell}>Quotation</th>
                <th style={cell}>Customer</th>
                <th style={cell}>Method</th>
                <th style={cell}>Received</th>
                <th style={cell}>Status</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <tr key={p.providerPaymentId} style={{ borderTop: '1px solid var(--color-border)' }}>
                  <td style={cell}>{new Date(p.paymentDate).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
                  <td style={cell}>{p.quotationNumber}</td>
                  <td style={cell}>{p.customerName ?? '—'}</td>
                  <td style={cell}>{p.paymentMethodType ?? '—'}</td>
                  <td style={{ ...cell, fontVariantNumeric: 'tabular-nums' }}>{formatMoney(minorToMajor(p.amount, p.currency), p.currency)}</td>
                  <td style={cell}>
                    <Badge variant={badgeOf(p).variant}>{badgeOf(p).label}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
