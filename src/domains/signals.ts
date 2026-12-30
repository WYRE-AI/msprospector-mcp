/**
 * MSProspector Lead Signals tools (stateless REST connector).
 *
 * Filters unsupported by the vendor API are applied client-side over a bounded
 * scan of up to 5 upstream pages of 100 leads. List output omits contact
 * details; get returns the full lead.
 */

import type { DomainHandler } from "../utils/types.js";
import { getClient } from "../utils/client.js";
import {
  MAX_SCAN_PAGES,
  SCAN_PAGE_SIZE,
  TOOL_DEADLINE_MS,
  type Lead,
  MSProspectorApiError,
} from "../sdk/msprospector-client.js";
import {
  decodeCursor,
  encodeCursor,
  filterFingerprint,
  json,
  optionalBoolean,
  optionalInt,
  optionalIsoMs,
  optionalNumber,
  optionalString,
  rejectUnknownArgs,
  requiredString,
  tool,
  toolError,
  UNTRUSTED_LEAD_NOTICE,
  type ScanCursor,
} from "./common.js";

const HOT_SCORE = 85;

const LIST_ARGS = [
  "limit",
  "cursor",
  "min_score",
  "hot_only",
  "signal_type",
  "company",
  "company_domain",
  "state",
  "city",
  "since",
  "until",
  "sort",
] as const;

const GET_ARGS = ["id"] as const;
const TERRITORY_ARGS = ["since", "until", "limit"] as const;
const SUMMARY_ARGS = ["since", "until"] as const;
const STATUS_ARGS = [] as const;

/**
 * Client-side list/summary/territory filters.
 * `sinceMs` is inclusive and `untilMs` is exclusive on `routed_at`.
 */
export interface ListFilters {
  min_score?: number;
  hot_only?: boolean;
  signal_type?: string;
  company?: string;
  company_domain?: string;
  state?: string;
  city?: string;
  sinceMs?: number;
  untilMs?: number;
}

function parseListFilters(args: Record<string, unknown>): ListFilters {
  return {
    min_score: optionalNumber(args, "min_score", 0, 100),
    hot_only: optionalBoolean(args, "hot_only"),
    signal_type: optionalString(args, "signal_type"),
    company: optionalString(args, "company"),
    company_domain: optionalString(args, "company_domain"),
    state: optionalString(args, "state"),
    city: optionalString(args, "city"),
    sinceMs: optionalIsoMs(args, "since"),
    untilMs: optionalIsoMs(args, "until"),
  };
}

function filterFingerprintInput(filters: ListFilters): Record<string, unknown> {
  return {
    min_score: filters.min_score,
    hot_only: filters.hot_only,
    signal_type: filters.signal_type,
    company: filters.company,
    company_domain: filters.company_domain,
    state: filters.state,
    city: filters.city,
    since: filters.sinceMs,
    until: filters.untilMs,
  };
}

function matchesFilters(lead: Lead, filters: ListFilters): boolean {
  const score = lead.signal?.score;
  if (filters.min_score !== undefined) {
    if (typeof score !== "number" || score < filters.min_score) return false;
  }
  if (filters.hot_only) {
    if (typeof score !== "number" || score < HOT_SCORE) return false;
  }
  if (filters.signal_type) {
    if ((lead.signal?.type ?? "").toLowerCase() !== filters.signal_type.toLowerCase()) return false;
  }
  if (filters.company) {
    const name = lead.company?.name ?? "";
    if (!name.toLowerCase().includes(filters.company.toLowerCase())) return false;
  }
  if (filters.company_domain) {
    const domain = (lead.company?.domain ?? "").toLowerCase();
    if (domain !== filters.company_domain.toLowerCase()) return false;
  }
  if (filters.state) {
    if ((lead.company?.state ?? "").toLowerCase() !== filters.state.toLowerCase()) return false;
  }
  if (filters.city) {
    if ((lead.company?.city ?? "").toLowerCase() !== filters.city.toLowerCase()) return false;
  }
  if (filters.sinceMs !== undefined || filters.untilMs !== undefined) {
    const routed = lead.routed_at ? Date.parse(lead.routed_at) : Number.NaN;
    if (Number.isNaN(routed)) return false;
    if (filters.sinceMs !== undefined && routed < filters.sinceMs) return false;
    if (filters.untilMs !== undefined && routed >= filters.untilMs) return false;
  }
  return true;
}

