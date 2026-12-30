import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

/** MCP tool annotations applied to every MSProspector tool: all tools only read vendor data. */
export const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Tool result shape returned by every handler. */
export type ToolResult = CallToolResult;

/** A domain's tool definitions and its dispatcher. `handle` rejects unknown tool names. */
export interface DomainHandler {
  tools: Tool[];
  handle(toolName: string, args: Record<string, unknown>): Promise<ToolResult>;
}
