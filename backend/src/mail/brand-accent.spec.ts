import { invitationEmail } from './templates';
import { EmailBrand } from './email-brand';

const brand = (accent: string): EmailBrand => ({ name: 'Acme AI', accent, showPoweredBy: false });

describe('branded email buttons', () => {
  it('keep white text on a dark brand colour', () => {
    const { html } = invitationEmail('Alex', 'Acme', 'https://app.acme.com/activate?token=x', brand('#1d4ed8'));
    expect(html).toContain('color:#FFFFFF;text-decoration:none');
  });

  it('switch to dark text on a light brand colour, so the label stays readable', () => {
    const { html } = invitationEmail('Alex', 'Acme', 'https://app.acme.com/activate?token=x', brand('#fde047'));
    expect(html).toContain('color:#1C1B1A;text-decoration:none');
    expect(html).not.toContain('color:#FFFFFF;text-decoration:none');
  });
});
