import { TenantBrandingResolver } from './tenant-branding.resolver';

// The product's name in messages the server writes itself (push notifications, the assistant).

function resolver(effective: unknown, publicApiBaseUrl = 'https://api.example.com/') {
  const instance = Object.create(TenantBrandingResolver.prototype) as TenantBrandingResolver;
  Object.assign(instance, {
    config: { get: () => publicApiBaseUrl },
    logger: { warn: () => undefined },
    forOrganization: async () => {
      if (effective instanceof Error) throw effective;
      return effective;
    },
  });
  return instance;
}
const brand = (extra: object = {}) => ({ mode: 'white_label', applicationName: 'Acme AI', assets: { logoUrl: '/v1/branding/assets/logo', faviconUrl: '/v1/branding/assets/fav' }, ...extra });
const HAIVE = { name: 'Haive', whiteLabel: false };

describe('productIdentity', () => {
  it('is the organization’s own in white label, with its picture', async () => {
    expect(await resolver(brand()).productIdentity('o')).toEqual({ name: 'Acme AI', whiteLabel: true, iconUrl: 'https://api.example.com/v1/branding/assets/fav' });
  });

  it('falls back to the logo, then to no picture', async () => {
    expect((await resolver(brand({ assets: { logoUrl: '/l' } })).productIdentity('o')).iconUrl).toBe('https://api.example.com/l');
    expect((await resolver(brand({ assets: {} })).productIdentity('o')).iconUrl).toBeUndefined();
    expect((await resolver(brand(), 'http://localhost:3000').productIdentity('o')).iconUrl).toBeUndefined();
  });

  it('stays HaiVE’s for co-branding, HaiVE, no organization, and when branding can’t be read', async () => {
    expect(await resolver(brand({ mode: 'co_branded' })).productIdentity('o')).toEqual(HAIVE);
    expect(await resolver(brand({ mode: 'haive' })).productIdentity('o')).toEqual(HAIVE);
    expect(await resolver(brand()).productIdentity(undefined)).toEqual(HAIVE);
    expect(await resolver(new Error('down')).productIdentity('o')).toEqual(HAIVE);
  });
});