/** List/summary view of a lead without contact details or company phone. */
export function toListSignal(lead: Lead): Record<string, unknown> {
  return {
    id: lead.id,
    routed_at: lead.routed_at ?? null,
    company: {
      name: lead.company?.name ?? null,
      domain: lead.company?.domain ?? null,
      city: lead.company?.city ?? null,
      state: lead.company?.state ?? null,
      metro: lead.company?.metro ?? null,
      industry: lead.company?.industry ?? null,
      employee_count: lead.company?.employee_count ?? null,
      linkedin: lead.company?.linkedin ?? null,
    },
    signal: {
      type: lead.signal?.type ?? null,
      summary: lead.signal?.summary ?? null,
      score: lead.signal?.score ?? null,
      tier: lead.signal?.tier ?? null,
      categories: lead.signal?.categories ?? null,
      source_url: lead.signal?.source_url ?? null,
      recommended_pitch: lead.signal?.recommended_pitch ?? null,
    },
    disposition: lead.disposition ?? null,
    feed_url: lead.feed_url ?? null,
  };
}

/** Full lead including company phone and contact details. */
export function toFullSignal(lead: Lead): Record<string, unknown> {
  const list = toListSignal(lead);
  const company = (list.company ?? {}) as Record<string, unknown>;
  return {
    ...list,
    company: {
      ...company,
      phone: lead.company?.phone ?? null,
    },
    contact: {
      name: lead.contact?.name ?? null,
      title: lead.contact?.title ?? null,
      email: lead.contact?.email ?? null,
      email_verified: lead.contact?.email_verified ?? null,
      phone: lead.contact?.phone ?? null,
      linkedin: lead.contact?.linkedin ?? null,
    },
  };
}

/**
 * Scan upstream pages applying filters and deduplicating by id.
 * Returns matched leads plus pagination/truncation metadata.
 */
export async function scanLeads(options: {
  filters: ListFilters;
  limit: number;
  cursor?: string;
  collectAllMatches?: boolean;
  /** When true, stop early once routed_at falls before since (newest-first). */
  stopOnOlderThanSince?: boolean;
}): Promise<{
  matches: Lead[];
  next_cursor: string | null;
  scanned: number;
  truncated: boolean;
  pagesFetched: number;
}> {
  const client = getClient();
  const deadlineMs = Date.now() + TOOL_DEADLINE_MS;
  const fingerprint = filterFingerprint(filterFingerprintInput(options.filters));

  let pageCursor: string | null = null;
  let offset = 0;
  if (options.cursor) {
    const decoded = decodeCursor(options.cursor, fingerprint);
    pageCursor = decoded.c;
    offset = decoded.o;
  }

  const seen = new Set<string>();
  const matches: Lead[] = [];
  let scanned = 0;
  let pagesFetched = 0;

  // Opaque cursor fields: c = upstream cursor used to fetch the page being
  // walked (null for the first page), o = index into that page's filtered
  // unique matches. Implementation: fetch pages; filter+dedupe; skip the
  // resume offset on the first page of this call; emit until limit.

  let resumeOffset = offset;

  while (pagesFetched < MAX_SCAN_PAGES) {
    if (Date.now() >= deadlineMs) {
      break;
    }

    const page = await client.listLeads({
      limit: SCAN_PAGE_SIZE,
      cursor: pageCursor,
      deadlineMs,
    });
    pagesFetched += 1;

    const pageMatches: Lead[] = [];
    let passedOlderCutoff = false;

    for (const lead of page.data) {
      scanned += 1;
      if (seen.has(lead.id)) continue;
      seen.add(lead.id);

      if (options.stopOnOlderThanSince && options.filters.sinceMs !== undefined) {
        const routed = lead.routed_at ? Date.parse(lead.routed_at) : Number.NaN;
        if (!Number.isNaN(routed) && routed < options.filters.sinceMs) {
          passedOlderCutoff = true;
        }
      }

      if (matchesFilters(lead, options.filters)) {
        pageMatches.push(lead);
      }
    }

    const start = resumeOffset;
    resumeOffset = 0;
    for (let i = start; i < pageMatches.length; i += 1) {
      matches.push(pageMatches[i]!);
      if (options.collectAllMatches || matches.length < options.limit) continue;

      // Filled the output limit. Point the continuation cursor at the next
      // item not yet returned (same page, or the next upstream page).
      if (i + 1 < pageMatches.length) {
        return {
          matches,
          next_cursor: encodeCursor({ v: 1, c: pageCursor, o: i + 1, f: fingerprint }),
          scanned,
          truncated: true,
          pagesFetched,
        };
      }
      if (page.next_cursor) {
        return {
          matches,
          next_cursor: encodeCursor({ v: 1, c: page.next_cursor, o: 0, f: fingerprint }),
          scanned,
          truncated: true,
          pagesFetched,
        };
      }
      return {
        matches,
        next_cursor: null,
        scanned,
        truncated: false,
        pagesFetched,
      };
    }

    if (passedOlderCutoff && options.stopOnOlderThanSince) {
      // Ordering is newest-first; older leads follow. Stop scanning.
      return {
        matches,
        next_cursor: null,
        scanned,
        truncated: false,
        pagesFetched,
      };
    }

    if (!page.next_cursor) {
      return {
        matches,
        next_cursor: null,
        scanned,
        truncated: false,
        pagesFetched,
      };
    }

    // Advance to next upstream page.
    pageCursor = page.next_cursor;
  }

  // Exhausted scan budget (or deadline) with more pages possibly remaining.
  return {
    matches,
    next_cursor: pageCursor
      ? encodeCursor({ v: 1, c: pageCursor, o: 0, f: fingerprint })
      : null,
    scanned,
    truncated: true,
    pagesFetched,
  };
}

