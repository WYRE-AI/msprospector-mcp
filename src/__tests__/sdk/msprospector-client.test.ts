import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MSProspectorClient,
  MSProspectorApiError,
  MSPROSPECTOR_ORIGIN,
  MAX_RESPONSE_BYTES,
  assertValidLeadId,
  readResponseText,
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

  it("passes cursor and encodes validated lead ids as a single path segment", async () => {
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

    const id = "lead_abc-123";
    await client.getLead(id);
    expect(calls[1]?.url).toBe(`${MSPROSPECTOR_ORIGIN}/api/v1/leads/${id}`);
  });

  it("rejects invalid lead ids before building the path", async () => {
    installFetch(() => new Response("{}", { status: 200 }));
    const client = new MSProspectorClient({ apiKey: API_KEY });
    for (const id of [".", "..", "id/with spaces", "a?b", "a#b", "a.b", "../x", ""]) {
      const err = await client.getLead(id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MSProspectorApiError);
      expect((err as MSProspectorApiError).code).toBe("bad_request");
      expect((err as MSProspectorApiError).message).toMatch(/letters, digits, underscores, and hyphens/);
    }
    expect(calls).toHaveLength(0);
    expect(() => assertValidLeadId("ok_id-1")).not.toThrow();
  });

  it("redacts upstream and transport error text from returned messages", async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ error: "secret vendor detail with key fragment" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const badParam = await new MSProspectorClient({
      apiKey: API_KEY,
      sleep: async () => undefined,
    })
      .listLeads()
      .catch((e: unknown) => e);
    expect(badParam).toBeInstanceOf(MSProspectorApiError);
    expect((badParam as Error).message).toBe("MSProspector rejected the request (bad parameter)");
    expect(String(badParam)).not.toContain("secret vendor");
    expect(String(badParam)).not.toContain(API_KEY);

    installFetch(
      () =>
        new Response(JSON.stringify({ error: "internal boom leaked" }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const upstream = await new MSProspectorClient({
      apiKey: API_KEY,
      sleep: async () => undefined,
    })
      .listLeads()
      .catch((e: unknown) => e);
    expect((upstream as Error).message).toBe("MSProspector API error (502)");
    expect(String(upstream)).not.toContain("internal boom");

    installFetch(() => {
      throw new TypeError(
        `fetch failed: Header contains invalid characters: Authorization: Bearer ${API_KEY}`,
      );
    });
    const transport = await new MSProspectorClient({
      apiKey: API_KEY,
      sleep: async () => undefined,
    })
      .listLeads()
      .catch((e: unknown) => e);
    expect(transport).toBeInstanceOf(MSProspectorApiError);
    expect((transport as Error).message).toBe("MSProspector request failed");
    expect(String(transport)).not.toContain(API_KEY);
    expect(String(transport)).not.toContain("Authorization");
  });

  it("logs a sanitized diagnostic when response body cancel fails", async () => {
    const errorLogs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    });

    installFetch(() => {
      const response = new Response(JSON.stringify({ error: `vendor ${API_KEY}` }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
      if (!response.body) throw new Error("expected response body");
      vi.spyOn(response.body, "cancel").mockRejectedValue(
        new Error(`cancel failed Authorization Bearer ${API_KEY}`),
      );
      return response;
    });

    const err = await new MSProspectorClient({ apiKey: API_KEY })
      .listLeads()
      .catch((e: unknown) => e);

    expect(err).toMatchObject({
      status: 401,
      message: "Reconnect MSProspector with a valid API key",
    });
    const logged = errorLogs.join("\n");
    expect(logged).toContain("msprospector-mcp: failed to cancel upstream response body (HTTP 401)");
    expect(logged).not.toContain(API_KEY);
    expect(logged).not.toContain("Authorization");
    expect(logged).not.toContain("cancel failed");
    expect(logged).not.toContain(MSPROSPECTOR_ORIGIN);
  });

  it("maps an oversized 401 to the auth error without reading the body", async () => {
    const oversized = "x".repeat(MAX_RESPONSE_BYTES + 1);
    installFetch(
      () =>
        new Response(oversized, {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(oversized.length),
          },
        }),
    );
    const err = await new MSProspectorClient({ apiKey: API_KEY })
      .listLeads()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MSProspectorApiError);
    expect(err).toMatchObject({
      status: 401,
      code: "unauthorized",
      message: "Reconnect MSProspector with a valid API key",
    });
    expect(String(err)).not.toMatch(/size limit/);
  });

  it("retries an oversized 503 once and then succeeds", async () => {
    let n = 0;
    const oversized = "x".repeat(MAX_RESPONSE_BYTES + 1);
    installFetch(() => {
      n += 1;
      if (n === 1) {
        return new Response(oversized, {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(oversized.length),
          },
        });
      }
      return new Response(JSON.stringify(listResponse([DOCUMENTED_LEAD])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const sleep = vi.fn(async () => undefined);
    const page = await new MSProspectorClient({ apiKey: API_KEY, sleep }).listLeads({ limit: 1 });
    expect(page.data).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalled();
  });

  it("surfaces an oversized 503 as HTTP 503 after the retry", async () => {
    const oversized = "x".repeat(MAX_RESPONSE_BYTES + 1);
    installFetch(
      () =>
        new Response(oversized, {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(oversized.length),
          },
        }),
    );
    const sleep = vi.fn(async () => undefined);
    const err = await new MSProspectorClient({ apiKey: API_KEY, sleep })
      .listLeads()
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, message: "MSProspector API error (503)" });
    expect(String(err)).not.toMatch(/size limit/);
    expect(calls).toHaveLength(2);
  });

  it("rejects list responses whose data field is not an array", async () => {
    for (const body of [{}, { data: null }, { data: {} }, { data: "nope" }]) {
      installFetch(
        () =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
      const err = await new MSProspectorClient({ apiKey: API_KEY })
        .listLeads()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MSProspectorApiError);
      expect((err as MSProspectorApiError).message).toMatch(/data was not an array/);
    }
  });

  it("caps upstream response body size and fails cleanly when exceeded", async () => {
    const oversized = "x".repeat(MAX_RESPONSE_BYTES + 1);
    installFetch(
      () =>
        new Response(oversized, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(oversized.length),
          },
        }),
    );
    const client = new MSProspectorClient({ apiKey: API_KEY });
    const err = await client.listLeads().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MSProspectorApiError);
    expect((err as MSProspectorApiError).message).toMatch(/size limit/);

    // Streamed body without Content-Length still trips the byte cap.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("y".repeat(64 * 1024));
        let sent = 0;
        while (sent <= MAX_RESPONSE_BYTES) {
          controller.enqueue(chunk);
          sent += chunk.byteLength;
        }
        controller.close();
      },
    });
    const streamed = new Response(stream, { status: 200 });
    await expect(readResponseText(streamed, MAX_RESPONSE_BYTES)).rejects.toMatchObject({
      message: expect.stringMatching(/size limit/),
    });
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
    const err = await client.listLeads().catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, message: "MSProspector API error (503)" });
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
