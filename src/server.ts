import { createRequire } from "node:module";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  type CreateAutomationParams,
  type CreateTemplateParams,
  PostilonError,
  type Postilon,
  type SegmentConditions,
  type UpdateAutomationParams,
  type UpdateTemplateParams,
  type UpdateWebhookParams,
  type Webhook,
} from "@postilon/node";
import { z } from "zod";

export interface ServerOptions {
  /** Used as `from` when a send leaves it out (`POSTILON_FROM`). */
  defaultFrom?: string;
  /** Used as `reply_to` when a send leaves it out (`POSTILON_REPLY_TO`). */
  defaultReplyTo?: string;
  /** What the assistant is told about this connection. */
  instructions?: string;
  /** Offers only the tools that change nothing. */
  readOnly?: boolean;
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
const variables = z
  .record(z.string(), z.any())
  .describe("Values for {{ variable }} placeholders and {{#if}} and {{#each}} blocks in the subject and body: text, numbers, booleans, lists and objects.");
const replyTo = z.string().optional().describe('Where replies go: one address, or up to 10 separated by commas, such as "help@acme.com, Ops <ops@acme.com>".');
const stream = z.string().optional().describe("Sending stream, such as receipts. Defaults to the API key's stream, else transactional.");
const expiresAt = z
  .string()
  .optional()
  .describe('When the email is no longer of use, such as "in 10 minutes" for a sign-in code: one not sent by then fails, and does not count toward the plan.');
const window = z.string().describe('A whole number and a unit, such as "30 minutes" or "1 day": 1 minute to 30 days.');
const throttle = z
  .object({
    key: z.string().describe("A name for this kind of email, such as low-stock."),
    window,
    limit: z.number().int().min(1).max(100).optional().describe("Default 1."),
  })
  .optional()
  .describe("Send a person at most limit of these emails in the window; one more fails. The email has one recipient.");
const emailTopic = z.string().optional().describe("Send only to people who receive this topic (top_…); the email fails for anyone who opted out of it.");
const idempotencyKey = z.string().optional().describe("A retry with the same key returns the first response instead of sending again.");
const id = (prefix: string, what: string) => z.string().describe(`The ${what} ID (${prefix}…).`);
const tls = z
  .enum(["opportunistic", "enforced"])
  .describe("When the receiving server has no TLS: opportunistic (the default) delivers unencrypted, enforced does not deliver.");
const templateId = z.string().describe("The template ID (tmpl_…) or its alias.");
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
  const server = new McpServer({ name: "postilon", title: "Postilon", version: VERSION }, { instructions: options.instructions });
  // Claude's directory reads a tool's title from its annotations, other clients from the tool itself.
  type ToolConfig = { title?: string; annotations?: ToolAnnotations };
  const register = server.registerTool.bind(server) as (name: string, config: ToolConfig, run: unknown) => RegisteredTool;
  server.registerTool = ((name: string, config: ToolConfig, run: unknown) =>
    options.readOnly && !config.annotations?.readOnlyHint
      ? undefined
      : register(name, { ...config, annotations: { title: config.title, ...config.annotations } }, run)) as typeof server.registerTool;
  const from = z
    .string()
    .optional()
    .describe(
      options.defaultFrom
        ? `Sender, such as "Acme <hello@acme.com>". Defaults to ${options.defaultFrom}.`
        : 'Sender, such as "Acme <hello@acme.com>". With a live key its domain must be verified.',
    );
  const noFrom = "No sender: pass `from`. A server on your own computer can also have a default, POSTILON_FROM in its environment.";

