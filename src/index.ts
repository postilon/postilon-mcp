#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Postilon } from "@postilon/node";
import { createServer } from "./server.js";

const env = (name: string) => process.env[name]?.trim() || undefined;

const apiKey = env("POSTILON_API_KEY");
if (!apiKey) {
  // stdout carries the MCP protocol, so messages for people go to stderr.
  console.error("postilon-mcp: set POSTILON_API_KEY to a Postilon API key (ps_live_… or ps_test_…).");
  process.exit(1);
}

const client = new Postilon(apiKey, { baseUrl: env("POSTILON_BASE_URL") });
const server = createServer(client, { defaultFrom: env("POSTILON_FROM"), defaultReplyTo: env("POSTILON_REPLY_TO") });
await server.connect(new StdioServerTransport());
