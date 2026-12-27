import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server";

// stdout carries the MCP protocol; anything for people goes to stderr.
await createServer().connect(new StdioServerTransport());
console.error("blip-mcp is running (stdio).");
