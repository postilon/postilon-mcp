import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PostilonError, type Postilon } from "@postilon/node";
import { z } from "zod";

export interface ServerOptions {
  /** Used as `from` when a send leaves it out (`POSTILON_FROM`). */
  defaultFrom?: string;
  /** Used as `reply_to` when a send leaves it out (`POSTILON_REPLY_TO`). */
  defaultReplyTo?: string;
}

export const { version: VERSION } = createRequire(import.meta.url)("../package.json") as { version: string };

const emailStatuses = [
  "scheduled",
  "queued",
  "sent",
  "delivered",
  "opened",
  "clicked",
  "bounced",
  "complained",
  "suppressed",
  "failed",
  "canceled",
] as const;

const addresses = z.union([z.string(), z.array(z.string())]);
const variables = z.record(z.string(), z.string()).describe("Values for {{ variable }} placeholders in the subject and body.");
const stream = z.string().optional().describe("Sending stream, such as receipts. Defaults to the API key's stream, else transactional.");
const id = (prefix: string, what: string) => z.string().describe(`The ${what} ID (${prefix}…).`);
// Lists default to 20 here, not the API's 100: whole emails in an assistant's context add up quickly.
const page = {
  limit: z.number().int().min(1).max(1000).optional().describe("Items per page (default 20, at most 1000)."),
  offset: z.number().int().min(0).optional().describe("Items to skip; the next page starts at offset + count."),
};

/** Answers with the API response as JSON, or with the API's error as a tool error. */
async function call(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await fn();
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const text = err instanceof PostilonError ? `${err.status} ${err.code}: ${err.message}` : String(err);
    return { content: [{ type: "text", text }], isError: true };
  }
}

