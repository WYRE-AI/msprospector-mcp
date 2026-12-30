import type { DomainHandler } from "../utils/types.js";
import { signalsHandler } from "./signals.js";

/** The only domain for the REST connector. */
export const domains = ["signals"] as const;
export type DomainName = (typeof domains)[number];

export function getAvailableDomains(): DomainName[] {
  return [...domains];
}

export async function getDomainHandler(domain: DomainName): Promise<DomainHandler> {
  switch (domain) {
    case "signals":
      return signalsHandler;
    default: {
      const _exhaustive: never = domain;
      throw new Error(`Unknown domain: ${String(_exhaustive)}`);
    }
  }
}

/** All tools exposed by this server. */
export function listAllTools() {
  return signalsHandler.tools;
}

export async function dispatchTool(name: string, args: Record<string, unknown>) {
  if (signalsHandler.tools.some((t) => t.name === name)) {
    return signalsHandler.handle(name, args);
  }
  return {
    content: [
      {
        type: "text" as const,
        text: `Unknown tool: ${name}. Available: ${signalsHandler.tools.map((t) => t.name).join(", ")}.`,
      },
    ],
    isError: true,
  };
}
