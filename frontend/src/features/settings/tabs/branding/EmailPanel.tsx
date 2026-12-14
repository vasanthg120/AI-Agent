import { useQuery } from '@tanstack/react-query';
import { FiMail, FiEye } from 'react-icons/fi';
import { useState } from 'react';
import { Input, Switch, Spinner } from '@/components/ui';
import { brandingError } from '@/services/brandingService';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type { BrandingCapabilities, BrandingConfig, EmailPreview } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote, Select, TextArea } from './shared';
import styles from './Branding.module.css';

// Email branding is part of the branding draft (saved and published with it).
// The preview renders the SAVED draft through the exact templates the mail
// service sends — so save first to see a change there.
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
  const [template, setTemplate] = useState<EmailPreview['template']>('invitation');
  const email = draft.email;
  const setEmail = (patch: Partial<BrandingConfig['email']>) => onChange({ ...draft, email: { ...email, ...patch } });
  const preview = useQuery({
    queryKey: [api.queryRoot, 'email-preview', template, revision],
    queryFn: () => api.emailPreview(template),
  });

  return (
    <div className={styles.split}>
      <fieldset className={`${styles.fieldset} ${styles.stack}`} disabled={!canEdit}>
        <SettingsSection
          icon={<FiMail />}
          title="Email branding"
          description="Invitations, password resets, notifications and reports carry your brand. Emails are always sent from the platform’s verified address; your name appears as the sender."
        >
          {!caps.customEmail && (
            <PlanNote>
              Your plan doesn’t include a custom sender, reply-to or footer. Branded emails show your name and logo and are sent as “Your name via HaiVE”.
            </PlanNote>
          )}
          <Input
            label="Sender name"
            value={email.senderName ?? ''}
            maxLength={60}
            disabled={!caps.customEmail}
            hint="Without quotes, commas or brackets. Defaults to your application name."
            onChange={(e) => setEmail({ senderName: e.target.value })}
          />
          <Input
            label="Reply-to address"
            type="email"
            value={email.replyTo ?? ''}
            maxLength={254}
            disabled={!caps.customEmail}
            hint="Where replies go — an inbox your team reads."
            onChange={(e) => setEmail({ replyTo: e.target.value })}
          />
          <TextArea
            label="Footer"
            value={email.footerText ?? ''}
            maxLength={300}
            rows={3}
            disabled={!caps.customEmail}
            hint="Your company’s address or a short line, under every email."
            onChange={(v) => setEmail({ footerText: v })}
          />
          <Switch checked={email.showLogo} onChange={(v) => setEmail({ showLogo: v })} label="Show the logo in the email header" />
        </SettingsSection>
      </fieldset>
      <aside className={styles.splitAside}>
        <SettingsSection icon={<FiEye />} title="Preview" description={dirty ? 'Save the draft to see your latest changes here.' : 'Your saved draft, rendered by the real email templates. Nothing is sent.'}>
          <Select<EmailPreview['template']>
            label="Email"
            value={template}
            options={[
              { value: 'invitation', label: 'Invitation' },
              { value: 'notification', label: 'Notification' },
              { value: 'password_reset', label: 'Password reset' },
            ]}
            onChange={setTemplate}
          />
          {preview.isLoading && <Spinner />}
          {preview.isError && <p className={styles.errorText}>{brandingError(preview.error, 'The preview couldn’t be rendered.')}</p>}
          {preview.data && (
            <>
              <dl className={styles.emailMeta}>
                <dt>From</dt>
                <dd>{preview.data.senderName ?? 'HaiVE'}</dd>
                {preview.data.replyTo && (
                  <>
                    <dt>Reply-to</dt>
                    <dd>{preview.data.replyTo}</dd>
                  </>
                )}
                <dt>Subject</dt>
                <dd>{preview.data.subject}</dd>
              </dl>
              {/* Rendered in a sandbox with no scripts, forms or navigation of its own. */}
              <iframe className={styles.emailFrame} title="Email preview" sandbox="" srcDoc={preview.data.html} />
            </>
          )}
        </SettingsSection>
      </aside>
    </div>
  );
}
