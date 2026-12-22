// Same lists as backend/src/contact/contact.constants.ts: the API refuses anything else.
export const INDUSTRIES = [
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

export const EMPLOYEE_RANGES = ['1–10', '11–50', '51–200', '201–1,000', '1,000+'] as const;

export const CONTACT_COPY = {
  eyebrow: 'Contact us',
  title: 'Let’s make your business work smarter.',
  lead: 'Tell us about your business and discover how Haive AI can transform the way your team operates.',
  expectations: [
    { title: 'A reply from a person', text: 'Every enquiry is read by our team, not routed to a bot.' },
    { title: 'A demo shaped around you', text: 'We show Haive on the workflows you described, not a generic tour.' },
    { title: 'No obligation', text: 'Ask anything, from integrations to data handling.' },
  ],
  success: {
    title: 'Thank you, your message is on its way.',
    text: 'Our team will get back to you shortly at the email address you gave us.',
  },
  /** Subjects offered as quick picks; `?topic=demo` preselects the first. */
  topics: { demo: 'Book a demo' } as Record<string, string>,
};
