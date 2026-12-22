// The choices the website's Contact Us form offers. The frontend keeps the same
// lists (frontend/src/features/marketing/content/contact.ts); anything else is
// refused here, so a stored enquiry only ever holds one of these values.
export const CONTACT_INDUSTRIES = [
  'Retail & e-commerce',
  'Professional services',
  'Real estate',
  'Financial services',
  'Healthcare',
  'Manufacturing',
  'Construction & trades',
  'Hospitality & travel',
  'Education',
  'Technology & software',
  'Other',
] as const;

export const CONTACT_EMPLOYEE_RANGES = ['1–10', '11–50', '51–200', '201–1,000', '1,000+'] as const;

/** A human takes a few seconds to fill the form in; a submission faster than this is a bot's. */
export const MIN_FILL_TIME_MS = 2_500;
