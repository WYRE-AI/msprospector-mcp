/**
 * Credential resolution for msprospector-mcp.
 *
 * In gateway (HTTP) mode each inbound request stores its credentials in
 * AsyncLocalStorage so concurrent requests never share credentials via env.
 * In stdio / AUTH_MODE=env the resolver falls back to environment variables.
 * Gateway mode never falls back to MSPROSPECTOR_* when headers are missing —
 * that rejection happens in the HTTP handler before getClient() runs.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { MSProspectorClient } from "../sdk/msprospector-client.js";

/** Per-request or env credentials for the MSProspector API. */
export interface MSProspectorCredentials {
  apiKey: string;
}

/**
 * Request-scoped credential store. Gateway HTTP handlers run each request
 * inside {@link runWithCredentials} so concurrent tenants never share env.
 */
export const credentialStore = new AsyncLocalStorage<MSProspectorCredentials>();

/**
 * Run `fn` with `creds` bound to the current async context.
 * The binding lasts for the duration of `fn` (including awaited work) and is
 * not visible to callers after `fn` settles.
 */
export function runWithCredentials<T>(creds: MSProspectorCredentials, fn: () => T): T {
  return credentialStore.run(creds, fn);
}

// MCPB/DXT desktop bundles map env vars to `${user_config.X}` in manifest.json.
// When an OPTIONAL user_config field is left blank, the desktop host injects the
// literal template string rather than omitting it. Strip those so a blank field
// reads as absent.
const CONFIG_PLACEHOLDER = /^\$\{.*\}$/;

/** Strip empty/whitespace and unresolved MCPB "${user_config.X}" placeholders. */
export function cleanCredential(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || CONFIG_PLACEHOLDER.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Resolve credentials for the current call.
 * Per-request AsyncLocalStorage values win over `MSPROSPECTOR_API_KEY`.
 * Returns null when neither source has a usable key.
 */
export function getCredentials(): MSProspectorCredentials | null {
  const perRequest = credentialStore.getStore();
  if (perRequest) return perRequest;

  const apiKey = cleanCredential(process.env.MSPROSPECTOR_API_KEY);
  if (!apiKey) return null;
  return { apiKey };
}

/**
 * Return an MSProspector client for the current request's credentials (gateway
 * headers via AsyncLocalStorage, else environment variables). Gateway-mode
 * clients are never cached so concurrent tenants cannot share state.
 * @throws If no credentials are configured.
 */
export function getClient(): MSProspectorClient {
  const creds = getCredentials();
  if (!creds) {
    throw new Error(
      "MSProspector credentials not configured. Set MSPROSPECTOR_API_KEY in env, " +
        "or provide X-MSProspector-API-Key header in gateway mode.",
    );
  }
  return new MSProspectorClient({ apiKey: creds.apiKey });
}
