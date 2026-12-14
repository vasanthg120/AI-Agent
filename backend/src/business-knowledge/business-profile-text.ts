import { BusinessProfile } from './schemas/business-profile.schema';

// Assembles the profile into one labeled text blob for RAG indexing —
// deliberately plain, readable prose (not JSON) since this is what a chat
// persona's retrieval snippet will literally quote back to a user.
export function toSyncText(profile: BusinessProfile): string {
  const lines: string[] = [];
  const add = (label: string, value?: string | string[]) => {
    if (!value || (Array.isArray(value) && value.length === 0)) return;
    lines.push(`${label}: ${Array.isArray(value) ? value.join(', ') : value}`);
  };
  add('Business name', profile.businessName);
  add('Description', profile.description);
  add('Industry', profile.industry);
  add('Website', profile.website);
  add('Branches', profile.branches);
  add('Address', profile.address);
  add('Contact email', profile.contactEmail);
  add('Contact phone', profile.contactPhone);
  add('Operating hours', profile.operatingHours);
  add('Brand communication tone', profile.communicationTone);
  add('Instructions for the AI', profile.aiInstructions);
  add('Products', profile.products);
  add('Services', profile.services);
  add('Brands', profile.brands);
  add('Pricing policies', profile.pricingPolicies);
  add('Sales process', profile.salesProcess);
  add('Customer journey', profile.customerJourney);
  add('Target audience', profile.targetAudience);
  add('Vision', profile.vision);
  add('Mission', profile.mission);
  add('Values', profile.values);
  for (const faq of profile.faqs ?? []) lines.push(`FAQ: Q: ${faq.question} A: ${faq.answer}`);
  // Terms & Conditions is now document-upload-based (see
  // TermsAndConditionsPolicy.tsx, assetType: 'terms_and_conditions') — the
  // uploaded document's own full extracted content is what gets embedded,
  // through the existing BusinessKnowledgeDocumentsService pipeline, not
  // this field. Deliberately excluded here so a pre-existing (now
  // UI-frozen) profile.termsAndConditions value can never resurface as a
  // second, possibly stale, "terms and conditions" fact alongside the
  // document — the Mongo field itself is untouched, just no longer synced.
  add('Warranty policy', profile.warrantyPolicy);
  add('Refund policy', profile.refundPolicy);
  add('Shipping policy', profile.shippingPolicy);
  add('Business rules', profile.businessRules);
  add('Standard operating procedures', profile.standardOperatingProcedures);
  add('Sales guidelines', profile.salesGuidelines);
  add('Marketing guidelines', profile.marketingGuidelines);
  add('Internal policies', profile.internalPolicies);
  return lines.join('\n');
}
