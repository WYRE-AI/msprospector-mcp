/**
 * HTTP transport fail-closed auth (CWE-306).
 *
 * Startup requires a real CONDUIT_S2S_SECRET (≥32 chars, not placeholder/weak)
 * unless MCP_ALLOW_INSECURE_DEV=1 with NODE_ENV=development. That bypass binds
 * 127.0.0.1 only. Unknown AUTH_MODE refuses to start.
 * AUTH_MODE=gateway rejects requests that omit X-MSProspector-API-Key
 * and must not fall back to MSPROSPECTOR_* in process.env.
 */

import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { format } from "node:util";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startHttp } from "../index.js";
import { DOCUMENTED_LEAD, listResponse } from "./fixtures/leads.js";

const S2S_SECRET = "test-s2s-fixture-opaque-value-0123456789";
const ENV_API_KEY = "msp_live_env-api-key-must-not-be-used";
const HEADER_API_KEY = "msp_live_header-client-key";

const ENV_KEYS = [
  "CONDUIT_S2S_SECRET",
  "MCP_ALLOW_INSECURE_DEV",
  "MCP_HTTP_PORT",
  "MCP_HTTP_HOST",
  "PORT",
  "AUTH_MODE",
  "MSPROSPECTOR_API_KEY",
  "MCP_TRANSPORT",
  "NODE_ENV",
] as const;

const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
const servers: Server[] = [];
let errorLogs: string[] = [];
let upstreamCalls: Array<{ url: string; auth?: string }> = [];

function mintS2sHeader(secret: string, unixSeconds = Math.floor(Date.now() / 1000)): string {
  const message = `t=${unixSeconds}`;
  const hex = createHmac("sha256", secret).update(message).digest("hex");
  return `${message},v1=${hex}`;
}

