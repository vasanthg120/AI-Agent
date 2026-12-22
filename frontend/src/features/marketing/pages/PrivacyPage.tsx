import { LegalPage } from '../components/LegalPage';
import { PRIVACY_POLICY } from '../content/legal';
import { MARKETING_ROUTES } from '../content/site';

export function PrivacyPage() {
  return <LegalPage doc={PRIVACY_POLICY} path={MARKETING_ROUTES.privacy} />;
}
