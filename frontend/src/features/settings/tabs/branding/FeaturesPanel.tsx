import { useQuery } from '@tanstack/react-query';
import { FiCheckCircle, FiCircle, FiGift, FiList } from 'react-icons/fi';
import clsx from 'clsx';
import { BRANDING_QUERY, brandingService } from '@/services/brandingService';
import type { BrandingCapabilities } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import styles from './Branding.module.css';

// What the organization's plan includes (from the billing entitlements, never a
// plan name), and the setup checklist from real state.
export function FeaturesPanel({ caps }: { caps: BrandingCapabilities }) {
  const steps = useQuery({ queryKey: [BRANDING_QUERY, 'onboarding'], queryFn: () => brandingService.onboarding() });
  const domainText =
    caps.customDomains.allowed ? (caps.customDomains.limit == null ? 'Unlimited custom domains' : `Up to ${caps.customDomains.limit} custom domain${caps.customDomains.limit === 1 ? '' : 's'}`) : 'Not included';
  const features: { title: string; text: string; on: boolean }[] = [
    { title: 'Co-branded experience', text: 'Your identity alongside HaiVE.', on: caps.modes.includes('co_branded') },
    { title: 'White label', text: 'Your product name, logo and favicon throughout.', on: caps.modes.includes('white_label') },
    { title: 'Full custom theme', text: 'Palette, typography, shape and sidebar.', on: caps.customTheme },
    { title: 'Hide “Powered by HaiVE”', text: 'White-label organizations only.', on: caps.removeAttribution },
    { title: 'Custom domains', text: domainText, on: caps.customDomains.allowed },
    { title: 'Email branding', text: 'Sender name, reply-to and footer.', on: caps.customEmail },
    { title: 'Custom onboarding', text: 'Welcome message and sign-in image.', on: caps.customOnboarding },
    { title: 'Custom AI configuration', text: 'Personality, instructions and glossary.', on: caps.customAi },
    { title: 'AI model selection', text: 'Default model tier for your agents.', on: caps.modelSelection },
  ];
  return (
    <div className={styles.stack}>
      <SettingsSection
        icon={<FiGift />}
        title="Included in your plan"
        description={caps.enforced ? 'Set by your subscription. To change what’s included, upgrade under Billing.' : 'This deployment doesn’t restrict branding features by plan.'}
      >
        <div className={styles.features}>
          {features.map((f) => (
            <div key={f.title} className={styles.feature}>
              <span className={clsx(styles.featureIcon, f.on ? styles.featureOn : styles.featureOff)} aria-label={f.on ? 'Included' : 'Not included'}>
                {f.on ? <FiCheckCircle /> : <FiCircle />}
              </span>
              <span className={styles.featureText}>
                <strong>{f.title}</strong>
                <span>{f.on ? f.text : 'Not included in your plan.'}</span>
              </span>
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection icon={<FiList />} title="Setup checklist" description="Where your organization’s setup stands, from what is actually configured.">
        <ol className={styles.steps}>
          {(steps.data ?? []).map((s, i) => (
            <li key={s.id} className={styles.step}>
              <span className={clsx(styles.stepDot, s.done && styles.stepDone)} aria-label={s.done ? 'Done' : 'To do'}>
                {s.done ? '✓' : i + 1}
              </span>
              <span className={styles.featureText}>
                <strong>{s.title}</strong>
                <span>{s.description}</span>
              </span>
            </li>
          ))}
        </ol>
      </SettingsSection>
    </div>
  );
}
