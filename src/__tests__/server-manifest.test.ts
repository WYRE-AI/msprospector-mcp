/**
 * Guards server.json's advertised credential env vars against the ones the
 * runtime actually reads (src/utils/client.ts).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getCredentials } from "../utils/client.js";
import { listAllTools } from "../domains/index.js";

const repoFile = (name: string): string =>
  fileURLToPath(new URL(`../../${name}`, import.meta.url));

interface EnvVar {
  name: string;
  isRequired?: boolean;
  isSecret?: boolean;
  default?: string;
}

const serverJson = JSON.parse(readFileSync(repoFile("server.json"), "utf8")) as {
  name: string;
  packages: Array<{ identifier: string; environmentVariables: EnvVar[] }>;
};

const manifestJson = JSON.parse(readFileSync(repoFile("manifest.json"), "utf8")) as {
  name: string;
};

const packageJson = JSON.parse(readFileSync(repoFile("package.json"), "utf8")) as {
  name: string;
};

const envVars = serverJson.packages[0].environmentVariables;
const byName = (name: string): EnvVar | undefined => envVars.find((v) => v.name === name);

const originalEnv = { ...process.env };

function resetMspEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("MSPROSPECTOR_")) delete process.env[key];
  }
}

describe("package identity", () => {
  it("names the package, manifest, and registry server consistently", () => {
    expect(packageJson.name).toBe("@wyre-ai/msprospector-mcp");
    expect(manifestJson.name).toBe("msprospector-mcp");
    expect(serverJson.name).toBe("io.github.WYRE-AI/msprospector-mcp");
    expect(serverJson.packages[0].identifier).toContain("ghcr.io/wyre-ai/msprospector-mcp");
  });
});

describe("server.json credential env vars", () => {
  it("advertises exactly the MSPROSPECTOR_* var the runtime reads", () => {
    const declared = envVars.map((v) => v.name).filter((n) => n.startsWith("MSPROSPECTOR_"));
    expect(declared).toEqual(["MSPROSPECTOR_API_KEY"]);
  });

  it("marks the key required and secret", () => {
    expect(byName("MSPROSPECTOR_API_KEY")?.isRequired).toBe(true);
    expect(byName("MSPROSPECTOR_API_KEY")?.isSecret).toBe(true);
  });
});

describe("server.json is actionable end to end", () => {
  beforeEach(resetMspEnv);

  afterEach(() => {
    resetMspEnv();
    Object.assign(process.env, originalEnv);
  });

  it("setting only the required vars yields working credentials", () => {
    for (const v of envVars.filter((e) => e.isRequired)) {
      process.env[v.name] = `value-for-${v.name}`;
    }
    const creds = getCredentials();
    expect(creds).not.toBeNull();
    expect(creds?.apiKey).toBe("value-for-MSPROSPECTOR_API_KEY");
  });
});

describe("tool inventory", () => {
  it("exposes exactly the five REST tools", () => {
    expect(listAllTools().map((t) => t.name)).toEqual([
      "msprospector_list_signals",
      "msprospector_get_signal",
      "msprospector_list_territories",
      "msprospector_get_summary",
      "msprospector_get_status",
    ]);
  });
});
