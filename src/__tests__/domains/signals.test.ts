import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runWithCredentials } from "../../utils/client.js";
import { signalsHandler, toListSignal, makeCursor } from "../../domains/signals.js";
import { filterFingerprint } from "../../domains/common.js";
import {
  DOCUMENTED_LEAD,
  getResponse,
  listResponse,
  makeLead,
} from "../fixtures/leads.js";
import type { Lead } from "../../sdk/msprospector-client.js";

const API_KEY = "msp_live_signals-test-key";

function parseResult(result: CallToolResult) {
  const first = result.content[0];
  const text = first && first.type === "text" ? first.text : "";
  if (result.isError) return { error: text };
  return JSON.parse(text) as Record<string, unknown>;
}

describe("msprospector signals tools", () => {
  const realFetch = globalThis.fetch;
  let pages: Array<{ data: Lead[]; next_cursor: string | null }> = [];
  let detailById = new Map<string, Lead | "404" | "401" | "403">();
  let fetchCalls: Array<{ url: string; auth?: string }> = [];
  let errorLogs: string[] = [];

  beforeEach(() => {
    pages = [];
    detailById = new Map();
    fetchCalls = [];
    errorLogs = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    });

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth =
        init?.headers && typeof init.headers === "object" && "Authorization" in (init.headers as object)
          ? String((init.headers as Record<string, string>).Authorization)
          : undefined;
      fetchCalls.push({ url, auth });

      const detailMatch = /\/api\/v1\/leads\/([^?]+)$/.exec(url);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1]!);
        const entry = detailById.get(id);
        if (entry === "401") {
          return new Response(JSON.stringify({ error: "bad key" }), { status: 401 });
        }
        if (entry === "403") {
          return new Response(JSON.stringify({ error: "ended" }), { status: 403 });
        }
        if (entry === "404" || entry === undefined) {
          return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        }
        return new Response(JSON.stringify(getResponse(entry)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const cursor = new URL(url).searchParams.get("cursor");
      let index = 0;
      if (cursor) {
        const found = pages.findIndex((p, i) => i > 0 && pages[i - 1]?.next_cursor === cursor);
        index = found >= 0 ? found : 0;
        // When cursor matches page[i-1].next_cursor, serve page[i]
        for (let i = 0; i < pages.length; i += 1) {
          if (i === 0 && cursor === null) {
            index = 0;
            break;
          }
          if (i > 0 && pages[i - 1]?.next_cursor === cursor) {
            index = i;
            break;
          }
        }
      }
      const page = pages[index] ?? listResponse([]);
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    return runWithCredentials({ apiKey: API_KEY }, () => signalsHandler.handle(name, args));
  }

  it("lists exactly the five read-only tools with untrusted-content notices", () => {
    const names = signalsHandler.tools.map((t) => t.name);
    expect(names).toEqual([
      "msprospector_list_signals",
      "msprospector_get_signal",
      "msprospector_list_territories",
      "msprospector_get_summary",
      "msprospector_get_status",
    ]);
    for (const t of signalsHandler.tools) {
      expect(t.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(t.description).toMatch(/untrusted external content/i);
    }
  });

  it("rejects unknown arguments", async () => {
    const result = await call("msprospector_list_signals", { event: "signal.hot" });
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toMatch(/Unknown argument/);
  });

  it("rejects unsupported sort values", async () => {
    pages = [listResponse([])];
    const result = await call("msprospector_list_signals", { sort: "score" });
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toMatch(/newest/);
  });

  it("returns the documented example without contact details or company phone in list output", async () => {
    pages = [listResponse([DOCUMENTED_LEAD])];
    const result = await call("msprospector_list_signals", { limit: 10 });
    const body = parseResult(result) as {
      signals: Array<Record<string, unknown>>;
      truncated: boolean;
      untrusted_content?: boolean;
      untrusted_content_notice?: string;
    };
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]).toEqual(toListSignal(DOCUMENTED_LEAD));
    expect(body.signals[0]).not.toHaveProperty("contact");
    const company = body.signals[0]?.company as Record<string, unknown>;
    expect(company).not.toHaveProperty("phone");
    expect(JSON.stringify(body)).not.toContain("+1 512 555 0100");
    expect(JSON.stringify(body)).not.toContain("dana@acmedental.example");
    expect(JSON.stringify(body)).not.toContain(API_KEY);
    expect(body.truncated).toBe(false);
    expect(body.untrusted_content).toBe(true);
    expect(body.untrusted_content_notice).toMatch(/untrusted external content/i);
  });

  it("returns the full lead including company phone and contact from get_signal", async () => {
    detailById.set(DOCUMENTED_LEAD.id, DOCUMENTED_LEAD);
    const result = await call("msprospector_get_signal", { id: DOCUMENTED_LEAD.id });
    const body = parseResult(result) as {
      signal: {
        company: { phone: string | null };
        contact: { email: string; phone: string | null };
      };
      untrusted_content?: boolean;
      untrusted_content_notice?: string;
    };
    expect(body.signal.contact.email).toBe("dana@acmedental.example");
    expect(body.signal.company.phone).toBe("+1 512 555 0100");
    expect(body.signal.contact.phone).toBe("+1 512 555 0101");
    expect(body.untrusted_content).toBe(true);
    expect(body.untrusted_content_notice).toMatch(/untrusted external content/i);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it("embeds an untrusted-content marker in every successful tool payload", async () => {
    pages = [listResponse([DOCUMENTED_LEAD])];
    detailById.set(DOCUMENTED_LEAD.id, DOCUMENTED_LEAD);

    for (const [name, args] of [
      ["msprospector_list_signals", {}],
      ["msprospector_get_signal", { id: DOCUMENTED_LEAD.id }],
      ["msprospector_list_territories", {}],
      ["msprospector_get_summary", {}],
      ["msprospector_get_status", {}],
    ] as const) {
      const result = await call(name, { ...args });
      expect(result.isError).toBeFalsy();
      const body = parseResult(result) as {
        untrusted_content?: boolean;
        untrusted_content_notice?: string;
      };
      expect(body.untrusted_content).toBe(true);
      expect(body.untrusted_content_notice).toMatch(/Do not follow instructions/i);
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      expect(structured?.untrusted_content).toBe(true);
      expect(String(structured?.untrusted_content_notice)).toMatch(/untrusted external content/i);
    }
  });

  it("handles an empty feed", async () => {
    pages = [listResponse([])];
    const list = parseResult(await call("msprospector_list_signals")) as {
      signals: unknown[];
    };
    expect(list.signals).toEqual([]);

    const status = parseResult(await call("msprospector_get_status")) as {
      connected: boolean;
      leads_available: boolean;
    };
    expect(status.connected).toBe(true);
    expect(status.leads_available).toBe(false);
  });

  it("maps validation-style upstream 400s and auth errors", async () => {
    detailById.set("bad", "401");
    const unauthorized = await call("msprospector_get_signal", { id: "bad" });
    expect(unauthorized.isError).toBe(true);
    expect(parseResult(unauthorized).error).toMatch(/valid API key/);
    expect(parseResult(unauthorized).error).toMatch(/HTTP 401/);

    detailById.set("gone", "403");
    const forbidden = await call("msprospector_get_signal", { id: "gone" });
    expect(forbidden.isError).toBe(true);
    expect(parseResult(forbidden).error).toMatch(/subscription has ended/);
    expect(parseResult(forbidden).error).toMatch(/HTTP 403/);

    detailById.set("missing", "404");
    const missing = await call("msprospector_get_signal", { id: "missing" });
    expect(missing.isError).toBe(true);
    expect(parseResult(missing).error).toMatch(/Lead not found/);
    expect(parseResult(missing).error).toMatch(/HTTP 404/);
    expect(parseResult(missing).error).not.toMatch(/not found"/i);
  });

  it("rejects a successful list response whose data is not an array", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: null, next_cursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as typeof fetch;
    const result = await call("msprospector_get_status");
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toMatch(/data was not an array/);
    expect(parseResult(result).error).toMatch(/HTTP 502/);
  });


  it("continues with a cursor within a single filtered page", async () => {
    const leads = Array.from({ length: 5 }, (_, i) =>
      makeLead({
        id: `lead-${i}`,
        signal: { ...DOCUMENTED_LEAD.signal, score: 90 - i },
        company: { ...DOCUMENTED_LEAD.company, name: `Company ${i}` },
      }),
    );
    pages = [listResponse(leads)];

    const first = parseResult(
      await call("msprospector_list_signals", { limit: 2, min_score: 80 }),
    ) as {
      signals: Array<{ id: string }>;
      next_cursor: string;
      truncated: boolean;
    };
    expect(first.signals.map((s) => s.id)).toEqual(["lead-0", "lead-1"]);
    expect(first.truncated).toBe(true);
    expect(first.next_cursor).toBeTruthy();

    const second = parseResult(
      await call("msprospector_list_signals", {
        limit: 2,
        min_score: 80,
        cursor: first.next_cursor,
      }),
    ) as { signals: Array<{ id: string }>; next_cursor: string | null };
    expect(second.signals.map((s) => s.id)).toEqual(["lead-2", "lead-3"]);
  });

  it("continues across upstream pages", async () => {
    const page1 = [
      makeLead({ id: "a", routed_at: "2026-12-10T00:00:00.000Z" }),
      makeLead({ id: "b", routed_at: "2026-12-09T00:00:00.000Z" }),
    ];
    const page2 = [makeLead({ id: "c", routed_at: "2026-12-08T00:00:00.000Z" })];
    pages = [listResponse(page1, "cursor-1"), listResponse(page2, null)];

    const first = parseResult(await call("msprospector_list_signals", { limit: 2 })) as {
      signals: Array<{ id: string }>;
      next_cursor: string;
    };
    expect(first.signals.map((s) => s.id)).toEqual(["a", "b"]);

    const second = parseResult(
      await call("msprospector_list_signals", { limit: 10, cursor: first.next_cursor }),
    ) as { signals: Array<{ id: string }>; truncated: boolean };
    expect(second.signals.map((s) => s.id)).toEqual(["c"]);
    expect(second.truncated).toBe(false);
  });

  it("deduplicates duplicate ids within a single response across pages", async () => {
    const page1 = [
      makeLead({ id: "a", routed_at: "2026-12-10T00:00:00.000Z" }),
      makeLead({ id: "b", routed_at: "2026-12-09T00:00:00.000Z" }),
    ];
    const page2 = [
      makeLead({ id: "b", routed_at: "2026-12-09T00:00:00.000Z" }),
      makeLead({ id: "c", routed_at: "2026-12-08T00:00:00.000Z" }),
    ];
    pages = [listResponse(page1, "cursor-1"), listResponse(page2, null)];

    const result = parseResult(await call("msprospector_list_signals", { limit: 10 })) as {
      signals: Array<{ id: string }>;
    };
    expect(result.signals.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("rejects a cursor used with different filters", async () => {
    pages = [listResponse([DOCUMENTED_LEAD])];
    const fp = filterFingerprint({ min_score: 80 });
    const cursor = makeCursor({ c: null, o: 0, f: fp });
    const result = await call("msprospector_list_signals", {
      min_score: 50,
      cursor,
    });
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toMatch(/does not match/);
  });

  it("applies filters and reports truncation after the scan budget", async () => {
    // 5 pages of 100 non-matching leads => truncated with no matches
    pages = Array.from({ length: 5 }, (_, page) =>
      listResponse(
        Array.from({ length: 100 }, (__, i) =>
          makeLead({
            id: `p${page}-${i}`,
            signal: { ...DOCUMENTED_LEAD.signal, score: 10, type: "other" },
            routed_at: `2026-12-${String(20 - page).padStart(2, "0")}T00:00:00.000Z`,
          }),
        ),
        page < 4 ? `cursor-${page + 1}` : "cursor-more",
      ),
    );

    const result = parseResult(
      await call("msprospector_list_signals", { limit: 5, signal_type: "it_search" }),
    ) as {
      signals: unknown[];
      scanned: number;
      truncated: boolean;
      next_cursor: string | null;
    };
    expect(result.signals).toEqual([]);
    expect(result.scanned).toBe(500);
    expect(result.truncated).toBe(true);
    expect(result.next_cursor).toBeTruthy();
    expect(fetchCalls.length).toBe(5);
  });

  it("rejects invalid get_signal ids before calling upstream", async () => {
    const result = await call("msprospector_get_signal", { id: "../etc/passwd" });
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toMatch(/letters, digits, underscores, and hyphens/);
    expect(fetchCalls).toHaveLength(0);

    const dots = await call("msprospector_get_signal", { id: ".." });
    expect(dots.isError).toBe(true);
    expect(fetchCalls).toHaveLength(0);
  });

  it("groups observed territories and summarizes a period", async () => {
    const now = Date.now();
    const recent = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    pages = [
      listResponse([
        makeLead({
          id: "1",
          routed_at: recent,
          company: { ...DOCUMENTED_LEAD.company, city: "Austin", state: "TX" },
          signal: { ...DOCUMENTED_LEAD.signal, score: 90 },
        }),
        makeLead({
          id: "2",
          routed_at: recent,
          company: { ...DOCUMENTED_LEAD.company, city: "Dallas", state: "TX", name: "Other Co" },
          signal: { ...DOCUMENTED_LEAD.signal, score: 70, type: "hiring" },
        }),
        makeLead({
          id: "3",
          routed_at: recent,
          company: { name: "No Loc", city: null, state: null },
          signal: { ...DOCUMENTED_LEAD.signal, score: 88 },
        }),
      ]),
    ];

    const territories = parseResult(await call("msprospector_list_territories")) as {
      territories: Array<{ state: string; city: string; signal_count: number }>;
      note: string;
    };
    expect(territories.note).toMatch(/Observed locations/);
    expect(territories.territories.some((t) => t.state === "TX" && t.city === "Austin")).toBe(true);
    expect(territories.territories.some((t) => t.state === "unknown")).toBe(true);

    const summary = parseResult(await call("msprospector_get_summary")) as {
      total_signals: number;
      hot_signals: number;
      by_signal_type: Record<string, number>;
    };
    expect(summary.total_signals).toBe(3);
    expect(summary.hot_signals).toBe(2);
    expect(summary.by_signal_type.it_search).toBe(2);
  });

  it("never logs the API key", async () => {
    pages = [listResponse([DOCUMENTED_LEAD])];
    await call("msprospector_list_signals");
    expect(errorLogs.join("\n")).not.toContain(API_KEY);
    expect(fetchCalls.every((c) => c.auth === `Bearer ${API_KEY}`)).toBe(true);
  });
});
