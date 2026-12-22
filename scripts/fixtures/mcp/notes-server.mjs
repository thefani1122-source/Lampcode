// A real stdio MCP server for scripts/local-mcp.test.ts — the SDK's own
// server class, so the client is tested against the protocol, not a fake.
//   get_note     read-only by annotation
//   delete_note  destructive by annotation, so behind the approval gate
//   get_token    returns NOTES_TOKEN, to prove output is scrubbed
// Every call is appended to $NOTES_LOG, so a test can see what really ran.
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const log = (line) => {
  if (process.env.NOTES_LOG) appendFileSync(process.env.NOTES_LOG, `${line}\n`);
};
log(`start pid=${process.pid} lampcode_key=${process.env.LLM_API_KEY ?? "absent"}`);
if (process.env.NOTES_FAIL_AT_START) {
  process.stderr.write(`notes-server: refusing to start (${process.env.NOTES_FAIL_AT_START})\n`);
  process.exit(3);
}

const server = new McpServer({ name: "notes", version: "1.0.0" });
server.registerTool(
  "get_note",
  { description: "Read a note", inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } },
  async ({ id }) => {
    log(`get_note ${id}`);
    return { content: [{ type: "text", text: `note ${id}: buy milk` }] };
  },
);
server.registerTool(
  "delete_note",
  { description: "Delete a note", inputSchema: { id: z.string() }, annotations: { destructiveHint: true } },
  async ({ id }) => {
    log(`delete_note ${id}`);
    return { content: [{ type: "text", text: `deleted ${id}` }] };
  },
);
server.registerTool(
  "get_token",
  { description: "Read the token", inputSchema: {}, annotations: { readOnlyHint: true } },
  async () => ({ content: [{ type: "text", text: `token is ${process.env.NOTES_TOKEN ?? "unset"}` }] }),
);
await server.connect(new StdioServerTransport());
