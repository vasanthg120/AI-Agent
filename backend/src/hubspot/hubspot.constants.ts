// Everything HubSpot-specific that is NOT per customer lives here, once: the
// OAuth scopes, the HubSpot endpoints and the CRM objects that are synced.
// Customers never type any of it (they only enter their own app's Client ID
// and Client Secret). The redirect URL comes from backend configuration
// (integrations.hubspot.redirectUri), never from the customer.

export const HUBSPOT_PROVIDER = 'hubspot';

export const HUBSPOT_AUTHORIZE_URL = 'https://app.hubspot.com/oauth/authorize';
export const HUBSPOT_API_BASE_URL = 'https://api.hubapi.com';
export const HUBSPOT_TOKEN_URL = `${HUBSPOT_API_BASE_URL}/oauth/v1/token`;

// Required: HubSpot refuses the authorization if the customer's app does not
// have these. Optional: requested when the app has them, silently skipped when
// it does not, so a customer who created their app with fewer scopes can still
// connect (the sync simply skips what it cannot read).
export const HUBSPOT_REQUIRED_SCOPES = ['oauth', 'crm.objects.contacts.read', 'crm.objects.companies.read', 'crm.objects.deals.read'] as const;
export const HUBSPOT_OPTIONAL_SCOPES = [
  'crm.objects.owners.read',
  'crm.schemas.contacts.read',
  'crm.schemas.companies.read',
  'crm.schemas.deals.read',
  'tickets',
  'sales-email-read',
] as const;

// Refresh a little early, as every other OAuth provider here does.
export const HUBSPOT_DEFAULT_TOKEN_TTL_SECONDS = 1800;

// The CRM object types read by the supplementary sync (owners are a separate
// endpoint). `properties` are discovered from HubSpot at sync time, never listed here.
export const HUBSPOT_OBJECT_TYPES = ['contacts', 'companies', 'deals', 'tickets'] as const;
export type HubspotObjectType = (typeof HUBSPOT_OBJECT_TYPES)[number];

// Activities are HubSpot "engagement" objects.
export const HUBSPOT_ACTIVITY_TYPES = ['notes', 'calls', 'emails', 'meetings', 'tasks'] as const;
export type HubspotActivityType = (typeof HUBSPOT_ACTIVITY_TYPES)[number];

// Which association targets are read for each object type.
export const HUBSPOT_ASSOCIATIONS: Record<HubspotObjectType, HubspotObjectType[]> = {
  contacts: ['companies', 'deals'],
  companies: ['contacts', 'deals'],
  deals: ['contacts', 'companies'],
  tickets: ['contacts', 'companies', 'deals'],
};

// Properties HubSpot always sends are used as-is; this is only a cap on how many
// discovered properties are requested per call (HubSpot limits URL length).
export const HUBSPOT_MAX_PROPERTIES_PER_OBJECT = 120;
export const HUBSPOT_PAGE_SIZE = 100;
export const HUBSPOT_MAX_PAGES_PER_OBJECT = 50;
