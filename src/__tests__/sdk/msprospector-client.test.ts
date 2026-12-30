import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MSProspectorClient,
  MSProspectorApiError,
  MSPROSPECTOR_ORIGIN,
} from "../../sdk/msprospector-client.js";
import { DOCUMENTED_LEAD, getResponse, listResponse } from "../fixtures/leads.js";

const API_KEY = "msp_live_test-key-do-not-log";

describe("MSProspectorClient", () => {
  const realFetch = globalThis.fetch;
  let calls: Array<{ url: string; init?: RequestInit }> = [];

  beforeEach(() => {
    calls = [];
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return handler(url, init);
    }) as typeof fetch;
  }

  it("lists leads with bearer auth against the fixed origin", async () => {
    installFetch(() =>
      new Response(JSON.stringify(listResponse([DOCUMENTED_LEAD], "50")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = new MSProspectorClient({ apiKey: API_KEY });
    const page = await client.listLeads({ limit: 50 });
    expect(page.data).toHaveLength(1);
    expect(page.next_cursor).toBe("50");
    expect(calls[0]?.url).toBe(`${MSPROSPECTOR_ORIGIN}/api/v1/leads?limit=50`);
    expect(calls[0]?.init?.headers).toMatchObject({
      Authorization: `Bearer ${API_KEY}`,
    });
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  it("passes cursor and encodes lead ids as a single path segment", async () => {
    installFetch((url) => {
      if (url.includes("/leads/")) {
        return new Response(JSON.stringify(getResponse(DOCUMENTED_LEAD)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(listResponse([])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const client = new MSProspectorClient({ apiKey: API_KEY });
    await client.listLeads({ limit: 10, cursor: "abc/def" });
    expect(calls[0]?.url).toContain("cursor=abc%2Fdef");

    const weirdId = "id/with spaces?x=1";
    await client.getLead(weirdId);
    expect(calls[1]?.url).toBe(
      `${MSPROSPECTOR_ORIGIN}/api/v1/leads/${encodeURIComponent(weirdId)}`,
    );
  });

  it("maps 401/403/404 to clear messages and never returns the key", async () => {
    const cases: Array<[number, string]> = [
      [401, "Reconnect MSProspector with a valid API key"],
      [403, "The MSProspector subscription has ended or API access is unavailable"],
      [404, "Lead not found"],
    ];
    for (const [status, message] of cases) {
      installFetch(
        () =>
          new Response(JSON.stringify({ error: "vendor message" }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      );
      const client = new MSProspectorClient({ apiKey: API_KEY });
      const err = await client.getLead("x").catch((e: unknown) => e);
      expect(err).toMatchObject({ message, status });
      expect(String(err)).not.toContain(API_KEY);
    }
  });

  it("retries a GET once for 429 then succeeds", async () => {
    let n = 0;
    installFetch(() => {
      n += 1;
      if (n === 1) {
        return new Response(JSON.stringify({ error: "slow down" }), { status: 429 });
      }
      return new Response(JSON.stringify(listResponse([DOCUMENTED_LEAD])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const sleep = vi.fn(async () => undefined);
    const client = new MSProspectorClient({ apiKey: API_KEY, sleep });
    const page = await client.listLeads({ limit: 1 });
    expect(page.data).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalled();
  });

  it("retries a GET once for 5xx then surfaces the error", async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const sleep = vi.fn(async () => undefined);
    const client = new MSProspectorClient({ apiKey: API_KEY, sleep });
    await expect(client.listLeads()).rejects.toBeInstanceOf(MSProspectorApiError);
    expect(calls).toHaveLength(2);
  });

  it("refuses redirects", async () => {
    installFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/" },
        }),
    );
    const client = new MSProspectorClient({ apiKey: API_KEY });
    await expect(client.listLeads()).rejects.toThrow(/redirect/i);
  });

  it("also maps fetch redirect TypeErrors to a clear refusal", async () => {
    installFetch(() => {
      throw new TypeError("fetch failed: redirect mode is set to error");
    });
    const client = new MSProspectorClient({ apiKey: API_KEY, sleep: async () => undefined });
    await expect(client.listLeads()).rejects.toThrow(/redirect/i);
  });

  it("accepts an empty feed", async () => {
    installFetch(
      () =>
        new Response(JSON.stringify(listResponse([])), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const client = new MSProspectorClient({ apiKey: API_KEY });
    const page = await client.listLeads({ limit: 1 });
    expect(page.data).toEqual([]);
    expect(page.next_cursor).toBeNull();
  });
});
