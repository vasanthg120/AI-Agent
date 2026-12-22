import { BusinessProfile } from './schemas/business-profile.schema';

/**
 * The profile as two texts for the AI's search: what a customer may be told, and what only
 * employees may read. Plain, readable prose (not JSON), since a passage may be quoted as it is.
 *
 * A field is customer-safe only when it is listed as such here. How the business works out prices,
 * sells, sets its rules or instructs its AI is internal: those fields are free text in which
 * margins, discounts and limits are routinely written down.
 */
export function toSyncParts(profile: BusinessProfile): { customer: string; internal: string } {
  const customer: string[] = [];
  const internal: string[] = [];
  const add = (lines: string[], label: string, value?: string | string[]) => {
    if (!value || (Array.isArray(value) && value.length === 0)) return;
    lines.push(`${label}: ${Array.isArray(value) ? value.join(', ') : value}`);
  };
  add(customer, 'Business name', profile.businessName);
  add(customer, 'Description', profile.description);
  add(customer, 'Industry', profile.industry);
  add(customer, 'Website', profile.website);
  add(customer, 'Branches', profile.branches);
  add(customer, 'Address', profile.address);
  add(customer, 'Contact email', profile.contactEmail);
  add(customer, 'Contact phone', profile.contactPhone);
  add(customer, 'Operating hours', profile.operatingHours);
  add(customer, 'Brand communication tone', profile.communicationTone);
  add(customer, 'Products', profile.products);
  add(customer, 'Services', profile.services);
  add(customer, 'Brands', profile.brands);
  add(customer, 'Vision', profile.vision);
  add(customer, 'Mission', profile.mission);
  add(customer, 'Values', profile.values);
  for (const faq of profile.faqs ?? []) customer.push(`FAQ: Q: ${faq.question} A: ${faq.answer}`);
  // Terms & Conditions is now document-upload-based (see
  // TermsAndConditionsPolicy.tsx, assetType: 'terms_and_conditions') — the
  // uploaded document's own full extracted content is what gets embedded,
  // through the existing BusinessKnowledgeDocumentsService pipeline, not
  // this field. Deliberately excluded here so a pre-existing (now
  // UI-frozen) profile.termsAndConditions value can never resurface as a
  // second, possibly stale, "terms and conditions" fact alongside the
  // document — the Mongo field itself is untouched, just no longer synced.
  add(customer, 'Warranty policy', profile.warrantyPolicy);
  add(customer, 'Refund policy', profile.refundPolicy);
  add(customer, 'Shipping policy', profile.shippingPolicy);

  add(internal, 'Instructions for the AI', profile.aiInstructions);
  add(internal, 'Pricing policies', profile.pricingPolicies);
  add(internal, 'Sales process', profile.salesProcess);
  add(internal, 'Customer journey', profile.customerJourney);
  add(internal, 'Target audience', profile.targetAudience);
  add(internal, 'Business rules', profile.businessRules);
  add(internal, 'Standard operating procedures', profile.standardOperatingProcedures);
  add(internal, 'Sales guidelines', profile.salesGuidelines);
  add(internal, 'Marketing guidelines', profile.marketingGuidelines);
  add(internal, 'Internal policies', profile.internalPolicies);
  return { customer: customer.join('\n'), internal: internal.join('\n') };
}

/** The whole profile, for readers inside the business (the brief employees' agents get). */
export function toSyncText(profile: BusinessProfile): string {
  const { customer, internal } = toSyncParts(profile);
  return [customer, internal].filter(Boolean).join('\n');
}