function fail(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** An MCP server whose tools call the Postilon API through `client`. */
export function createServer(client: Postilon, options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "postilon", version: VERSION });
  const from = z
    .string()
    .optional()
    .describe(
      options.defaultFrom
        ? `Sender, such as "Acme <hello@acme.com>". Defaults to ${options.defaultFrom}.`
        : 'Sender, such as "Acme <hello@acme.com>". With a live key its domain must be verified.',
    );
  const noFrom = "No sender: pass `from`, or set POSTILON_FROM in the server's environment.";

  // Emails

  server.registerTool(
    "send_email",
    {
      title: "Send email",
      description:
        "Send one email through Postilon. Give subject with html and/or text, or a template_id with variables. " +
        "A ps_test_ key accepts and reports the email without delivering it.",
      inputSchema: {
        from,
        to: addresses.describe("Recipient address, or a list of them."),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        reply_to: z.string().optional(),
        subject: z.string().optional().describe("Required unless template_id is set."),
        html: z.string().optional(),
        text: z.string().optional(),
        template_id: z.string().optional().describe("Send a stored template (tmpl_…) instead of subject and body."),
        variables: variables.optional(),
        scheduled_at: z.string().optional().describe("RFC 3339 time to send at, such as 2026-11-01T09:00:00Z."),
        stream,
        idempotency_key: z.string().optional().describe("A retry with the same key returns the first response instead of sending again."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ idempotency_key, ...params }) => {
      const sender = params.from ?? options.defaultFrom;
      if (!sender) return fail(noFrom);
      const replyTo = params.reply_to ?? options.defaultReplyTo;
      return call(() =>
        client.emails.send(
          { ...params, from: sender, ...(replyTo ? { reply_to: replyTo } : {}) },
          { idempotencyKey: idempotency_key },
        ),
      );
    },
  );

  server.registerTool(
    "send_batch",
    {
      title: "Send batch",
      description:
        "Send the same email to up to 100 recipients, one email each, with per-recipient variables. All or nothing: " +
        "if one is rejected, none is sent.",
      inputSchema: {
        from,
        subject: z.string().optional().describe("Required unless template_id is set."),
        html: z.string().optional(),
        text: z.string().optional(),
        template_id: z.string().optional(),
        batch: z
          .array(z.object({ to: z.string(), variables: variables.optional() }))
          .min(1)
          .max(100)
          .describe("One entry per email: its recipient and variables."),
        stream,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (params) => {
      const sender = params.from ?? options.defaultFrom;
      if (!sender) return fail(noFrom);
      return call(() => client.emails.sendBatch({ ...params, from: sender }));
    },
  );

  server.registerTool(
    "get_email",
    {
      title: "Get email",
      description: "Get one sent email with its status and events (sent, delivered, opened, bounced, …).",
      inputSchema: { id: id("msg_", "email") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.emails.get(id)),
  );

  server.registerTool(
    "list_emails",
    {
      title: "List emails",
      description: "List sent emails, newest first, optionally filtered by status, search text, source, stream or age.",
      inputSchema: {
        status: z.enum(emailStatuses).optional(),
        q: z.string().optional().describe("Search the subject, ID, sender and recipients."),
        source: z.enum(["api", "smtp"]).optional(),
        stream: z.string().optional().describe("Only emails sent in this stream."),
        days: z.number().int().min(1).optional().describe("Only emails created in the last N days."),
        ...page,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.emails.list({ limit, ...params })),
  );

  server.registerTool(
    "cancel_email",
    {
      title: "Cancel email",
      description: "Cancel a queued or scheduled email before it is sent. Fails with cannot_cancel once delivery started.",
      inputSchema: { id: id("msg_", "email") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.emails.cancel(id)),
  );

  // Domains

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description: "List the workspace's sending domains with their verification status.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ limit = 20, offset }) => call(() => client.domains.list({ limit, offset })),
  );

  server.registerTool(
    "get_domain",
    {
      title: "Get domain",
      description: "Get one domain with the DNS records it needs and whether each was found.",
      inputSchema: { id: id("dom_", "domain") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.domains.get(id)),
  );

  server.registerTool(
    "add_domain",
    {
      title: "Add domain",
      description: "Add a sending domain. The response lists the DNS records to create before calling verify_domain.",
      inputSchema: { domain_name: z.string().describe("Such as acme.com or mail.acme.com.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.domains.create(params)),
  );

  server.registerTool(
    "verify_domain",
    {
      title: "Verify domain",
      description: "Check a domain's DNS records now, and mark it verified once the required ones are found.",
      inputSchema: { id: id("dom_", "domain") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ id }) => call(() => client.domains.verify(id)),
  );

  // Inbound

  server.registerTool(
    "list_inbound",
    {
      title: "List inbound email",
      description: "List email received on the workspace's inbound domains, newest first.",
      inputSchema: { q: z.string().optional().describe("Search the subject, sender and recipient."), ...page },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.inbound.list({ limit, ...params })),
  );

  server.registerTool(
    "get_inbound",
    {
      title: "Get inbound email",
      description: "Get one received email with its headers, content, attachments list and SPF/DKIM/DMARC results.",
      inputSchema: { id: id("inb_", "inbound email") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.inbound.get(id)),
  );

  // Templates

  const templateFields = {
    subject_template: z.string().optional().describe("Subject, with {{ variable }} placeholders."),
    html_template: z.string().optional(),
    text_template: z.string().optional(),
    variables: z.array(z.string()).optional().describe("The variable names it uses, for reference."),
  };

  server.registerTool(
    "list_templates",
    {
      title: "List templates",
      description: "List stored email templates.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ limit = 20, offset }) => call(() => client.templates.list({ limit, offset })),
  );

  server.registerTool(
    "get_template",
    {
      title: "Get template",
      description: "Get one template with its subject, HTML and text.",
      inputSchema: { id: id("tmpl_", "template") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.get(id)),
  );

  server.registerTool(
    "create_template",
    {
      title: "Create template",
      description: "Create a template to send with send_email's template_id. Placeholders are written {{ name }}.",
      inputSchema: { name: z.string(), ...templateFields },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.templates.create(params)),
  );

  server.registerTool(
    "update_template",
    {
      title: "Update template",
      description: "Change a template. Fields left out keep their current value.",
      inputSchema: { id: id("tmpl_", "template"), name: z.string().optional(), ...templateFields },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.templates.update(id, params)),
  );

  server.registerTool(
    "delete_template",
    {
      title: "Delete template",
      description: "Delete a template. Emails that use its ID can no longer be sent.",
      inputSchema: { id: id("tmpl_", "template") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.delete(id)),
  );

  return server;
}
