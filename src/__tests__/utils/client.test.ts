import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  cleanCredential,
  getCredentials,
  getClient,
  runWithCredentials,
} from "../../utils/client.js";

const originalEnv = { ...process.env };

function resetEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("MSPROSPECTOR_")) delete process.env[key];
  }
}

describe("cleanCredential", () => {
  it("strips blanks and MCPB placeholders", () => {
    expect(cleanCredential(undefined)).toBeUndefined();
    expect(cleanCredential("")).toBeUndefined();
    expect(cleanCredential("  ")).toBeUndefined();
    expect(cleanCredential("${user_config.msprospector_api_key}")).toBeUndefined();
    expect(cleanCredential(" msp_live_abc ")).toBe("msp_live_abc");
  });
});

describe("getCredentials / getClient", () => {
  beforeEach(resetEnv);
  afterEach(() => {
    resetEnv();
    Object.assign(process.env, originalEnv);
  });

  it("reads MSPROSPECTOR_API_KEY from the environment", () => {
    process.env.MSPROSPECTOR_API_KEY = "msp_live_env";
    expect(getCredentials()).toEqual({ apiKey: "msp_live_env" });
    expect(getClient()).toBeTruthy();
  });

  it("returns null when env key is missing", () => {
    expect(getCredentials()).toBeNull();
    expect(() => getClient()).toThrow(/MSPROSPECTOR_API_KEY/);
  });

  it("prefers per-request credentials over env and isolates concurrent tenants", async () => {
    process.env.MSPROSPECTOR_API_KEY = "msp_live_env-must-not-win";

    let releaseA!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const resultA = runWithCredentials({ apiKey: "msp_live_tenant-a" }, async () => {
      const keyA = getCredentials()?.apiKey;
      await held;
      const keyAAfter = getCredentials()?.apiKey;
      return { keyA, keyAAfter };
    });

    const resultB = (async () => {
      const keyB = runWithCredentials({ apiKey: "msp_live_tenant-b" }, () => getCredentials()?.apiKey);
      releaseA();
      return keyB;
    })();

    const [a, b] = await Promise.all([resultA, resultB]);
    expect(a.keyA).toBe("msp_live_tenant-a");
    expect(a.keyAAfter).toBe("msp_live_tenant-a");
    expect(b).toBe("msp_live_tenant-b");
  });

});
