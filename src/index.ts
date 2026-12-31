#!/usr/bin/env node
/**
 * MSProspector MCP Server
 *
 * Provides MCP tools for MSProspector Lead Signals (read-only REST API).
 * All tools listed upfront for compatibility with remote connectors
 * (claude.ai, mcp-remote) that don't support tools/list_changed.
 *
 * Transports:
 *   stdio (default) — for local CLI usage
 *   http — set MCP_TRANSPORT=http for hosted/gateway deployments
 *
 * Credentials (stdio mode / AUTH_MODE=env):
 *   MSPROSPECTOR_API_KEY
 *
 * Credentials (gateway mode, AUTH_MODE=gateway): from request headers
 *   X-MSProspector-API-Key
 *   Gateway mode never falls back to MSPROSPECTOR_* env credentials.
 *
 * HTTP transport refuses to start unless CONDUIT_S2S_SECRET is a real secret
 * (trimmed length ≥ 32, not a known/placeholder-like value). Known placeholders
 * and weak secrets are rejected. MCP_ALLOW_INSECURE_DEV=1 is a local-only
 * escape hatch and requires NODE_ENV=development: it logs a warning, skips
 * X-Gateway-S2S, and binds 127.0.0.1 only. A configured secret honors
 * MCP_HTTP_HOST (default 127.0.0.1 when unset). Unknown AUTH_MODE refuses to
 * start. Unexpected HTTP errors are logged as a fixed message plus status only.
 * /health stays unauthenticated and does not read credentials.
 * Streamable HTTP is served at /mcp. stdio does not use S2S auth.
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { dispatchTool, listAllTools } from "./domains/index.js";
import {
  cleanCredential,
  runWithCredentials,
  type MSProspectorCredentials,
} from "./utils/client.js";
import { verifyS2sHeader, S2S_HEADER } from "./s2s-verify.js";

function buildServer(): Server {
  const server = new Server(
    { name: "msprospector-mcp", version: "0.0.0" },
    {
      capabilities: {
        tools: {},
      },
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listAllTools(),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, _extra): Promise<CallToolResult> => {
    const { name } = req.params;
    try {
      return await dispatchTool(name, (req.params.arguments ?? {}) as Record<string, unknown>);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Error: ${message}` }],
        isError: true,
      };
    }
  });
  return server;
}

/** Hosts the insecure-dev bypass is allowed to bind. Anything else is refused. */
const LOOPBACK_HOST = "127.0.0.1";

const MIN_S2S_SECRET_LENGTH = 32;

/**
 * Public example values. A copied placeholder must not verify as a real secret,
 * or anyone who knows the example can forge X-Gateway-S2S.
 */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-a-real-secret",
  "your-s2s-secret",
  "your-secret",
  "changeme",
  "change-me",
  "placeholder",
  "secret",
  "example",
  "replace-me",
  "s2s-secret",
]);

const MISSING_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. " +
  "Set CONDUIT_S2S_SECRET, or set MCP_ALLOW_INSECURE_DEV=1 for local development only.";

const PLACEHOLDER_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. " +
  "Generate a secret with `openssl rand -hex 32` and set CONDUIT_S2S_SECRET to that value. " +
  "MCP_ALLOW_INSECURE_DEV does not bypass a placeholder secret.";

const SHORT_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET must be at least 32 characters. " +
  "Generate one with `openssl rand -hex 32`.";

const INSECURE_DEV_NODE_ENV_ERROR =
  "Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV requires NODE_ENV=development.";

const INSECURE_DEV_WARNING =
  "SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. " +
  "HTTP MCP is not enforcing X-Gateway-S2S and is limited to loopback (127.0.0.1). " +
  "Do not use this outside local development.";

