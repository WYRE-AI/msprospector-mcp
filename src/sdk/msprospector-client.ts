/**
 * Stateless MSProspector Lead API client.
 *
 * Fixed origin https://msprospector.com. Never follows redirects. Never logs
 * or returns the API key. Maps 401/403/404 to clear operator messages and
 * retries a GET once for 429/5xx when within the overall deadline.
 */

export const MSPROSPECTOR_ORIGIN = "https://msprospector.com";

/** Per-request upstream timeout (SPEC Section 12). */
export const UPSTREAM_REQUEST_TIMEOUT_MS = 8_000;

/** Overall tool-call deadline (SPEC Section 12). */
export const TOOL_DEADLINE_MS = 20_000;

/** Max upstream pages scanned for filtered list/summary/territory tools. */
export const MAX_SCAN_PAGES = 5;

/** Upstream page size used when scanning. */
export const SCAN_PAGE_SIZE = 100;

export interface LeadCompany {
  name?: string | null;
  domain?: string | null;
  linkedin?: string | null;
  phone?: string | null;
  city?: string | null;
  state?: string | null;
  metro?: string | null;
  industry?: string | null;
  employee_count?: number | null;
}

export interface LeadSignal {
  type?: string | null;
  summary?: string | null;
  score?: number | null;
  tier?: string | null;
  categories?: string[] | null;
  source_url?: string | null;
  recommended_pitch?: string | null;
}

export interface LeadContact {
  name?: string | null;
  title?: string | null;
  email?: string | null;
  email_verified?: boolean | null;
  phone?: string | null;
  linkedin?: string | null;
}

export interface Lead {
  id: string;
  routed_at?: string | null;
  company?: LeadCompany | null;
  signal?: LeadSignal | null;
  contact?: LeadContact | null;
  disposition?: string | null;
  feed_url?: string | null;
}

export interface ListLeadsResponse {
  data: Lead[];
  next_cursor: string | null;
}

export interface GetLeadResponse {
  data: Lead;
}

export class MSProspectorApiError extends Error {
  readonly status: number;
  readonly code: "unauthorized" | "forbidden" | "not_found" | "bad_request" | "upstream";

  constructor(
    status: number,
    code: MSProspectorApiError["code"],
    message: string,
  ) {
    super(message);
    this.name = "MSProspectorApiError";
    this.status = status;
    this.code = code;
  }
}

export interface MSProspectorClientOptions {
  apiKey: string;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable sleep for retry tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Override now() for deadline tests. */
  now?: () => number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapStatusError(status: number, bodyText: string): MSProspectorApiError {
  let upstreamMessage: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      upstreamMessage = parsed.error.trim();
    }
  } catch {
    // ignore non-JSON bodies
  }

  switch (status) {
    case 401:
      return new MSProspectorApiError(
        401,
        "unauthorized",
        "Reconnect MSProspector with a valid API key",
      );
    case 403:
      return new MSProspectorApiError(
        403,
        "forbidden",
        "The MSProspector subscription has ended or API access is unavailable",
      );
    case 404:
      return new MSProspectorApiError(404, "not_found", "Lead not found");
    case 400:
      return new MSProspectorApiError(
        400,
        "bad_request",
        upstreamMessage ?? "MSProspector rejected the request (bad parameter)",
      );
    default:
      return new MSProspectorApiError(
        status,
        "upstream",
        upstreamMessage
          ? `MSProspector API error (${status}): ${upstreamMessage}`
          : `MSProspector API error (${status})`,
      );
  }
}

