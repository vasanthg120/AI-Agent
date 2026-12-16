// Zoho's regional data centres. Every DC has its own Accounts server (OAuth) and its own Mail API host, and a
// client registered in one DC only works against that DC. Nothing here is a default: the region is learned from the
// `accounts-server` Zoho puts on the OAuth callback (or chosen by the admin for the first authorize redirect) and
// then saved on each mailbox connection. This allowlist is what stops a forged `accounts-server` value from
// pointing the backend (and our client secret) at an attacker's host.
export interface ZohoMailRegion {
  key: string;
  label: string;
  accountsBaseUrl: string;
  mailBaseUrl: string;
}

export const ZOHO_MAIL_REGIONS: ZohoMailRegion[] = [
  { key: 'us', label: 'United States (.com)', accountsBaseUrl: 'https://accounts.zoho.com', mailBaseUrl: 'https://mail.zoho.com' },
  { key: 'eu', label: 'Europe (.eu)', accountsBaseUrl: 'https://accounts.zoho.eu', mailBaseUrl: 'https://mail.zoho.eu' },
  { key: 'in', label: 'India (.in)', accountsBaseUrl: 'https://accounts.zoho.in', mailBaseUrl: 'https://mail.zoho.in' },
  { key: 'au', label: 'Australia (.com.au)', accountsBaseUrl: 'https://accounts.zoho.com.au', mailBaseUrl: 'https://mail.zoho.com.au' },
  { key: 'jp', label: 'Japan (.jp)', accountsBaseUrl: 'https://accounts.zoho.jp', mailBaseUrl: 'https://mail.zoho.jp' },
  { key: 'ca', label: 'Canada (.ca)', accountsBaseUrl: 'https://accounts.zohocloud.ca', mailBaseUrl: 'https://mail.zohocloud.ca' },
  { key: 'ca', label: 'Canada (.ca, legacy)', accountsBaseUrl: 'https://accounts.zoho.ca', mailBaseUrl: 'https://mail.zoho.ca' },
  { key: 'sa', label: 'Saudi Arabia (.sa)', accountsBaseUrl: 'https://accounts.zoho.sa', mailBaseUrl: 'https://mail.zoho.sa' },
  { key: 'ae', label: 'United Arab Emirates (.ae)', accountsBaseUrl: 'https://accounts.zoho.ae', mailBaseUrl: 'https://mail.zoho.ae' },
  { key: 'uk', label: 'United Kingdom (.uk)', accountsBaseUrl: 'https://accounts.zoho.uk', mailBaseUrl: 'https://mail.zoho.uk' },
  { key: 'sg', label: 'Singapore (.sg)', accountsBaseUrl: 'https://accounts.zoho.sg', mailBaseUrl: 'https://mail.zoho.sg' },
  { key: 'cn', label: 'China (.com.cn)', accountsBaseUrl: 'https://accounts.zoho.com.cn', mailBaseUrl: 'https://mail.zoho.com.cn' },
];

/** The region keys an admin can pick as the starting point for the authorize redirect. */
export const ZOHO_MAIL_REGION_KEYS = [...new Set(ZOHO_MAIL_REGIONS.map((r) => r.key))];

export function regionByKey(key: string | undefined): ZohoMailRegion | undefined {
  return ZOHO_MAIL_REGIONS.find((r) => r.key === (key ?? '').toLowerCase());
}

/**
 * An `accounts-server` value from Zoho (e.g. "https://accounts.zoho.in") → its allowlisted region, or null.
 * Anything that is not exactly https://<allowlisted host> — other hosts, ports, credentials, paths, http — is refused.
 */
export function regionForAccountsServer(value: string | undefined | null): ZohoMailRegion | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search || url.hash) return null;
  return ZOHO_MAIL_REGIONS.find((r) => new URL(r.accountsBaseUrl).hostname === url.hostname) ?? null;
}