function defaultSinceMs(): number {
  return Date.now() - 7 * 24 * 60 * 60 * 1000;
}

/**
 * Domain handler for the five MSProspector tools.
 * Failures become `{ isError: true }` results; vendor failures include the
 * HTTP status and a redacted fixed message.
 */
export const signalsHandler: DomainHandler = {
  tools: [
    tool(
      "msprospector_list_signals",
      `List MSProspector lead signals from the customer's feed (newest first). ` +
        `Filters (min_score, hot_only, signal_type, company, company_domain, state, city, since, until) ` +
        `are applied client-side over a bounded scan of up to 500 recent leads. ` +
        `Contact details and company phone are omitted from list results — use msprospector_get_signal for the full lead. ` +
        `Results include scanned, truncated, and next_cursor for continuation. ` +
        UNTRUSTED_LEAD_NOTICE,
      {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 25,
          description: "Maximum leads to return (1–100, default 25).",
        },
        cursor: {
          type: "string",
          description: "Opaque continuation cursor from a previous list response.",
        },
        min_score: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "Minimum signal score (inclusive).",
        },
        hot_only: {
          type: "boolean",
          description: "When true, only leads with score >= 85.",
        },
        signal_type: {
          type: "string",
          description: "Exact signal type match (case-insensitive).",
        },
        company: {
          type: "string",
          description: "Case-insensitive substring match on company name.",
        },
        company_domain: {
          type: "string",
          description: "Exact company domain match (case-insensitive).",
        },
        state: {
          type: "string",
          description: "Exact state match (case-insensitive).",
        },
        city: {
          type: "string",
          description: "Exact city match (case-insensitive).",
        },
        since: {
          type: "string",
          description: "Inclusive lower bound on routed_at (ISO 8601).",
        },
        until: {
          type: "string",
          description: "Exclusive upper bound on routed_at (ISO 8601).",
        },
        sort: {
          type: "string",
          enum: ["newest"],
          description: "Sort order. Only newest is supported (vendor feed order).",
        },
      },
    ),
    tool(
      "msprospector_get_signal",
      `Get one MSProspector lead by id, including contact details and recommended pitch. ` +
        UNTRUSTED_LEAD_NOTICE,
      {
        id: {
          type: "string",
          minLength: 1,
          description: "Lead id from the MSProspector feed.",
        },
      },
      ["id"],
    ),
    tool(
      "msprospector_list_territories",
      `Group recently observed MSProspector leads by state and city (and metro when available). ` +
        `These are locations observed in scanned leads, not configured MSProspector territories. ` +
        `Scans up to 500 recent leads. ` +
        UNTRUSTED_LEAD_NOTICE,
      {
        since: {
          type: "string",
          description: "Inclusive lower bound on routed_at (ISO 8601).",
        },
        until: {
          type: "string",
          description: "Exclusive upper bound on routed_at (ISO 8601).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 50,
          description: "Maximum territory groups to return (1–100, default 50).",
        },
      },
    ),
    tool(
      "msprospector_get_summary",
      `Summarize MSProspector leads for a period (default last 7 days) from a bounded scan ` +
        `of up to 500 recent leads. When truncated, the summary covers only the most recent scanned leads. ` +
        UNTRUSTED_LEAD_NOTICE,
      {
        since: {
          type: "string",
          description: "Inclusive lower bound on routed_at (ISO 8601). Defaults to 7 days ago.",
        },
        until: {
          type: "string",
          description: "Exclusive upper bound on routed_at (ISO 8601).",
        },
      },
    ),
    tool(
      "msprospector_get_status",
      `Check MSProspector API connectivity with the configured key. ` +
        `Returns connection health and whether any leads are available, without returning lead content. ` +
        UNTRUSTED_LEAD_NOTICE,
      {},
    ),
  ],

  async handle(name, args) {
    try {
      switch (name) {
        case "msprospector_list_signals":
          return await handleListSignals(args);
        case "msprospector_get_signal":
          return await handleGetSignal(args);
        case "msprospector_list_territories":
          return await handleListTerritories(args);
        case "msprospector_get_summary":
          return await handleGetSummary(args);
        case "msprospector_get_status":
          return await handleGetStatus(args);
        default:
          return toolError(`Unknown tool: ${name}`);
      }
    } catch (error) {
      if (error instanceof MSProspectorApiError) {
        return toolError(`${error.message} (HTTP ${error.status})`);
      }
      const message = error instanceof Error ? error.message : String(error);
      return toolError(message);
    }
  },
};