export class MSProspectorClient {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: MSProspectorClientOptions) {
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? sleepMs;
    this.now = options.now ?? Date.now;
  }

  /**
   * GET /api/v1/leads with optional limit and cursor.
   * @throws MSProspectorApiError on non-2xx after retries.
   */
  async listLeads(options: {
    limit?: number;
    cursor?: string | null;
    deadlineMs?: number;
  } = {}): Promise<ListLeadsResponse> {
    const params = new URLSearchParams();
    const limit = options.limit ?? 50;
    params.set("limit", String(limit));
    if (options.cursor) params.set("cursor", options.cursor);

    const path = `/api/v1/leads?${params.toString()}`;
    const json = await this.getJson(path, options.deadlineMs);
    return normalizeListResponse(json);
  }

  /**
   * GET /api/v1/leads/{id}. The id is encoded as a single path segment.
   * @throws MSProspectorApiError on non-2xx after retries.
   */
  async getLead(id: string, deadlineMs?: number): Promise<Lead> {
    const encoded = encodeURIComponent(id);
    const json = await this.getJson(`/api/v1/leads/${encoded}`, deadlineMs);
    return normalizeGetResponse(json);
  }

  private async getJson(path: string, deadlineMs = this.now() + TOOL_DEADLINE_MS): Promise<unknown> {
    const url = `${MSPROSPECTOR_ORIGIN}${path}`;
    let attempt = 0;
    let lastError: unknown;

    while (attempt < 2) {
      attempt += 1;
      const remaining = deadlineMs - this.now();
      if (remaining <= 0) {
        throw new MSProspectorApiError(
          504,
          "upstream",
          "MSProspector request deadline exceeded",
        );
      }

      const timeoutMs = Math.min(UPSTREAM_REQUEST_TIMEOUT_MS, remaining);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: "application/json",
          },
          redirect: "error",
          signal: controller.signal,
        });

        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          throw new MSProspectorApiError(
            response.status || 302,
            "upstream",
            "MSProspector redirected the request; redirects are refused",
          );
        }

        const bodyText = await response.text();

        if (response.ok) {
          if (!bodyText.trim()) return {};
          try {
            return JSON.parse(bodyText) as unknown;
          } catch {
            throw new MSProspectorApiError(
              response.status,
              "upstream",
              "MSProspector returned invalid JSON",
            );
          }
        }

        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < 2) {
          const delay = Math.min(250, Math.max(0, deadlineMs - this.now() - 50));
          if (delay > 0) await this.sleep(delay);
          lastError = mapStatusError(response.status, bodyText);
          continue;
        }

        throw mapStatusError(response.status, bodyText);
      } catch (error) {
        if (error instanceof MSProspectorApiError) throw error;
        if (error instanceof TypeError && /redirect/i.test(error.message)) {
          throw new MSProspectorApiError(
            302,
            "upstream",
            "MSProspector redirected the request; redirects are refused",
          );
        }
        if (
          error instanceof Error &&
          (error.name === "AbortError" || /aborted/i.test(error.message))
        ) {
          throw new MSProspectorApiError(
            504,
            "upstream",
            "MSProspector request timed out",
          );
        }
        lastError = error;
        if (attempt < 2) {
          const delay = Math.min(250, Math.max(0, deadlineMs - this.now() - 50));
          if (delay > 0) await this.sleep(delay);
          continue;
        }
        throw new MSProspectorApiError(
          502,
          "upstream",
          error instanceof Error ? `MSProspector request failed: ${error.message}` : "MSProspector request failed",
        );
      } finally {
        clearTimeout(timer);
      }
    }

    if (lastError instanceof MSProspectorApiError) throw lastError;
    throw new MSProspectorApiError(502, "upstream", "MSProspector request failed");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeListResponse(json: unknown): ListLeadsResponse {
  if (!isObject(json)) {
    throw new MSProspectorApiError(502, "upstream", "MSProspector list response was not an object");
  }
  const data = Array.isArray(json.data) ? json.data : [];
  const leads: Lead[] = [];
  for (const item of data) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id) continue;
    leads.push(item as unknown as Lead);
  }
  const next =
    json.next_cursor === null || json.next_cursor === undefined
      ? null
      : typeof json.next_cursor === "string"
        ? json.next_cursor
        : String(json.next_cursor);
  return { data: leads, next_cursor: next };
}

function normalizeGetResponse(json: unknown): Lead {
  if (!isObject(json) || !isObject(json.data)) {
    throw new MSProspectorApiError(502, "upstream", "MSProspector lead response was not an object");
  }
  const lead = json.data;
  if (typeof lead.id !== "string" || !lead.id) {
    throw new MSProspectorApiError(502, "upstream", "MSProspector lead response missing id");
  }
  return lead as unknown as Lead;
}