function installFetchMock(): void {
  upstreamCalls = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("msprospector.com")) {
      const auth =
        init?.headers && typeof init.headers === "object" && "Authorization" in (init.headers as object)
          ? String((init.headers as Record<string, string>).Authorization)
          : undefined;
      upstreamCalls.push({ url, auth });
      return new Response(JSON.stringify(listResponse([DOCUMENTED_LEAD])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}

function exitSpy(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${String(code)}`);
  }) as typeof process.exit);
}

function logged(): string {
  return errorLogs.join("\n");
}

function assertNoSecrets(text: string, extra: string[] = []): void {
  expect(text).not.toContain(S2S_SECRET);
  expect(text).not.toContain(ENV_API_KEY);
  expect(text).not.toContain(HEADER_API_KEY);
  for (const value of extra) expect(text).not.toContain(value);
}

async function listen(): Promise<{ port: number; address: string }> {
  const server = await startHttp();
  servers.push(server);
  const bound = server.address();
  if (!bound || typeof bound === "string") {
    throw new Error("HTTP server did not bind a TCP port");
  }
  return { port: bound.port, address: bound.address };
}

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

function toolCall(name: string, args: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  process.env.MCP_HTTP_PORT = "0";
  process.env.MCP_HTTP_HOST = "127.0.0.1";
  delete process.env.PORT;
  delete process.env.CONDUIT_S2S_SECRET;
  delete process.env.MCP_ALLOW_INSECURE_DEV;
  delete process.env.AUTH_MODE;
  delete process.env.MSPROSPECTOR_API_KEY;
  process.env.NODE_ENV = "production";
  errorLogs = [];
  upstreamCalls = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errorLogs.push(format(...args));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server?.listening) continue;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

describe("HTTP startup", () => {
  it("captures Error messages and stacks so credential leaks cannot hide", () => {
    const err = new Error(HEADER_API_KEY);
    console.error(err);
    const text = logged();
    expect(text).toContain(HEADER_API_KEY);
    expect(text).toContain("Error");
    expect(text).toMatch(/Error: /);
  });

  it("refuses to start when CONDUIT_S2S_SECRET is empty", async () => {
    const exit = exitSpy();
    await expect(startHttp()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const text = logged();
    expect(text).toContain("Refusing to start HTTP transport");
    expect(text).toContain("CONDUIT_S2S_SECRET is empty");
    expect(text).toContain("MCP_ALLOW_INSECURE_DEV=1");
    assertNoSecrets(text);
  });

  it.each(["changeme", "ChangeMe", "replace-with-a-real-secret", "s2s-secret", "  Your-S2S-Secret  "])(
    "refuses placeholder secret %j and does not log it",
    async (placeholder) => {
      process.env.CONDUIT_S2S_SECRET = placeholder;
      process.env.NODE_ENV = "development";
      process.env.MCP_ALLOW_INSECURE_DEV = "1";
      const exit = exitSpy();
      await expect(startHttp()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      const text = logged();
      expect(text).toContain("known placeholder");
      const redacted = text.replaceAll("CONDUIT_S2S_SECRET", "");
      expect(redacted.toLowerCase()).not.toContain(placeholder.trim().toLowerCase());
      assertNoSecrets(text);
    },
  );

  it.each(["a", "x".repeat(31)])(
    "refuses a short S2S secret without echoing it or its length",
    async (secret) => {
      process.env.CONDUIT_S2S_SECRET = secret;
      const exit = exitSpy();
      await expect(startHttp()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      const text = logged();
      expect(text).toBe(
        "Refusing to start HTTP transport: CONDUIT_S2S_SECRET must be at least 32 characters. Generate one with `openssl rand -hex 32`.",
      );
      if (secret.length > 1) {
        expect(text).not.toContain(secret);
        expect(text).not.toMatch(/\b3[01]\b/);
      }
      assertNoSecrets(text);
    },
  );

  it("starts with a 32-character S2S secret", async () => {
    process.env.CONDUIT_S2S_SECRET = "0123456789abcdef0123456789ABCDEF";
    const exit = exitSpy();
    const server = await listen();
    expect(exit).not.toHaveBeenCalled();
    expect(server.port).toBeGreaterThan(0);
  });

  it.each([
    ["x".repeat(32), "repeated"],
    ["abcd".repeat(10), "repeated"],
    ["aabbccdd".repeat(4) + "abab", "too few distinct characters"],
    ["replace-with-openssl-rand-hex-32-0123456789", "placeholder"],
  ])("refuses a weak S2S secret without echoing it (%s)", async (secret, reason) => {
    process.env.CONDUIT_S2S_SECRET = secret;
    const exit = exitSpy();
    await expect(startHttp()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const text = logged();
    expect(text).toContain("Refusing to start HTTP transport: CONDUIT_S2S_SECRET");
    expect(text).toContain(reason);
    expect(text).not.toContain(secret);
    assertNoSecrets(text, [secret]);
  });

  it.each(["production", "staging", ""])(
    "refuses insecure dev with NODE_ENV=%j before any secret check",
    async (env) => {
      process.env.NODE_ENV = env;
      process.env.CONDUIT_S2S_SECRET = "changeme";
      process.env.MCP_ALLOW_INSECURE_DEV = "1";
      const exit = exitSpy();
      await expect(startHttp()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      expect(logged()).toContain(
        "Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV requires NODE_ENV=development.",
      );
    },
  );

  it.each(["", "0", "false"])(
    "ignores the insecure-dev flag value %j outside development",
    async (flag) => {
      process.env.MCP_ALLOW_INSECURE_DEV = flag;
      process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
      const exit = exitSpy();
      const server = await listen();
      expect(exit).not.toHaveBeenCalled();
      expect(server.port).toBeGreaterThan(0);
    },
  );

  it("allows startup with a warning and binds 127.0.0.1 when MCP_ALLOW_INSECURE_DEV=1 in development", async () => {
    process.env.NODE_ENV = " Development ";
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    delete process.env.MCP_HTTP_HOST;
    const exit = exitSpy();
    const server = await listen();
    expect(exit).not.toHaveBeenCalled();
    expect(server.address).toBe("127.0.0.1");
    expect(logged()).toContain("SECURITY WARNING");
  });

  it.each(["0.0.0.0", "10.1.2.3"])(
    "refuses the dev bypass when MCP_HTTP_HOST is %s",
    async (host) => {
      process.env.NODE_ENV = "development";
      process.env.MCP_ALLOW_INSECURE_DEV = "1";
      process.env.MCP_HTTP_HOST = host;
      const exit = exitSpy();
      await expect(startHttp()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      expect(logged()).toContain(`MCP_HTTP_HOST=${host}`);
    },
  );

  it("still binds a non-loopback host when CONDUIT_S2S_SECRET is set", async () => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.MCP_HTTP_HOST = "0.0.0.0";
    const server = await listen();
    expect(server.address).toBe("0.0.0.0");
  });

  it.each(["Gateway", "garbage", " gateway2", "ENV"])("refuses AUTH_MODE=%j", async (mode) => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = mode;
    process.env.MSPROSPECTOR_API_KEY = ENV_API_KEY;
    const exit = exitSpy();
    await expect(startHttp()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toContain(`AUTH_MODE must be 'gateway' or 'env'. Got ${JSON.stringify(mode)}.`);
  });

  it.each([undefined, "", " env "])("treats AUTH_MODE=%j as env", async (mode) => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.MSPROSPECTOR_API_KEY = ENV_API_KEY;
    if (mode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = mode;
    installFetchMock();
    const exit = exitSpy();
    const server = await listen();
    expect(exit).not.toHaveBeenCalled();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: toolCall("msprospector_get_status"),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("connected");
  });
});

describe("HTTP authentication", () => {
  beforeEach(() => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = "gateway";
    process.env.MCP_HTTP_HOST = "127.0.0.1";
    process.env.MSPROSPECTOR_API_KEY = ENV_API_KEY;
    installFetchMock();
  });

  it("returns 401 when the S2S header is missing or invalid and does not log the secret", async () => {
    const server = await listen();
    const missing = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "x-msprospector-api-key": HEADER_API_KEY }),
      body: toolCall("msprospector_get_status"),
    });
    const invalid = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader("wrong-secret"),
        "x-msprospector-api-key": HEADER_API_KEY,
      }),
      body: toolCall("msprospector_get_status"),
    });

    expect(missing.status).toBe(401);
    expect(invalid.status).toBe(401);
    assertNoSecrets(await missing.text());
    assertNoSecrets(await invalid.text());
    assertNoSecrets(logged());
    expect(upstreamCalls).toEqual([]);
  });

  it("logs a fixed message with status only for unexpected HTTP errors", async () => {
    const leak = `unexpected-detail:${HEADER_API_KEY}`;
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockRejectedValue(
      new Error(leak),
    );
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-msprospector-api-key": HEADER_API_KEY,
      }),
      body: toolCall("msprospector_get_status"),
    });
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(body).toContain("Internal error");
    expect(body).not.toContain(leak);
    const text = logged();
    expect(text).toContain("msprospector-mcp: unexpected HTTP request error (HTTP 500)");
    expect(text).not.toContain(leak);
    expect(text).not.toContain("unexpected-detail");
    assertNoSecrets(text);
    assertNoSecrets(body);
  });

  it("returns 401 in gateway mode without credential headers and does not use env credentials", async () => {
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: toolCall("msprospector_get_status"),
    });
    const body = await response.text();

    expect(response.status).toBe(401);
    expect(body).toContain("X-MSProspector-API-Key");
    assertNoSecrets(body);
    expect(upstreamCalls).toEqual([]);
  });

  it("accepts a valid S2S header plus credential header and uses those credentials", async () => {
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-msprospector-api-key": HEADER_API_KEY,
      }),
      body: toolCall("msprospector_get_status"),
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    assertNoSecrets(body);
    assertNoSecrets(logged());
    expect(upstreamCalls.length).toBeGreaterThan(0);
    expect(upstreamCalls[0]?.auth).toBe(`Bearer ${HEADER_API_KEY}`);
    expect(upstreamCalls[0]?.auth).not.toContain(ENV_API_KEY);
  });

  it("serves /health without authentication and without reading credentials", async () => {
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/health`);
    const body = await response.text();
    const parsed = JSON.parse(body) as { status?: string; transport?: string };

    expect(response.status).toBe(200);
    expect(parsed.status).toBe("ok");
    expect(parsed.transport).toBe("http");
    assertNoSecrets(body);
    expect(upstreamCalls).toEqual([]);
  });

  it("isolates concurrent gateway tenants", async () => {
    let releaseA!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("msprospector.com")) {
        return realFetch(input, init);
      }
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      upstreamCalls.push({ url, auth });
      if (auth.includes("tenant-a")) {
        await held;
      }
      const id = auth.includes("tenant-a") ? "a" : "b";
      return new Response(
        JSON.stringify(
          listResponse([
            {
              ...DOCUMENTED_LEAD,
              id,
              company: { ...DOCUMENTED_LEAD.company, name: `Company ${id}` },
            },
          ]),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const server = await listen();
    const requestA = fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-msprospector-api-key": "msp_live_tenant-a",
      }),
      body: toolCall("msprospector_list_signals", { limit: 1 }),
    });
    const requestB = (async () => {
      const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: "POST",
        headers: mcpHeaders({
          "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
          "x-msprospector-api-key": "msp_live_tenant-b",
        }),
        body: toolCall("msprospector_list_signals", { limit: 1 }),
      });
      releaseA();
      return res;
    })();

    const [resA, resB] = await Promise.all([requestA, requestB]);
    const textA = await resA.text();
    const textB = await resB.text();
    expect(textA).toContain("Company a");
    expect(textA).not.toContain("Company b");
    expect(textB).toContain("Company b");
    expect(textB).not.toContain("Company a");
    expect(textA).not.toContain("msp_live_tenant");
    expect(textB).not.toContain("msp_live_tenant");
  });
});

describe("HTTP AUTH_MODE=env", () => {
  beforeEach(() => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = "env";
    process.env.MCP_HTTP_HOST = "127.0.0.1";
    process.env.MSPROSPECTOR_API_KEY = ENV_API_KEY;
    installFetchMock();
  });

  it("still requires X-Gateway-S2S", async () => {
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: toolCall("msprospector_get_status"),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("X-Gateway-S2S");
    expect(upstreamCalls).toEqual([]);
  });

  it("allows a signed request without vendor headers", async () => {
    const server = await listen();
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: toolCall("msprospector_get_status"),
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("connected");
    assertNoSecrets(body);
  });
});
