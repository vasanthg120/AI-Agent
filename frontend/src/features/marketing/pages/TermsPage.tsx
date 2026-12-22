import { LegalPage } from '../components/LegalPage';
import { TERMS } from '../content/legal';
import { MARKETING_ROUTES } from '../content/site';

export function TermsPage() {
  return <LegalPage doc={TERMS} path={MARKETING_ROUTES.terms} />;
}
