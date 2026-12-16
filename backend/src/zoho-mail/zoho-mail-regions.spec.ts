import { regionByKey, regionForAccountsServer, ZOHO_MAIL_REGIONS } from './zoho-mail-regions';

describe('Zoho Mail regions', () => {
  it('maps each supported data centre to its own accounts + mail hosts (India, US, EU, AU, JP, CA, SA, CN)', () => {
    expect(regionForAccountsServer('https://accounts.zoho.in')).toMatchObject({ key: 'in', mailBaseUrl: 'https://mail.zoho.in' });
    expect(regionForAccountsServer('https://accounts.zoho.com')).toMatchObject({ key: 'us', mailBaseUrl: 'https://mail.zoho.com' });
    expect(regionForAccountsServer('https://accounts.zoho.eu')).toMatchObject({ key: 'eu', mailBaseUrl: 'https://mail.zoho.eu' });
    expect(regionForAccountsServer('https://accounts.zoho.com.au')?.key).toBe('au');
    expect(regionForAccountsServer('https://accounts.zoho.jp')?.key).toBe('jp');
    expect(regionForAccountsServer('https://accounts.zohocloud.ca')?.key).toBe('ca');
    expect(regionForAccountsServer('https://accounts.zoho.sa')?.key).toBe('sa');
    expect(regionForAccountsServer('https://accounts.zoho.com.cn')?.key).toBe('cn');
    expect(regionForAccountsServer('https://accounts.zoho.ae')).toMatchObject({ key: 'ae', mailBaseUrl: 'https://mail.zoho.ae' });
    expect(regionForAccountsServer('https://accounts.zoho.uk')?.key).toBe('uk');
    expect(regionForAccountsServer('https://accounts.zoho.sg')?.key).toBe('sg');
    expect(new Set(ZOHO_MAIL_REGIONS.map((r) => r.key)).size).toBe(11);
  });

  it('accepts a trailing slash but refuses anything that is not exactly an allowlisted https host', () => {
    expect(regionForAccountsServer('https://accounts.zoho.in/')).not.toBeNull();
    for (const bad of [
      'http://accounts.zoho.in',
      'https://accounts.zoho.in.evil.com',
      'https://evil.com/https://accounts.zoho.in',
      'https://accounts.zoho.in@evil.com',
      'https://user:pw@accounts.zoho.in',
      'https://accounts.zoho.in:4443',
      'https://accounts.zoho.in/oauth',
      'https://accounts.zoho.in/?x=1',
      'https://mail.zoho.in',
      'javascript:alert(1)',
      'not a url',
      '',
      undefined,
      null,
    ]) {
      expect(regionForAccountsServer(bad as never)).toBeNull();
    }
  });

  it('every region is https and its mail host matches its accounts host family', () => {
    for (const r of ZOHO_MAIL_REGIONS) {
      expect(r.accountsBaseUrl.startsWith('https://accounts.')).toBe(true);
      expect(r.mailBaseUrl.startsWith('https://mail.')).toBe(true);
      expect(r.accountsBaseUrl.replace('https://accounts.', '')).toBe(r.mailBaseUrl.replace('https://mail.', ''));
    }
    expect(regionByKey('IN')?.accountsBaseUrl).toBe('https://accounts.zoho.in');
    expect(regionByKey('mars')).toBeUndefined();
  });
});