async function handleListSignals(args: Record<string, unknown>) {
  rejectUnknownArgs(args, LIST_ARGS);
  const sort = optionalString(args, "sort") ?? "newest";
  if (sort !== "newest") {
    throw new Error('sort must be "newest" (score sorting is not supported in v1)');
  }
  const limit = optionalInt(args, "limit", 1, 100, 25) ?? 25;
  const cursor = optionalString(args, "cursor");
  const filters = parseListFilters(args);
  if (filters.sinceMs !== undefined && filters.untilMs !== undefined && filters.sinceMs >= filters.untilMs) {
    throw new Error("since must be earlier than until");
  }

  const result = await scanLeads({
    filters,
    limit,
    cursor,
    stopOnOlderThanSince: filters.sinceMs !== undefined,
  });

  return json({
    signals: result.matches.map(toListSignal),
    next_cursor: result.next_cursor,
    scanned: result.scanned,
    truncated: result.truncated,
    sort: "newest",
  });
}

async function handleGetSignal(args: Record<string, unknown>) {
  rejectUnknownArgs(args, GET_ARGS);
  const id = requiredString(args, "id");
  const client = getClient();
  const lead = await client.getLead(id);
  return json({ signal: toFullSignal(lead) });
}

async function handleListTerritories(args: Record<string, unknown>) {
  rejectUnknownArgs(args, TERRITORY_ARGS);
  const limit = optionalInt(args, "limit", 1, 100, 50) ?? 50;
  const filters: ListFilters = {
    sinceMs: optionalIsoMs(args, "since"),
    untilMs: optionalIsoMs(args, "until"),
  };
  if (filters.sinceMs !== undefined && filters.untilMs !== undefined && filters.sinceMs >= filters.untilMs) {
    throw new Error("since must be earlier than until");
  }

  const result = await scanLeads({
    filters,
    limit: Number.MAX_SAFE_INTEGER,
    collectAllMatches: true,
    stopOnOlderThanSince: filters.sinceMs !== undefined,
  });

  type Group = {
    state: string;
    city: string;
    metro: string | null;
    signal_count: number;
    hot_count: number;
    score_sum: number;
    score_count: number;
    latest_routed_at: string | null;
  };

  const groups = new Map<string, Group>();
  for (const lead of result.matches) {
    const state = (lead.company?.state ?? "").trim() || "unknown";
    const city = (lead.company?.city ?? "").trim() || "unknown";
    const metro = lead.company?.metro ?? null;
    const key = `${state.toLowerCase()}|${city.toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        state,
        city,
        metro: typeof metro === "string" ? metro : null,
        signal_count: 0,
        hot_count: 0,
        score_sum: 0,
        score_count: 0,
        latest_routed_at: null,
      };
      groups.set(key, group);
    }
    group.signal_count += 1;
    const score = lead.signal?.score;
    if (typeof score === "number") {
      group.score_sum += score;
      group.score_count += 1;
      if (score >= HOT_SCORE) group.hot_count += 1;
    }
    const routed = lead.routed_at ?? null;
    if (routed && (!group.latest_routed_at || routed > group.latest_routed_at)) {
      group.latest_routed_at = routed;
    }
    if (!group.metro && typeof metro === "string") group.metro = metro;
  }

  const territories = [...groups.values()]
    .map((g) => ({
      state: g.state,
      city: g.city,
      metro: g.metro,
      signal_count: g.signal_count,
      hot_count: g.hot_count,
      average_score: g.score_count ? Math.round((g.score_sum / g.score_count) * 100) / 100 : null,
      latest_routed_at: g.latest_routed_at,
    }))
    .sort((a, b) => b.signal_count - a.signal_count || a.state.localeCompare(b.state) || a.city.localeCompare(b.city))
    .slice(0, limit);

  return json({
    territories,
    note: "Observed locations from scanned leads, not configured MSProspector territories.",
    scanned: result.scanned,
    truncated: result.truncated,
    next_cursor: result.next_cursor,
  });
}

async function handleGetSummary(args: Record<string, unknown>) {
  rejectUnknownArgs(args, SUMMARY_ARGS);
  const untilMs = optionalIsoMs(args, "until");
  const sinceMs = optionalIsoMs(args, "since") ?? defaultSinceMs();
  if (untilMs !== undefined && sinceMs >= untilMs) {
    throw new Error("since must be earlier than until");
  }

  const filters: ListFilters = { sinceMs, untilMs };
  const result = await scanLeads({
    filters,
    limit: Number.MAX_SAFE_INTEGER,
    collectAllMatches: true,
    stopOnOlderThanSince: true,
  });

  const byType = new Map<string, number>();
  const byCompany = new Map<string, number>();
  const byState = new Map<string, number>();
  let hot = 0;
  let latest: string | null = null;

  for (const lead of result.matches) {
    const type = lead.signal?.type ?? "unknown";
    byType.set(type, (byType.get(type) ?? 0) + 1);
    const company = lead.company?.name ?? "unknown";
    byCompany.set(company, (byCompany.get(company) ?? 0) + 1);
    const state = (lead.company?.state ?? "").trim() || "unknown";
    byState.set(state, (byState.get(state) ?? 0) + 1);
    const score = lead.signal?.score;
    if (typeof score === "number" && score >= HOT_SCORE) hot += 1;
    if (lead.routed_at && (!latest || lead.routed_at > latest)) latest = lead.routed_at;
  }

  const top = (map: Map<string, number>, n: number) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, n)
      .map(([name, count]) => ({ name, count }));

  return json({
    period: {
      since: new Date(sinceMs).toISOString(),
      until: untilMs !== undefined ? new Date(untilMs).toISOString() : null,
    },
    total_signals: result.matches.length,
    hot_signals: hot,
    by_signal_type: Object.fromEntries(byType),
    top_companies: top(byCompany, 10),
    top_states: top(byState, 10),
    latest_routed_at: latest,
    scanned: result.scanned,
    truncated: result.truncated,
    coverage_note: result.truncated
      ? "Summary covers only the most recent 500 scanned leads; older matching leads may exist."
      : null,
  });
}

async function handleGetStatus(_args: Record<string, unknown>) {
  rejectUnknownArgs(_args, STATUS_ARGS);
  const client = getClient();
  const page = await client.listLeads({ limit: 1 });
  return json({
    status: "ok",
    connected: true,
    leads_available: page.data.length > 0,
    upstream: "https://msprospector.com/api/v1/leads",
  });
}

/** Exported for tests that need to craft cursors. */
export function makeCursor(partial: Omit<ScanCursor, "v"> & { v?: 1 }): string {
  return encodeCursor({ v: 1, ...partial });
}