function refuseStart(message: string): never {
  console.error(message);
  process.exit(1);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Placeholder-looking, a short pattern repeated (e.g. "aaaa..." or "abcabc..."),
 * or low variety. Never echoes the value.
 */
function weakS2sSecretProblem(secret: string): string | null {
  if (/replace|changeme|change-me|placeholder|example|your-?secret/i.test(secret)) {
    return "looks like a placeholder";
  }
  if (/^(.{1,8}?)\1+$/.test(secret)) return "is a repeated character pattern";
  if (new Set(secret).size < 8) return "has too few distinct characters";
  return null;
}

/**
 * Secret for X-Gateway-S2S. Read at HTTP startup, not module load, and never logged
 * (including length). Empty is fail-closed unless MCP_ALLOW_INSECURE_DEV=1 with
 * NODE_ENV=development. A known placeholder, short (<32), or weak secret always
 * refuses to start, including when that flag is set.
 */
function resolveHttpS2s(): { secret: string; insecureDev: boolean } {
  const devFlag = (process.env.MCP_ALLOW_INSECURE_DEV ?? "").trim().toLowerCase();
  if (
    devFlag !== "" &&
    devFlag !== "0" &&
    devFlag !== "false" &&
    (process.env.NODE_ENV ?? "").trim().toLowerCase() !== "development"
  ) {
    refuseStart(INSECURE_DEV_NODE_ENV_ERROR);
  }

  const secret = (process.env.CONDUIT_S2S_SECRET ?? "").trim();
  if (secret && KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase())) {
    refuseStart(PLACEHOLDER_S2S_SECRET_ERROR);
  }
  if (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) {
    refuseStart(SHORT_S2S_SECRET_ERROR);
  }
  const weak = secret ? weakS2sSecretProblem(secret) : null;
  if (weak) {
    refuseStart(
      `Refusing to start HTTP transport: CONDUIT_S2S_SECRET ${weak}. ` +
        "Generate one with `openssl rand -hex 32`.",
    );
  }
  if (secret) return { secret, insecureDev: false };

  if (process.env.MCP_ALLOW_INSECURE_DEV === "1") {
    console.error(INSECURE_DEV_WARNING);
    return { secret: "", insecureDev: true };
  }

  refuseStart(MISSING_S2S_SECRET_ERROR);
}

/**
 * AUTH_MODE for HTTP: unset or empty is env (local default); gateway is explicit.
 * Anything else refuses to start so unknown values never fall through to env credentials.
 */
function resolveAuthMode(): "gateway" | "env" {
  const raw = process.env.AUTH_MODE ?? "";
  const mode = raw.trim();
  if (mode === "" || mode === "env") return "env";
  if (mode === "gateway") return "gateway";
  refuseStart(`AUTH_MODE must be 'gateway' or 'env'. Got ${JSON.stringify(raw.slice(0, 40))}.`);
}

/**
 * No secret (insecure-dev bypass) always binds 127.0.0.1. A non-loopback
 * MCP_HTTP_HOST is refused rather than honored. A configured secret honors
 * MCP_HTTP_HOST, and still defaults to 127.0.0.1 when that variable is unset.
 */
function resolveBindHost(insecureDev: boolean): string {
  const configured = (process.env.MCP_HTTP_HOST ?? "").trim();
  if (!insecureDev) return configured || LOOPBACK_HOST;
  if (configured === "" || isLoopbackHost(configured)) return LOOPBACK_HOST;
  refuseStart(
    "Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET " +
      `only binds 127.0.0.1. MCP_HTTP_HOST=${configured} is not loopback. ` +
      "Unset MCP_HTTP_HOST or set it to 127.0.0.1.",
  );
}

function resolveHttpPort(): number {
  const raw = (process.env.MCP_HTTP_PORT || process.env.PORT || "8080").trim();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    refuseStart(`Refusing to start HTTP transport: invalid HTTP port "${raw}".`);
  }
  return port;
}

function credentialsFromHeaders(req: IncomingMessage): MSProspectorCredentials | null {
  const apiKey = cleanCredential(headerValue(req.headers["x-msprospector-api-key"]));
  if (!apiKey) return null;
  return { apiKey };
}

