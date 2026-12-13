// What an email looks like and who it appears to come from. Defined here, in
// the mail layer, so mail never depends on how branding is stored: the
// branding module (src/branding) provides an EmailBrandResolver under
// EMAIL_BRAND_RESOLVER, and without one every email is HaiVE's own.

export interface EmailBrand {
  /** The product name in the header, copy and signature ("Acme AI"). */
  name: string;
  /** #rrggbb used for the header tile, buttons and accents. */
  accent: string;
  /** Absolute https URL of a published logo; without it the header shows the name's initial. */
  logoUrl?: string;
  /** Display name on the From header. The address is always the platform's verified sender. */
  senderName?: string;
  replyTo?: string;
  footerText?: string;
  showPoweredBy: boolean;
  /** Where buttons lead (the organization's verified custom domain), instead of APP_URL. */
  appUrl?: string;
}

export const HAIVE_EMAIL_BRAND: EmailBrand = {
  name: 'HaiVE',
  accent: '#d96f1f',
  showPoweredBy: false,
};

export interface EmailBrandResolver {
  emailBrand(organizationId: string | null | undefined): Promise<EmailBrand>;
}

export const EMAIL_BRAND_RESOLVER = Symbol('EMAIL_BRAND_RESOLVER');

export function isHaiveBrand(brand: EmailBrand | undefined): boolean {
  return !brand || brand.name === HAIVE_EMAIL_BRAND.name;
}
