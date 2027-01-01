/* The registered server on stdio, started by `toolDefinitions.fixture.ts` as a
   process of its own. Its bindings are stubs and it touches no state. */
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { stubbedViewerServer } from "./toolDefinitions.fixture";

const server = stubbedViewerServer();
const padding = Number(process.argv[2] ?? 0);
if (padding > 0) {
  const tool = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools.create_task!;
  tool.update({ description: `${tool.description}${"x".repeat(padding)}` });
}
await server.connect(new StdioServerTransport());
