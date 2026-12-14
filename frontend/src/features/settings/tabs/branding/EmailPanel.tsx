import { useEffect, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { FiAlertTriangle, FiCode, FiEye, FiKey, FiMail, FiMonitor, FiRefreshCw, FiSmartphone, FiUserPlus, FiBell } from 'react-icons/fi';
import { Input, Spinner, Switch } from '@/components/ui';
import { brandingError } from '@/services/brandingService';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type { BrandingCapabilities, BrandingConfig, EmailPreview } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote, TextArea } from './shared';
import { Segmented } from './ThemeEditor';
import styles from './Studio.module.css';

type Template = EmailPreview['template'];

const TEMPLATES: { value: Template; label: string; icon: ReactNode; about: string }[] = [
  { value: 'invitation', label: 'Invitation', icon: <FiUserPlus />, about: 'Sent when someone is invited to the workspace.' },
  { value: 'notification', label: 'Notification', icon: <FiBell />, about: 'Reports, reminders and alerts.' },
  { value: 'password_reset', label: 'Password reset', icon: <FiKey />, about: 'The one-time code to reset a password.' },
];

/** The value after it has stopped changing for `delay` ms. */
function useDebounced<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return settled;
}

// Email branding is part of the branding draft (saved and published with it). The
// preview runs the exact templates the mail service sends. While there are unsaved
// edits it renders them as typed (nothing is saved or sent); otherwise the saved draft.
export function EmailPanel({
  draft,
  caps,
  canEdit,
  revision,
  dirty,
  onChange,
}: {
  draft: BrandingConfig;
  caps: BrandingCapabilities;
  canEdit: boolean;
  revision: number;
  dirty: boolean;
  onChange: (next: BrandingConfig) => void;
}) {
  const api = useBrandingApi();
  const [template, setTemplate] = useState<Template>('invitation');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [format, setFormat] = useState<'html' | 'text'>('html');
  const email = draft.email;
  const setEmail = (patch: Partial<BrandingConfig['email']>) => onChange({ ...draft, email: { ...email, ...patch } });

  // Unsaved edits are previewed once typing pauses; people who can only view see the saved draft.
  const live = dirty && canEdit;
  const settled = useDebounced(live ? draft : null, 450);
  const settledKey = settled ? JSON.stringify(settled) : `rev:${revision}`;
  const preview = useQuery({
    queryKey: [api.queryRoot, 'email-preview', template, settledKey],
    queryFn: () => api.emailPreview(template, settled ?? undefined),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const updating = preview.isFetching || (live && settled !== draft);
  const data = preview.data;
  const sender = data?.senderName ?? 'HaiVE';

  return (
    <div className={styles.emailLayout}>
      <fieldset className={styles.fieldset} disabled={!canEdit}>
        <SettingsSection
          icon={<FiMail />}
          title="Email branding"
          description="Invitations, password resets, notifications and reports carry your brand. Emails are always sent from the platform’s verified address; your name appears as the sender."
        >
          {draft.mode === 'haive' && (
            <PlanNote>
              In HaiVE-branded mode emails use HaiVE’s name and colours. Choose Co-branded or White label on the Branding tab to send them under your brand.
            </PlanNote>
          )}
          {!caps.customEmail && (
            <PlanNote>Your plan doesn’t include a custom sender, reply-to or footer. Branded emails show your name and logo and are sent as “Your name via HaiVE”.</PlanNote>
          )}
          <Input
            label="Sender name"
            value={email.senderName ?? ''}
            maxLength={60}
            disabled={!caps.customEmail}
            placeholder={draft.applicationName || draft.companyName || 'Your company'}
            hint="Without quotes, commas or brackets. Defaults to your application name."
            onChange={(e) => setEmail({ senderName: e.target.value })}
          />
          <Input
            label="Reply-to address"
            type="email"
            value={email.replyTo ?? ''}
            maxLength={254}
            disabled={!caps.customEmail}
            placeholder="support@yourcompany.com"
            hint="Where replies go: an inbox your team reads."
            onChange={(e) => setEmail({ replyTo: e.target.value })}
          />
          <TextArea
            label="Footer"
            value={email.footerText ?? ''}
            maxLength={300}
            rows={3}
            disabled={!caps.customEmail}
            placeholder={'Acme Inc. · 1 Market St, San Francisco\nYou’re receiving this because you have an Acme account.'}
            hint="Your company’s address or a short line under every email."
            onChange={(v) => setEmail({ footerText: v })}
          />
          <Switch checked={email.showLogo} onChange={(v) => setEmail({ showLogo: v })} label="Show the logo in the email header" description={draft.assets.logo ? undefined : 'Upload a logo on the Branding tab; until then the header shows your initial.'} />
        </SettingsSection>
      </fieldset>

      <section className={styles.emailPreview} aria-label="Email preview">
        <div className={styles.emailToolbar}>
          <Segmented<Template> label="Email" value={template} onChange={setTemplate} options={TEMPLATES.map(({ value, label, icon }) => ({ value, label, icon }))} />
          <div className={styles.inlineActions}>
            <Segmented<'html' | 'text'>
              label="Format"
              value={format}
              onChange={setFormat}
              options={[
                { value: 'html', label: 'HTML', icon: <FiEye /> },
                { value: 'text', label: 'Plain text', icon: <FiCode /> },
              ]}
            />
            <Segmented<'desktop' | 'mobile'>
              label="Screen size"
              value={device}
              onChange={setDevice}
              options={[
                { value: 'desktop', label: 'Desktop', icon: <FiMonitor /> },
                { value: 'mobile', label: 'Mobile', icon: <FiSmartphone /> },
              ]}
            />
          </div>
        </div>

        <p className={styles.emailStatus}>
          {updating ? (
            <>
              <FiRefreshCw className={styles.spin} aria-hidden /> Updating the preview…
            </>
          ) : live ? (
            'Showing your unsaved changes, rendered by the real email templates. Nothing is sent.'
          ) : (
            'Your saved draft, rendered by the real email templates. Nothing is sent.'
          )}{' '}
          <span className={styles.muted}>{TEMPLATES.find((t) => t.value === template)?.about}</span>
        </p>

        {preview.isError && !data && (
          <p className={styles.callout} data-tone="danger">
            <FiAlertTriangle aria-hidden /> {brandingError(preview.error, 'The preview couldn’t be rendered.')}
          </p>
        )}
        {!data && preview.isLoading && <Spinner />}
        {data && (
          <div className={clsx(styles.inbox, device === 'mobile' && styles.inboxMobile)}>
            <div className={styles.inboxHead}>
              <span className={styles.inboxAvatar} aria-hidden>
                {sender.charAt(0).toUpperCase()}
              </span>
              <div className={styles.inboxMeta}>
                <span className={styles.inboxSubject}>{data.subject}</span>
                <span>
                  <strong>{sender}</strong> <span className={styles.muted}>&lt;notifications@platform&gt;</span>
                </span>
                <span className={styles.muted}>
                  to alex@example.com
                  {data.replyTo && (
                    <>
                      {' '}
                      · replies go to <strong>{data.replyTo}</strong>
                    </>
                  )}
                </span>
              </div>
            </div>
            {format === 'html' ? (
              /* Rendered in a sandbox with no scripts, forms or navigation of its own. */
              <iframe className={styles.emailFrame} style={{ width: device === 'mobile' ? 375 : '100%' }} title="Email preview" sandbox="" srcDoc={data.html} />
            ) : (
              <pre className={styles.emailText}>{data.text}</pre>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