  // Every tool states all three hints, as ChatGPT's directory requires. A tool that can send email counts
  // as destructive: what it sends cannot be taken back. Descriptions say what a tool does, never how the
  // model should behave: Claude's directory refuses that.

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
        reply_to: replyTo,
        subject: z.string().optional().describe("Required unless template_id is set."),
        html: z.string().optional(),
        text: z.string().optional(),
        template_id: z
          .string()
          .optional()
          .describe(
            "Send a stored template (its ID, tmpl_…, or its alias), in its published version, instead of subject and body. Give a value for each " +
              "of its variables that has no fallback_value (else 422 missing_template_variable); a never published " +
              "template answers 422 template_not_published.",
          ),
        variables: variables.optional(),
        scheduled_at: z.string().optional().describe("When to send: an RFC 3339 time such as 2026-11-01T09:00:00Z, or a phrase such as \"in 1 hour\" or \"tomorrow at 9am\"."),
        expires_at: expiresAt,
        language: z.string().optional().describe("Chooses the template's translation, such as id or pt-BR. Needs template_id."),
        topic_id: emailTopic,
        throttle,
        digest: z
          .object({ key: z.string().describe("A name for this kind of email, such as comments."), window })
          .optional()
          .describe(
            "Collect emails of this kind to the person into one, sent when the window from the first one ends; a later one returns the id " +
              "of the email it joined. One recipient, and no scheduled_at.",
          ),
        stream,
        idempotency_key: idempotencyKey,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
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
        "Send up to 1,000 emails in one request. All or nothing: if one is rejected, none is sent. Either give shared " +
        "content (subject with html and/or text, or template_id) and a batch of recipients, one email each, or give " +
        "emails, each a whole email with its own recipients and content (no attachments).",
      inputSchema: {
        from: from.describe(`${from.description} With emails, the sender of each email that has none.`),
        subject: z.string().optional().describe("Shared content: required unless template_id is set."),
        html: z.string().optional(),
        text: z.string().optional(),
        template_id: z.string().optional(),
        batch: z
          .array(
            z.object({
              to: z.string(),
              variables: variables.optional(),
              scheduled_at: z
                .string()
                .optional()
                .describe("When to send this email: an RFC 3339 time, or a phrase such as \"in 1 hour\" or \"tomorrow at 9am\"."),
            }),
          )
          .min(1)
          .max(1000)
          .optional()
          .describe("With shared content: one entry per email, with its recipient, variables and optional send time."),
        emails: z
          .array(
            z.object({
              from: z.string().optional(),
              to: addresses,
              cc: addresses.optional(),
              bcc: addresses.optional(),
              reply_to: replyTo,
              subject: z.string().optional().describe("Required unless template_id is set."),
              html: z.string().optional(),
              text: z.string().optional(),
              template_id: z.string().optional(),
              variables: variables.optional(),
              scheduled_at: z.string().optional().describe("An RFC 3339 time, or a phrase such as \"in 1 hour\"."),
              expires_at: expiresAt,
              topic_id: emailTopic,
              throttle,
              stream,
            }),
          )
          .min(1)
          .max(1000)
          .optional()
          .describe("Instead of shared content and batch: whole emails, each with its own sender, recipients and content."),
        expires_at: expiresAt,
        topic_id: emailTopic,
        throttle,
        stream,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ emails, ...params }) => {
      if (!emails) {
        const sender = params.from ?? options.defaultFrom;
        if (!sender) return fail(noFrom);
        const { batch } = params;
        if (!batch) return fail("Give batch (shared content, one email per recipient) or emails (whole emails).");
        return call(() => client.emails.sendBatch({ ...params, batch, from: sender }));
      }
      const { from: defaultSender, ...shared } = params;
      if (Object.values(shared).some((v) => v !== undefined)) {
        return fail("With emails, give each email its own content: subject, html, text, template_id, expires_at, topic_id, throttle, stream and batch do not apply.");
      }
      if (emails.some((email) => !(email.from ?? defaultSender ?? options.defaultFrom))) return fail(noFrom);
      const list = emails.map((email) => {
        const replyTo = email.reply_to ?? options.defaultReplyTo;
        return { ...email, from: (email.from ?? defaultSender ?? options.defaultFrom)!, ...(replyTo ? { reply_to: replyTo } : {}) }; // checked above
      });
      return call(() => client.emails.sendBatch(list));
    },
  );

  server.registerTool(
    "check_email",
    {
      title: "Check email",
      description:
        "Check an email's content before sending it: broken links and images, missing parts and what hurts delivery. " +
        "Nothing is sent and nothing counts toward the plan. passed is false when an issue is an error; a warning can stay. " +
        "{{ placeholders }} may stay in.",
      inputSchema: {
        from: z.string().optional().describe("Also checks the sender and its domain."),
        subject: z.string().optional(),
        html: z.string().optional(),
        text: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (params) => call(() => client.emails.check(params)),
  );

  // Not read-only: it costs credits, and the API refuses it to an app with read-only access.
  server.registerTool(
    "validate_emails",
    {
      title: "Validate addresses",
      description:
        "Tell whether mail to addresses is likely to arrive, without sending any: deliverable, risky or undeliverable, " +
        "with a reason. Costs 40 credits per address (USD 0.016) and needs a paid plan; with a ps_test_ key " +
        "it is free and simulated.",
      inputSchema: { emails: z.array(z.string()).min(1).max(100).describe("1 to 100 addresses, such as jane@example.com.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ emails }) => call(() => client.emails.validateBatch(emails)),
  );

  server.registerTool(
    "get_email",
    {
      title: "Get email",
      description: "Get one sent email with its status and events (sent, delivered, opened, bounced, …).",
      inputSchema: { id: id("msg_", "email") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.emails.get(id)),
  );

  server.registerTool(
    "list_emails",
    {
      title: "List emails",
      description: "List sent emails, newest first, optionally filtered by status, search text, source, stream, tag, template or age.",
      inputSchema: {
        status: z.enum(emailStatuses).optional(),
        q: z.string().optional().describe("Search the subject, ID, sender and recipients."),
        source: z.enum(["api", "smtp"]).optional(),
        stream: z.string().optional().describe("Only emails sent in this stream."),
        tag: z.string().optional().describe("Only emails with this tag: name:value, such as category:receipt, or a name for all its values."),
        template_id: z.string().optional().describe("Only emails sent with this template (tmpl_…)."),
        days: z.number().int().min(1).optional().describe("Only emails created in the last N days. Ignored with from or to."),
        from: z.string().optional().describe("Only emails created on this day (YYYY-MM-DD) or later."),
        to: z.string().optional().describe("Only emails created on this day (YYYY-MM-DD) or earlier."),
        tz: z.string().optional().describe("IANA time zone for from and to, default UTC."),
        ...page,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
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

  server.registerTool(
    "reschedule_email",
    {
      title: "Reschedule email",
      description:
        "Move a scheduled email to another time in the future. Fails with cannot_reschedule once it is no longer " +
        "scheduled (being delivered, sent or canceled).",
      inputSchema: {
        id: id("msg_", "email"),
        scheduled_at: z.string().describe("A time in the future: RFC 3339 such as 2026-11-02T09:00:00Z, or a phrase such as \"in 2 hours\"."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.emails.update(id, params)),
  );

  // Domains

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description: "List the workspace's sending domains with their verification status.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, offset }) => call(() => client.domains.list({ limit, offset })),
  );

  server.registerTool(
    "get_domain",
    {
      title: "Get domain",
      description: "Get one domain with the DNS records it needs and whether each was found.",
      inputSchema: { id: id("dom_", "domain") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.domains.get(id)),
  );

  server.registerTool(
    "get_dmarc_report",
    {
      title: "Get DMARC report",
      description:
        "Get a domain's DMARC record and what mail providers reported about the mail sent in its name: messages and how " +
        "many passed, by sender. A sender that fails is either a service of the owner's to authorize, or a forger.",
      inputSchema: {
        id: id("dom_", "domain"),
        days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional().describe("Default 30."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id, days }) => call(() => client.domains.getDmarcReport(id, { days })),
  );

  server.registerTool(
    "add_domain",
    {
      title: "Add domain",
      description: "Add a sending domain. The response lists the DNS records it needs; verify_domain checks them once they are created.",
      inputSchema: {
        domain_name: z.string().describe("Such as acme.com or mail.acme.com."),
        custom_return_path: z
          .string()
          .optional()
          .describe(
            "The return path's subdomain, one label such as send (send.acme.com). Defaults to bounces; it cannot be " +
              "changed once the domain is added.",
          ),
        tls: tls.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.domains.create(params)),
  );

  server.registerTool(
    "update_domain",
    {
      title: "Update domain",
      description: "Change whether a domain's email may be delivered to servers without TLS. It applies to every email sent from the domain from then on.",
      inputSchema: { id: id("dom_", "domain"), tls },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ id, tls }) => call(() => client.domains.update(id, { tls })),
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
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.inbound.list({ limit, ...params })),
  );

  server.registerTool(
    "get_inbound",
    {
      title: "Get inbound email",
      description: "Get one received email with its headers, content, attachments list and SPF/DKIM/DMARC results.",
      inputSchema: { id: id("inb_", "inbound email") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.inbound.get(id)),
  );

  // Templates

  const templateFields = {
    alias: z
      .string()
      .optional()
      .describe(
        "An alias to use instead of the ID wherever a template ID goes, such as reset-password: 1 to 64 lowercase " +
          'letters, digits, hyphens and underscores, unique in the workspace. On update, "" removes it.',
      ),
    folder: z.string().optional().describe('The folder to keep it in, by name. On update, "" takes it out.'),
    subject_template: z.string().optional().describe("Subject, with {{ variable }} placeholders."),
    html_template: z.string().optional(),
    text_template: z.string().optional(),
    variables: z
      .array(
        z.union([
          z.string(),
          z.object({
            key: z.string().describe("Letters, digits and underscores, as in {{ order_id }}."),
            type: z.enum(["string", "number", "list"]).optional().describe("Default string. A list is for {{#each}}."),
            fallback_value: z.union([z.string(), z.number(), z.null()]).optional().describe("Of the variable's type; used when a send leaves it out. A list has none."),
          }),
        ]),
      )
      .max(50)
      .optional()
      .describe(
        "The variables it declares; a plain name is a string variable without a fallback. A send must give each one " +
          "without a fallback_value. Replaces the list on update ([] clears it).",
      ),
  };

  server.registerTool(
    "list_templates",
    {
      title: "List templates",
      description: "List stored email templates, with their folder, status (draft or published) and has_unpublished_versions.",
      inputSchema: { folder: z.string().optional().describe("Only the templates in this folder."), ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.templates.list({ limit, ...params })),
  );

  server.registerTool(
    "get_template",
    {
      title: "Get template",
      description:
        "Get one template with its subject, HTML, text and variables. These are its draft; emails are sent with the " +
        "version last published. status is draft until first published, and has_unpublished_versions says whether the " +
        "draft differs from the published version.",
      inputSchema: { id: templateId },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.get(id)),
  );

  server.registerTool(
    "create_template",
    {
      title: "Create template",
      description:
        "Create a draft template. Once published with publish_template, send_email can send it by its template_id. " +
        "Placeholders are written {{ name }}.",
      inputSchema: { name: z.string(), ...templateFields },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.templates.create(params as CreateTemplateParams)),
  );

  server.registerTool(
    "update_template",
    {
      title: "Update template",
      description:
        "Change a template's draft. Fields left out keep their current value. Emails keep using the published version " +
        "until publish_template.",
      inputSchema: { id: templateId, name: z.string().optional(), ...templateFields },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.templates.update(id, params as UpdateTemplateParams)),
  );

  server.registerTool(
    "publish_template",
    {
      title: "Publish template",
      description:
        "Publish a template's draft: every email sent with the template from then on uses it, in place of the version " +
        "published before.",
      inputSchema: { id: templateId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.publish(id)),
  );

  server.registerTool(
    "duplicate_template",
    {
      title: "Duplicate template",
      description: "Copy a template's draft into a new draft template named \"<name> (copy)\".",
      inputSchema: { id: templateId },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.duplicate(id)),
  );

  server.registerTool(
    "delete_template",
    {
      title: "Delete template",
      description: "Delete a template. Emails that use its ID can no longer be sent.",
      inputSchema: { id: templateId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.templates.delete(id)),
  );

  // Domain tracking

  server.registerTool(
    "get_tracking_domain",
    {
      title: "Get tracking domain",
      description:
        "Get a domain's tracking subdomain (such as links.acme.com) with its status and the CNAME record it needs. " +
        "hostname is null when the domain has none; its emails then track opens and clicks on track.postilon.com.",
      inputSchema: { id: id("dom_", "domain") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.domains.getTracking(id)),
  );

  server.registerTool(
    "set_tracking_domain",
    {
      title: "Set tracking domain",
      description:
        "Give a domain a tracking subdomain for its open pixel and click redirects, replacing any it has. The response " +
        "lists the CNAME record to create; it becomes active once the record is visible.",
      inputSchema: {
        id: id("dom_", "domain"),
        subdomain: z.string().describe("One label, such as links for links.acme.com."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.domains.setTracking(id, params)),
  );

  // Analytics

  server.registerTool(
    "get_analytics",
    {
      title: "Get analytics",
      description:
        "Count the workspace's emails per day (sent, delivered, opened, clicked, bounced, complained) with totals, " +
        "rates in percent, breakdowns per sender domain, mailbox provider of the recipients, tag and template, clicks per link, and bounce types.",
      inputSchema: {
        days: z.number().int().min(1).max(366).optional().describe("The last N days (default 30). Ignored with from and to."),
        from: z.string().optional().describe("First day, YYYY-MM-DD, with to."),
        to: z.string().optional().describe("Last day, YYYY-MM-DD, with from."),
        tz: z.string().optional().describe("IANA time zone for the days, such as Asia/Jakarta (default UTC)."),
        status: z.enum(emailStatuses).optional(),
        source: z.enum(["api", "smtp"]).optional(),
        stream: z.string().optional().describe("Only emails sent in this stream."),
        domain: z.string().optional().describe("Only emails from this sender domain, such as acme.com."),
        tag: z.string().optional().describe("Only emails with this tag: name:value, such as category:receipt, or a name for all its values."),
        template_id: z.string().optional().describe("Only emails sent with this template (tmpl_…)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    (params) => call(() => client.analytics.get(params)),
  );

  // Audience

  const contact = z.string().describe("The contact's ID (con_…) or email address.");
  const propertyValue = z.union([z.string(), z.number(), z.boolean()]);
  const contactFields = {
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    unsubscribed: z.boolean().optional().describe("True stops every broadcast to the contact."),
    topics: z
      .array(z.object({ id: z.string().describe("Topic ID (top_…)."), subscription: z.enum(["opt_in", "opt_out"]) }))
      .optional()
      .describe("Topic subscriptions to set."),
    consent: z
      .object({
        place: z.string().optional().describe("Where they agreed, such as Checkout page."),
        text: z.string().optional().describe("The words they agreed to."),
        given_at: z.string().optional().describe("When, as an RFC 3339 time, if not now."),
      })
      .optional()
      .describe("How the person agreed to be subscribed, kept in their consent records. A record of what really happened, which may serve as proof."),
  };

  server.registerTool(
    "list_contacts",
    {
      title: "List contacts",
      description: "List the Audience's contacts, newest first, optionally searched or limited to one segment.",
      inputSchema: {
        q: z.string().optional().describe("Search the address and names."),
        segment_id: z.string().optional().describe("Only contacts in this segment (seg_…)."),
        ...page,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.contacts.list({ limit, ...params })),
  );

  server.registerTool(
    "get_contact",
    {
      title: "Get contact",
      description: "Get one contact with their names, properties and whether they unsubscribed.",
      inputSchema: { contact },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ contact }) => call(() => client.contacts.get(contact)),
  );

  server.registerTool(
    "create_contact",
    {
      title: "Create contact",
      description:
        "Add a contact to the Audience, optionally into segments and with topic subscriptions. Every active automation " +
        "triggered by one of the segments starts a run, which can send real email to the contact.",
      inputSchema: {
        email: z.string(),
        ...contactFields,
        properties: z
          .record(z.string(), propertyValue)
          .optional()
          .describe("Values for contact properties already defined in the workspace, by key."),
        segments: z
          .array(z.object({ id: z.string().describe("Segment ID (seg_…).") }))
          .optional()
          .describe("Segments to add the contact to."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (params) => call(() => client.contacts.create(params)),
  );

  server.registerTool(
    "update_contact",
    {
      title: "Update contact",
      description:
        "Change a contact. Fields left out keep their value; properties are merged, and a null value removes one. " +
        "The email address cannot change. Every active automation triggered by a changed property or a segment the contact " +
        "is added to starts a run, which can send real email to them.",
      inputSchema: {
        contact,
        ...contactFields,
        properties: z.record(z.string(), propertyValue.nullable()).optional(),
        segments: z
          .array(z.object({ id: z.string().describe("Segment ID (seg_…).") }))
          .optional()
          .describe("Segments to add the contact to; it stays in the others."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ contact, ...params }) => call(() => client.contacts.update(contact, params)),
  );

  server.registerTool(
    "list_contact_consents",
    {
      title: "List contact consents",
      description:
        "List a contact's consent records, newest first: each time they were subscribed to or unsubscribed from " +
        "marketing email (topic_id null) or a topic, what made the change (source, source_id) and, when it was given, " +
        "how they agreed.",
      inputSchema: { contact, ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ contact, limit = 20, offset }) => call(() => client.contacts.listConsents(contact, { limit, offset })),
  );

  server.registerTool(
    "delete_contact",
    {
      title: "Delete contact",
      description: "Delete a contact for good, with their segment memberships and topic subscriptions.",
      inputSchema: { contact },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ contact }) => call(() => client.contacts.delete(contact)),
  );

  server.registerTool(
    "add_contact_to_segment",
    {
      title: "Add contact to segment",
      description:
        "Add a contact to a segment. Every active automation triggered by the segment starts a run, which can send real " +
        "email to the contact.",
      inputSchema: { contact, segment_id: id("seg_", "segment") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ contact, segment_id }) => call(() => client.contacts.addToSegment(contact, segment_id)),
  );

  server.registerTool(
    "remove_contact_from_segment",
    {
      title: "Remove contact from segment",
      description: "Remove a contact from a segment. The contact itself stays.",
      inputSchema: { contact, segment_id: id("seg_", "segment") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ contact, segment_id }) => call(() => client.contacts.removeFromSegment(contact, segment_id)),
  );

  server.registerTool(
    "list_segments",
    {
      title: "List segments",
      description: "List the Audience's segments with how many contacts each has. Broadcasts are sent to a segment.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.segments.list()),
  );

  server.registerTool(
    "create_segment",
    {
      title: "Create segment",
      description:
        "Create a segment. Without conditions it is empty, and add_contact_to_segment or create_contact puts contacts in it. " +
        "With conditions it is dynamic: it holds the contacts that meet them, kept up to date, and contacts cannot be added by hand.",
      inputSchema: {
        name: z.string().describe("1 to 100 characters."),
        conditions: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'A rule, {"type": "rule", "field", "operator", "value"}, or {"type": "and" | "or", "rules": [...]}. Fields: contact.email, ' +
              "contact.first_name, contact.last_name (text), contact.unsubscribed (true or false), contact.created_at, " +
              "contact.last_opened_at, contact.last_clicked_at (of broadcasts and automation emails), " +
              "contact.properties.<key> (a property defined in the workspace) and topic.<topic_id> (true when the contact receives it). Operators: " +
              "eq, neq, contains, starts_with, ends_with, exists and is_empty for text; eq, neq, gt, gte, lt, lte, exists and is_empty for " +
              "numbers; eq for true or false; within_days and older_than_days, with a number of days, for contact.created_at; " +
              "within_days, not_within_days (never counts too), exists and is_empty for the last open and click.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ name, conditions }) => call(() => client.segments.create({ name, conditions: conditions as SegmentConditions | undefined })),
  );

  server.registerTool(
    "list_topics",
    {
      title: "List topics",
      description:
        "List the topics contacts can subscribe to on their preference page, with each one's default subscription " +
        "and visibility. A broadcast with a topic_id goes only to contacts subscribed to it.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.topics.list()),
  );

  server.registerTool(
    "list_forms",
    {
      title: "List forms",
      description:
        "List signup forms (public pages that add people to the Audience), with each one's page (url), fields, " +
        "segments, topics, and how many signed up (signups) or still have to confirm (pending).",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.forms.list()),
  );

  server.registerTool(
    "list_form_submissions",
    {
      title: "List form submissions",
      description: "List a form's signups, newest first, with what each person filled in and whether they confirmed.",
      inputSchema: { id: id("frm_", "form"), status: z.enum(["pending", "confirmed"]).optional(), ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id, limit = 20, ...params }) => call(() => client.forms.listSubmissions(id, { limit, ...params })),
  );

  server.registerTool(
    "get_marketing_usage",
    {
      title: "Get marketing usage",
      description:
        "Get the workspace's Audience and broadcast usage against its plan: contacts, segments, broadcast and " +
        "automation emails this month, whether a card is on file and whether broadcasts can be sent at all.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.marketing.usage()),
  );

  // Broadcasts

  const broadcastFields = {
    name: z.string().optional().describe("For the workspace only; recipients never see it."),
    from: z.string().optional().describe('Sender on a verified domain, such as "Acme <news@acme.com>".'),
    reply_to: z.string().optional(),
    subject: z.string().optional().describe('May use placeholders such as {{ contact.first_name | "there" }}.'),
    preview_text: z.string().optional().describe("The line inboxes show after the subject."),
    segment_id: z.string().optional().describe("The segment it goes to (seg_…). Required to send."),
    topic_id: z.string().optional().describe("Only contacts subscribed to this topic (top_…) get it."),
    html: z.string().optional().describe("Must link to {{ unsubscribe_url }} before it can be sent."),
    text: z.string().optional(),
  };

  server.registerTool(
    "list_broadcasts",
    {
      title: "List broadcasts",
      description: "List broadcasts (marketing emails to a segment), newest first, with their status. Content is left out.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, offset }) => call(() => client.broadcasts.list({ limit, offset })),
  );

  server.registerTool(
    "get_broadcast",
    {
      title: "Get broadcast",
      description:
        "Get one broadcast with its content, status and, once sent, its stats. A scheduled broadcast that went back " +
        "to draft unsent has a status_reason: card_required, contacts_over_limit or marketing_limit_reached.",
      inputSchema: { id: id("bc_", "broadcast") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.broadcasts.get(id)),
  );

  server.registerTool(
    "create_broadcast",
    {
      title: "Create broadcast",
      description:
        "Save a broadcast as a draft. It sends nothing: send_broadcast_test sends a test of it, send_broadcast the broadcast itself.",
      inputSchema: broadcastFields,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.broadcasts.create(params)),
  );

  server.registerTool(
    "update_broadcast",
    {
      title: "Update broadcast",
      description: "Change a draft broadcast. Fields left out keep their current value.",
      inputSchema: { id: id("bc_", "broadcast"), ...broadcastFields },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.broadcasts.update(id, params)),
  );

  server.registerTool(
    "send_broadcast",
    {
      title: "Send broadcast",
      description:
        "Send a draft broadcast now, or schedule it with scheduled_at. This sends real email to every subscribed " +
        "contact in its segment and cannot be undone once it goes out; it needs a ps_live_ key.",
      inputSchema: {
        id: id("bc_", "broadcast"),
        scheduled_at: z.string().optional().describe("An RFC 3339 time, or a phrase such as \"in 1 hour\", up to 30 days ahead; left out, it is sent now."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ id, ...params }) => call(() => client.broadcasts.send(id, params)),
  );

  server.registerTool(
    "send_broadcast_test",
    {
      title: "Send broadcast test",
      description:
        "Send a broadcast to up to 5 addresses as a test, with [Test] before the subject. This sends real email " +
        "and needs a ps_live_ key.",
      inputSchema: {
        id: id("bc_", "broadcast"),
        to: z.array(z.string()).min(1).max(5).describe("1 to 5 addresses."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ id, ...params }) => call(() => client.broadcasts.test(id, params)),
  );

  server.registerTool(
    "cancel_broadcast",
    {
      title: "Cancel broadcast",
      description:
        "Cancel a scheduled broadcast, or stop the emails of a sent one that have not gone out yet. Emails already " +
        "sent cannot be recalled.",
      inputSchema: { id: id("bc_", "broadcast") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.broadcasts.cancel(id)),
  );

  // Automations and events

  const runStatuses = ["running", "completed", "failed", "canceled", "skipped", "quota_exceeded", "exited"] as const;

  server.registerTool(
    "list_automations",
    {
      title: "List automations",
      description: "List automations (emails sent to a contact after an event, segment or property trigger) with their status.",
      inputSchema: { status: z.enum(["draft", "active", "paused"]).optional(), ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.automations.list({ limit, ...params })),
  );

  server.registerTool(
    "get_automation",
    {
      title: "Get automation",
      description:
        "Get one automation with its trigger, its steps in full, its exit_events (events that end a contact's runs early, as exited), its exit_condition (ends a run before its next step once the contact matches) and its run stats. Step types: send_email, delay, " +
        "condition, wait_for_event (config: event_name, timeout such as \"3 days\", at most and by default 30 days, and " +
        "filter_rule, a condition on the event that arrives; the run waits until the contact receives the event or " +
        "the timeout passes, then goes on), add_to_segment (config.segment_id), contact_update (config: first_name, " +
        "last_name, unsubscribed, properties; a null property is removed, and a value {\"var\": \"event.<field>\"} or " +
        "{\"var\": \"contact.<field>\"} is read when the step runs), topic_update (config: topic_id, subscription " +
        "opt_in or opt_out), skip_repeats (config: skip \"for\" with a duration such as \"7 days\", or \"always\"; " +
        "ends the run as skipped when the contact already went through the step) and contact_delete (config {}; " +
        "deletes the contact and ends the run). A condition with branches goes on in " +
        "branches.condition_met when its rules match and branches.condition_not_met when not, each a nested list of " +
        "steps; one without branches ends the run when not met. Condition fields include event.<field>, " +
        "contact.<field>, email.opened and email.clicked (true when the contact opened, or clicked in, an email of the " +
        "run), and after a wait_for_event step wait_events.<event_name>[.<field>].",
      inputSchema: { id: id("aut_", "automation") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id }) => call(() => client.automations.get(id)),
  );

  const automationContent = {
    name: z.string().optional(),
    trigger: z
      .object({
        type: z.enum(["event", "segment", "property"]),
        event_name: z.string().optional().describe("For event, such as user.created."),
        segment_id: z.string().optional().describe("For segment: starts when a contact joins it."),
        property: z.string().optional().describe("For property: a contact property's key; starts when its value changes."),
      })
      .optional(),
    steps: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        "The steps in order, each { key, type, config } with a key of your own, as get_automation describes them. For example " +
          '{"key": "welcome", "type": "send_email", "config": {"from": "Acme <hello@acme.com>", "subject": "Welcome", "html": "<p>Hi {{ contact.first_name }}</p><p><a href=\\"{{ unsubscribe_url }}\\">Unsubscribe</a></p>"}}, ' +
          '{"key": "wait", "type": "delay", "config": {"duration": "3 days"}}. Every email needs a link to {{ unsubscribe_url }} to be activated. Replaces all steps.',
      ),
    exit_events: z
      .array(z.object({ event_name: z.string(), filter_rule: z.record(z.string(), z.unknown()).optional() }))
      .max(5)
      .optional()
      .describe("Events that end a contact's run early, such as order.paid."),
  };

  server.registerTool(
    "create_automation",
    {
      title: "Create automation",
      description:
        "Save an automation as a draft; it sends nothing until activate_automation. Needs a ps_live_ key. An existing " +
        "automation, read with get_automation, shows the form of every step.",
      inputSchema: { ...automationContent, name: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.automations.create({ ...params, status: "draft" } as CreateAutomationParams)),
  );

  server.registerTool(
    "update_automation",
    {
      title: "Update automation",
      description: "Change a draft or paused automation; of an active one only the name. Fields left out keep their value.",
      inputSchema: { id: id("aut_", "automation"), ...automationContent },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(() => client.automations.update(id, params as UpdateAutomationParams)),
  );

  server.registerTool(
    "activate_automation",
    {
      title: "Activate automation",
      description:
        "Check an automation and turn it on: from then on its trigger starts runs that send real email to contacts. " +
        "Needs a ps_live_ key.",
      inputSchema: { id: id("aut_", "automation") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ id }) => call(() => client.automations.activate(id)),
  );

  server.registerTool(
    "pause_automation",
    {
      title: "Pause automation",
      description: "Pause an active automation: no new runs start, and runs in progress wait at their step until it is active again.",
      inputSchema: { id: id("aut_", "automation") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.automations.pause(id)),
  );

  server.registerTool(
    "list_automation_runs",
    {
      title: "List automation runs",
      description:
        "List an automation's runs, newest first: each contact it started for, its status and reason (such as " +
        "skipped with skip_repeats, exited with exit_event or exit_condition, or failed with internal_error after errors on Postilon's side), the step it is at and the steps it went through: the email_id a send_email step " +
        "sent, the branch a condition took (condition_met or condition_not_met), the segment_id an add_to_segment step " +
        "added the contact to, the changes a contact_update step made, the topic_id and subscription a topic_update " +
        "step set, and for a wait_for_event step the event_name and the time it waits until (status waiting), then " +
        "the reason received or timed_out. wait_events holds the payloads of the events received, by name. A " +
        "retried run has retried_run_id, and the run that retries it retry_of.",
      inputSchema: {
        id: id("aut_", "automation"),
        status: z.array(z.enum(runStatuses)).optional().describe("Only runs with one of these statuses."),
        ...page,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ id, limit = 20, ...params }) => call(() => client.automations.listRuns(id, { limit, ...params })),
  );

  server.registerTool(
    "retry_automation_run",
    {
      title: "Retry automation run",
      description:
        "Retry a failed or quota_exceeded run without sending the event again; the automation must be active. A " +
        "failed run starts again from the trigger as a new run (retry_of), once, within 30 days of failing, and only " +
        "if it sent no email; a quota_exceeded run goes on at once (402 card_required or 429 " +
        "marketing_limit_reached while what held it is there). Returns the run that goes on. The run can send real " +
        "email to the contact, and change or delete the contact; it needs a ps_live_ key.",
      inputSchema: { id: id("aut_", "automation"), run_id: id("run_", "run") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ id, run_id }) => call(() => client.automations.retryRun(id, run_id)),
  );

  server.registerTool(
    "send_automation_step_test",
    {
      title: "Send automation step test",
      description:
        "Send one send_email step of an automation, in any branch, to up to 5 addresses as a test, with [Test] " +
        "before the subject. payload is a sample event for its {{ event.<field> }} placeholders. This sends real " +
        "email and needs a ps_live_ key.",
      inputSchema: {
        id: id("aut_", "automation"),
        step_key: z.string().describe("The step's key, as get_automation shows it."),
        to: z.array(z.string()).min(1).max(5).describe("1 to 5 addresses."),
        payload: z.record(z.string(), z.unknown()).optional().describe("A sample event for the {{ event.<field> }} placeholders."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ id, step_key, ...params }) => call(() => client.automations.testStep(id, step_key, params)),
  );

  server.registerTool(
    "send_event",
    {
      title: "Send event",
      description:
        "Send a custom event, such as user.created, for one contact. Every active automation triggered by it starts " +
        "a run, which can send real email to the contact; it needs a ps_live_ key. Name the contact with email or " +
        "contact_id, not both; an unknown address is added as a contact when an automation starts.",
      inputSchema: {
        event: z.string().describe("Event name: letters, digits, '.', ':', '-' or '_', such as user.created."),
        email: z.string().optional().describe("The contact's address."),
        contact_id: z.string().optional().describe("The contact's ID (con_…)."),
        payload: z.record(z.string(), z.unknown()).optional().describe("Event data, available to the automation's steps."),
        idempotency_key: z
          .string()
          .optional()
          .describe("For 24 hours, the same key for the same event and contact starts no more runs."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ idempotency_key, email, contact_id, ...params }) => {
      if (!email === !contact_id) return fail("Name the contact with either email or contact_id.");
      const who = email ? { email } : { contact_id: contact_id! };
      return call(() => client.events.send({ ...params, ...who }, { idempotencyKey: idempotency_key }));
    },
  );

  server.registerTool(
    "list_events",
    {
      title: "List events",
      description: "List the workspace's custom event names with their schema and how many were received in the last 30 days.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.events.list()),
  );

  // Inboxes

  const inbox = z.string().describe("The inbox's ID (ibx_…) or address.");
  const threadId = id("thr_", "thread");

  server.registerTool(
    "list_inboxes",
    {
      title: "List inboxes",
      description: "List the workspace's inboxes (addresses on inbound domains that receive and reply to email) with unread counts.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => call(() => client.inboxes.list()),
  );

  server.registerTool(
    "list_threads",
    {
      title: "List threads",
      description: "List an inbox's threads, most recently active first, with a snippet of the latest message.",
      inputSchema: {
        inbox,
        folders: z
          .array(z.enum(["inbox", "sent", "archive", "spam", "trash"]))
          .optional()
          .describe("Default inbox, or inbox, archive and sent with labels."),
        labels: z.array(z.string()).optional().describe("Label IDs (lbl_…); a thread with any of them matches."),
        read: z.boolean().optional(),
        assignee: z.string().optional().describe("A member's email address, or none for threads assigned to nobody."),
        q: z.string().optional().describe("Search text."),
        ...page,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ inbox, limit = 20, ...params }) => call(() => client.inboxes.listThreads(inbox, { limit, ...params })),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Get thread",
      description:
        "Get a thread with its messages, oldest first, and their content. Received ones have inb_ IDs, sent ones msg_.",
      inputSchema: { inbox, thread_id: threadId },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ inbox, thread_id }) =>
      call(async () => {
        const [thread, emails] = await Promise.all([
          client.inboxes.getThread(inbox, thread_id),
          client.inboxes.listThreadEmails(inbox, thread_id),
        ]);
        return { ...thread, emails: emails.data };
      }),
  );

  server.registerTool(
    "reply_to_thread_email",
    {
      title: "Reply to thread email",
      description:
        "Reply to one message of a thread from the inbox. This sends real email and needs a ps_live_ key. It goes to " +
        "the message's Reply-To or sender; the subject defaults to Re: and the thread's.",
      inputSchema: {
        inbox,
        thread_id: threadId,
        email_id: z.string().describe("The message to reply to (inb_… or msg_…)."),
        html: z.string().optional(),
        text: z.string().optional(),
        subject: z.string().optional(),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        reply_all: z.boolean().optional().describe("Also copy the message's other recipients."),
        idempotency_key: idempotencyKey,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ inbox, thread_id, email_id, idempotency_key, ...params }) =>
      call(() => client.inboxes.reply(inbox, thread_id, email_id, params, { idempotencyKey: idempotency_key })),
  );

  server.registerTool(
    "update_thread",
    {
      title: "Update thread",
      description:
        "Mark a thread read or unread, move it to another folder, or assign it to a member of the workspace. Threads in " +
        "trash are deleted for good after 30 days.",
      inputSchema: {
        inbox,
        thread_id: threadId,
        read: z.boolean().optional(),
        folder: z.enum(["inbox", "archive", "spam", "trash"]).optional(),
        assignee_email: z.string().nullable().optional().describe("An active member's email address; null assigns the thread to nobody."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ inbox, thread_id, ...params }) => call(() => client.inboxes.updateThread(inbox, thread_id, params)),
  );

  const draftContent = {
    to: addresses.optional().describe("Filled in for a reply. Checked when the draft is sent."),
    cc: addresses.optional(),
    bcc: addresses.optional(),
    subject: z.string().optional(),
    html: z.string().optional().describe("html and text are one message in two forms: giving either replaces both. A person can edit only a text draft in the dashboard."),
    text: z.string().optional(),
    reply_all: z.boolean().optional().describe("Only for a reply: also send it to the message's other recipients."),
  };
  const draftId = id("drf_", "draft");

  server.registerTool(
    "create_inbox",
    {
      title: "Create inbox",
      description: "Create an inbox for an address on one of the workspace's inbound domains, such as support@reply.acme.com. A workspace can have 3.",
      inputSchema: {
        email_address: z.string(),
        name: z.string().optional().describe("Shown in the dashboard; defaults to the address."),
        from_name: z.string().optional().describe("The sender name recipients see."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (params) => call(() => client.inboxes.create(params)),
  );

  server.registerTool(
    "send_inbox_email",
    {
      title: "Send inbox email",
      description: "Send a new email from an inbox's address, starting a thread. This sends real email and needs a ps_live_ key.",
      inputSchema: {
        inbox,
        to: addresses,
        cc: addresses.optional(),
        bcc: addresses.optional(),
        subject: z.string(),
        html: z.string().optional(),
        text: z.string().optional(),
        idempotency_key: idempotencyKey,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ inbox, idempotency_key, ...params }) => call(() => client.inboxes.send(inbox, params, { idempotencyKey: idempotency_key })),
  );

  server.registerTool(
    "forward_thread_email",
    {
      title: "Forward thread email",
      description:
        "Forward one message of a thread, with its attachments, to someone else from the inbox. This sends real email " +
        "and needs a ps_live_ key. The content and attachments leave the workspace for that address.",
      inputSchema: {
        inbox,
        thread_id: threadId,
        email_id: z.string().describe("The message to forward (inb_… or msg_…)."),
        to: addresses,
        cc: addresses.optional(),
        bcc: addresses.optional(),
        subject: z.string().optional().describe("Defaults to Fwd: and the message's subject."),
        html: z.string().optional().describe("A note above the forwarded message."),
        text: z.string().optional(),
        idempotency_key: idempotencyKey,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ inbox, thread_id, email_id, idempotency_key, ...params }) =>
      call(() => client.inboxes.forward(inbox, thread_id, email_id, params, { idempotencyKey: idempotency_key })),
  );

  server.registerTool(
    "list_drafts",
    {
      title: "List drafts",
      description: "List an inbox's drafts with their content, last changed first.",
      inputSchema: { inbox, thread_id: threadId.optional().describe("Only drafts that answer messages of this thread."), ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ inbox, limit = 20, ...params }) => call(() => client.inboxes.listDrafts(inbox, { limit, ...params })),
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create draft",
      description:
        "Write a draft in an inbox for a person to check and send; it sends nothing. With thread_id and " +
        "reply_to_email_id it answers that message; without them it is a new email. A message has one draft at a time: " +
        "if it has one already, that one is returned unchanged, and update_draft changes it.",
      inputSchema: {
        inbox,
        thread_id: threadId.optional(),
        reply_to_email_id: z.string().optional().describe("The message it answers (inb_… or msg_…)."),
        ...draftContent,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ inbox, ...params }) => call(() => client.inboxes.createDraft(inbox, params)),
  );

  server.registerTool(
    "update_draft",
    {
      title: "Update draft",
      description: "Change a draft; fields left out keep their value.",
      inputSchema: { inbox, draft_id: draftId, ...draftContent },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ inbox, draft_id, ...params }) => call(() => client.inboxes.updateDraft(inbox, draft_id, params)),
  );

  server.registerTool(
    "send_draft",
    {
      title: "Send draft",
      description:
        "Send a draft from its inbox and delete it. This sends real email and needs a ps_live_ key.",
      inputSchema: { inbox, draft_id: draftId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ inbox, draft_id }) => call(() => client.inboxes.sendDraft(inbox, draft_id)),
  );

  server.registerTool(
    "delete_draft",
    {
      title: "Delete draft",
      description: "Discard a draft without sending it.",
      inputSchema: { inbox, draft_id: draftId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ inbox, draft_id }) => call(() => client.inboxes.deleteDraft(inbox, draft_id)),
  );

  server.registerTool(
    "list_labels",
    {
      title: "List labels",
      description: "List an inbox's labels.",
      inputSchema: { inbox },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ inbox }) => call(() => client.inboxes.listLabels(inbox)),
  );

  server.registerTool(
    "create_label",
    {
      title: "Create label",
      description: "Create a label in an inbox.",
      inputSchema: { inbox, name: z.string(), color: z.string().optional().describe("#RRGGBB; picked when left out.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ inbox, ...params }) => call(() => client.inboxes.createLabel(inbox, params)),
  );

  server.registerTool(
    "set_thread_labels",
    {
      title: "Set thread labels",
      description: "Replace a thread's labels with these; include the ones to keep. An empty list clears them.",
      inputSchema: { inbox, thread_id: threadId, labels: z.array(z.string()).describe("Label IDs (lbl_…).") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ inbox, thread_id, labels }) => call(() => client.inboxes.setThreadLabels(inbox, thread_id, labels)),
  );

  // Webhooks and suppressions

  const webhookId = id("wh_", "webhook");
  const webhookEvents = z
    .array(z.string())
    .optional()
    .describe('Event types, such as email.bounced or inbox.email.received; ["*"] is every type, also those added later.');
  // An assistant misled by an email it reads could send a workspace's mail elsewhere for good, so new
  // webhooks and addresses are left to the dashboard, as forwarding rules are.
  /** The secret is for the endpoint's own code, not for a conversation. */
  const hideSecret = ({ signing_secret: _, ...webhook }: Webhook) => webhook;

  server.registerTool(
    "list_webhooks",
    {
      title: "List webhooks",
      description: "List webhook endpoints with their events, whether they are active and why Postilon turned one off. Signing secrets are left out; the dashboard shows them.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) =>
      call(async () => {
        const list = await client.webhooks.list({ limit, ...params });
        return { ...list, data: list.data.map(hideSecret) };
      }),
  );

  server.registerTool(
    "update_webhook",
    {
      title: "Update webhook",
      description: "Change a webhook's events, description or batching, or turn it on or off. Its address changes only in the dashboard, where webhooks are also created.",
      inputSchema: {
        id: webhookId,
        description: z.string().optional(),
        subscribed_events: webhookEvents,
        is_active: z.boolean().optional(),
        batch: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id, ...params }) => call(async () => hideSecret(await client.webhooks.update(id, params as UpdateWebhookParams))),
  );

  server.registerTool(
    "delete_webhook",
    {
      title: "Delete webhook",
      description: "Delete a webhook endpoint; it receives no more events.",
      inputSchema: { id: webhookId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.webhooks.delete(id)),
  );

  server.registerTool(
    "test_webhook",
    {
      title: "Test webhook",
      description: "Send a webhook.test event to an endpoint and return the delivery with the endpoint's response status.",
      inputSchema: { id: webhookId },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ id }) => call(() => client.webhooks.test(id)),
  );

  server.registerTool(
    "list_webhook_deliveries",
    {
      title: "List webhook deliveries",
      description: "List what was posted to webhook endpoints, newest first, with the payload, response status, attempts and last error.",
      inputSchema: { webhook_id: webhookId.optional(), ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.webhooks.listDeliveries({ limit, ...params })),
  );

  server.registerTool(
    "replay_webhook_delivery",
    {
      title: "Replay webhook delivery",
      description: "Send one webhook delivery again.",
      inputSchema: { id: z.string().describe("The delivery ID, as list_webhook_deliveries shows it.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ id }) => call(() => client.webhooks.replayDelivery(id)),
  );

  server.registerTool(
    "list_suppressions",
    {
      title: "List suppressions",
      description: "List addresses that get no more email, with the reason: hard_bounce, complaint, unsubscribe or manual.",
      inputSchema: { ...page },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ limit = 20, ...params }) => call(() => client.suppressions.list({ limit, ...params })),
  );

  server.registerTool(
    "add_suppression",
    {
      title: "Add suppression",
      description: "Stop email to an address, in one sending stream or in all.",
      inputSchema: { email_address: z.string(), stream: z.string().optional().describe("Only this stream; every stream when left out.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (params) => call(() => client.suppressions.create(params)),
  );

  server.registerTool(
    "remove_suppression",
    {
      title: "Remove suppression",
      description:
        "Allow email to an address again. Mail to an address that bounced, complained or " +
        "unsubscribed harms the domain's reputation.",
      inputSchema: { id: z.string().describe("The suppression ID, as list_suppressions shows it.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => call(() => client.suppressions.delete(id)),
  );

  return server;
}
