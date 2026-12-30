/**
 * Stateless MSProspector Lead API client.
 *
 * Fixed origin https://msprospector.com. Never follows redirects. Never logs
 * or returns the API key. Maps 401/403/404 to clear operator messages and
 * retries a GET once for 429/5xx when within the overall deadline.
 *
 * Upstream and transport error text is never forwarded into tool output —
 * fixed messages only — so a malformed Authorization header echo or vendor
 * error body cannot leak credentials or untrusted upstream text.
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

/**
 * Hard cap on a single upstream response body (bytes). Lead pages of 100 are
 * well under this; anything larger is treated as a failed upstream response.
 */
export const MAX_RESPONSE_BYTES = 1_048_576;

/** Lead ids accepted for path construction: letters, digits, underscore, hyphen. */
export const LEAD_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Company fields returned on a lead. Free-text values are untrusted. */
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

/** Signal fields returned on a lead. Summaries and pitches are untrusted. */
export interface LeadSignal {
  type?: string | null;
  summary?: string | null;
  score?: number | null;
  tier?: string | null;
  categories?: string[] | null;
  source_url?: string | null;
  recommended_pitch?: string | null;
}

/**
 * Contact person on a lead. Returned only by get-lead; omitted from list views.
 * These fields are personal data.
 */
export interface LeadContact {
  name?: string | null;
  title?: string | null;
  email?: string | null;
  email_verified?: boolean | null;
  phone?: string | null;
  linkedin?: string | null;
}

/**
 * One MSProspector lead after response validation.
 * `id` is required; other objects may be null when the vendor omits them.
 */
export interface Lead {
  id: string;
  routed_at?: string | null;
  company?: LeadCompany | null;
  signal?: LeadSignal | null;
  contact?: LeadContact | null;
  disposition?: string | null;
  feed_url?: string | null;
}

/**
 * Normalized list-leads payload. `data` is always an array after validation;
 * `next_cursor` is null when the vendor reports no further page.
 */
export interface ListLeadsResponse {
  data: Lead[];
  next_cursor: string | null;
}

/** Normalized get-lead payload. `data` is a single validated lead. */
export interface GetLeadResponse {
  data: Lead;
}

/**
 * Operator-facing API failure. `status` is the vendor HTTP status (or a local
 * 4xx/5xx stand-in). `message` is a fixed string and never includes upstream
 * body text or credentials.
 */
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

/**
 * Constructor options for {@link MSProspectorClient}.
 * `apiKey` is copied onto the instance and used for the lifetime of that
 * client; callers must not reuse a client across tenants.
 */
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

/**
 * Validate a lead id before path construction.
 * Rejects `.`, `..`, empty, and anything outside [A-Za-z0-9_-].
 */
export function assertValidLeadId(id: string): void {
  if (!id || id === "." || id === ".." || !LEAD_ID_PATTERN.test(id)) {
    throw new MSProspectorApiError(
      400,
      "bad_request",
      "Lead id must contain only letters, digits, underscores, and hyphens",
    );
  }
}

/** Map HTTP status to a fixed operator message. Never includes upstream body text. */
function mapStatusError(status: number): MSProspectorApiError {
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
        "MSProspector rejected the request (bad parameter)",
      );
    default:
      return new MSProspectorApiError(
        status,
        "upstream",
        `MSProspector API error (${status})`,
      );
  }
}

/** Cancel an unread response body so error/redirect handling does not leak sockets. */
async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Fixed diagnostic only — never log the raw cancel error, URL, or credentials.
    console.error(
      `msprospector-mcp: failed to cancel upstream response body (HTTP ${response.status})`,
    );
  }
}

/**
 * Read an upstream response body with a hard byte cap.
 * Fails cleanly when Content-Length or streamed bytes exceed the limit.
 */
export async function readResponseText(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      // Drain/cancel so the connection can close promptly.
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel failures
      }
      throw new MSProspectorApiError(
        502,
        "upstream",
        "MSProspector response exceeded size limit",
      );
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel failures
    }
  }

  if (exceeded) {
    throw new MSProspectorApiError(
      502,
      "upstream",
      "MSProspector response exceeded size limit",
    );
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

/**
 * Stateless Lead API client. Holds the API key for this instance only and
 * validates list/get JSON after a successful bounded body read.
 */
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
   * GET /api/v1/leads/{id}. The id is validated then encoded as a single path segment.
   * @throws MSProspectorApiError on invalid id or non-2xx after retries.
   */
  async getLead(id: string, deadlineMs?: number): Promise<Lead> {
    assertValidLeadId(id);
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
          await discardResponseBody(response);
          throw new MSProspectorApiError(
            response.status || 302,
            "upstream",
            "MSProspector redirected the request; redirects are refused",
          );
        }

        // Map/retry error statuses before reading the body so an oversized
        // 401/503 cannot be rewritten into a 502 size-limit failure.
        if (!response.ok) {
          await discardResponseBody(response);
          const retryable = response.status === 429 || response.status >= 500;
          if (retryable && attempt < 2) {
            const delay = Math.min(250, Math.max(0, deadlineMs - this.now() - 50));
            if (delay > 0) await this.sleep(delay);
            lastError = mapStatusError(response.status);
            continue;
          }
          throw mapStatusError(response.status);
        }

        const bodyText = await readResponseText(response);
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
        // Never forward raw transport/header error text — Node can echo the
        // Authorization value when the header contains invalid characters.
        lastError = error;
        if (attempt < 2) {
          const delay = Math.min(250, Math.max(0, deadlineMs - this.now() - 50));
          if (delay > 0) await this.sleep(delay);
          continue;
        }
        throw new MSProspectorApiError(502, "upstream", "MSProspector request failed");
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
  if (!Array.isArray(json.data)) {
    throw new MSProspectorApiError(
      502,
      "upstream",
      "MSProspector list response data was not an array",
    );
  }
  const data = json.data;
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
