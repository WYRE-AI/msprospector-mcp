/**
 * Fixtures derived from the documented REST example at
 * https://msprospector.com/integrations/webhooks
 */

import type { Lead } from "../../sdk/msprospector-client.js";

/** Exact documented example lead (contact details included). */
export const DOCUMENTED_LEAD: Lead = {
  id: "00000000-0000-0000-0000-000000000000",
  routed_at: "2026-12-01T15:32:25.000Z",
  company: {
    name: "Acme Dental Group",
    domain: "acmedental.example",
    linkedin: "https://www.linkedin.com/company/acme-dental-example",
    phone: "+1 512 555 0100",
    city: "Austin",
    state: "TX",
    metro: "Austin-Round Rock-San Marcos, TX",
    industry: "Dental practices",
    employee_count: 42,
  },
  signal: {
    type: "it_search",
    summary: "Posted for an in-house IT administrator after its last one left.",
    score: 88,
    tier: "A",
    categories: ["cybersecurity"],
    source_url: "https://jobs.example/acme-dental/it-admin",
    recommended_pitch: "Offer co-managed IT while they hire, with a path to fully managed.",
  },
  contact: {
    name: "Dana Lee",
    title: "Practice Administrator",
    email: "dana@acmedental.example",
    email_verified: true,
    phone: "+1 512 555 0101",
    linkedin: "https://www.linkedin.com/in/dana-lee-example",
  },
  disposition: null,
  feed_url:
    "https://msprospector.com/signals/feed#00000000-0000-0000-0000-000000000000",
};

/**
 * Build a lead from {@link DOCUMENTED_LEAD}. Top-level overrides replace
 * matching fields; `company`, `signal`, and `contact` are merged field-wise
 * so unspecified nested fixture values remain.
 */
export function makeLead(overrides: Partial<Lead> & { id: string }): Lead {
  return {
    ...DOCUMENTED_LEAD,
    ...overrides,
    company: {
      ...DOCUMENTED_LEAD.company,
      ...(overrides.company ?? {}),
    },
    signal: {
      ...DOCUMENTED_LEAD.signal,
      ...(overrides.signal ?? {}),
    },
    contact: {
      ...DOCUMENTED_LEAD.contact,
      ...(overrides.contact ?? {}),
    },
  };
}

/** Wrap leads in the documented list-leads response shape. */
export function listResponse(leads: Lead[], next_cursor: string | null = null) {
  return { data: leads, next_cursor };
}

/** Wrap one lead in the documented get-lead response shape. */
export function getResponse(lead: Lead) {
  return { data: lead };
}