/**
 * Start the Streamable HTTP listener and return the bound server.
 *
 * Requires a real `CONDUIT_S2S_SECRET` (≥32 chars, not placeholder/weak) unless
 * `MCP_ALLOW_INSECURE_DEV=1` with `NODE_ENV=development`. The insecure-dev
 * bypass binds `127.0.0.1` only. Host and port come from `MCP_HTTP_HOST` /
 * `MCP_HTTP_PORT` (or `PORT`). Gateway mode (`AUTH_MODE=gateway`) reads
 * `X-MSProspector-API-Key` per request and never falls back to env keys.
 * Unknown `AUTH_MODE` values refuse to start.
 *
 * The caller owns the returned server and must `close()` it. Startup failures
 * (missing/placeholder/short/weak secret, invalid AUTH_MODE/port, insecure-dev
 * outside development or on a non-loopback host) refuse to listen and
 * terminate via `process.exit(1)`.
 */
export async function startHttp(): Promise<HttpServer> {
  const { secret: s2sSecret, insecureDev } = resolveHttpS2s();
  const host = resolveBindHost(insecureDev);
  const port = resolveHttpPort();
  const isGatewayMode = resolveAuthMode() === "gateway";

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Bad request" }));
      return;
    }

    // Liveness probe: must answer 200 unconditionally, before any MCP/credential
    // handling — the ACA probe GETs /health with no credentials or Accept
    // headers, and anything non-2xx crash-loops the container.
    if (url.pathname === "/health" || url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          transport: "http",
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // Gateway S2S verification (gateway#377 parity). Runs before any
    // credential extraction — see src/s2s-verify.ts.
    // An empty secret is only reachable when MCP_ALLOW_INSECURE_DEV=1; startup
    // refuses otherwise. A configured secret is always enforced. The secret
    // value is never logged.
    if (s2sSecret && !verifyS2sHeader(headerValue(req.headers[S2S_HEADER]), s2sSecret)) {
      console.error("msprospector-mcp: rejected request with missing/invalid X-Gateway-S2S header");
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Unauthorized: missing or invalid X-Gateway-S2S header",
          },
          id: null,
        }),
      );
      return;
    }

    // Build a FRESH Server + Transport per request in stateless mode.
    const handleRequest = async (): Promise<void> => {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({
        // No sessionIdGenerator => stateless: re-initialization is allowed.
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    };

    const run = async (): Promise<void> => {
      const creds = credentialsFromHeaders(req);
      // Gateway mode: vendor credentials must arrive on every request.
      // Falling through would resolve MSPROSPECTOR_* from the process
      // environment, which is not request-scoped.
      if (isGatewayMode && !creds) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message:
                "Unauthorized: missing required gateway credential header X-MSProspector-API-Key",
            },
            id: null,
          }),
        );
        return;
      }
      // Build the fresh server+transport INSIDE the credential context so
      // getClient() resolves per-request credentials from AsyncLocalStorage.
      if (creds) {
        await runWithCredentials(creds, handleRequest);
      } else {
        await handleRequest();
      }
    };

    // Guard every request: an unhandled rejection here could otherwise reach a
    // global handler and crash the container. Never rethrow. Do not log the
    // error object — it may contain request/credential material.
    run().catch(() => {
      const status = 500;
      console.error(`msprospector-mcp: unexpected HTTP request error (HTTP ${status})`);
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal error" },
            id: null,
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      console.error(`msprospector-mcp HTTP listening on ${host}:${port}`);
      resolve();
    });
  });

  return httpServer;
}

async function startStdio(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("msprospector-mcp stdio ready");
}

async function main(): Promise<void> {
  const mode = process.env.MCP_TRANSPORT ?? "stdio";
  if (mode === "http") {
    await startHttp();
  } else {
    await startStdio();
  }
}

// Vitest imports this module to call startHttp. Skip the CLI entrypoint
// there. `node dist/index.js` still starts stdio or HTTP.
if (process.env.VITEST !== "true") {
  main().catch((err) => {
    console.error("msprospector-mcp fatal:", err);
    process.exit(1);
  });
}
