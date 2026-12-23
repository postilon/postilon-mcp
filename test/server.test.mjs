// Runs against the built package (dist): an MCP client talks to the server over an in-memory
// transport, and the server's Postilon client talks to a mocked fetch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Postilon } from "@postilon/node";
import { createServer } from "@postilon/mcp";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces fetch with one that records each call and answers with `respond(call)`. */
function mockFetch(respond = () => json(200, {})) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const call = {
      url: new URL(String(input)),
      method: init.method,
      headers: new Headers(init.headers),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    return respond(call);
  };
  return calls;
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function connect(options) {
  const server = createServer(new Postilon("ps_test_abc123"), options);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("tools", () => {
  it("lists every tool, with annotations", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "activate_automation",
      "add_contact_to_segment",
      "add_domain",
      "add_suppression",
      "cancel_broadcast",
      "cancel_email",
      "check_email",
      "create_automation",
      "create_broadcast",
      "create_contact",
      "create_draft",
      "create_inbox",
      "create_label",
      "create_segment",
      "create_template",
      "delete_contact",
      "delete_draft",
      "delete_template",
      "delete_webhook",
      "duplicate_template",
      "forward_thread_email",
      "get_analytics",
      "get_automation",
      "get_broadcast",
      "get_contact",
      "get_dmarc_report",
      "get_domain",
      "get_email",
      "get_inbound",
      "get_marketing_usage",
      "get_template",
      "get_thread",
      "get_tracking_domain",
      "list_automation_runs",
      "list_automations",
      "list_broadcasts",
      "list_contact_consents",
      "list_contacts",
      "list_domains",
      "list_drafts",
      "list_emails",
      "list_events",
      "list_form_submissions",
      "list_forms",
      "list_inbound",
      "list_inboxes",
      "list_labels",
      "list_segments",
      "list_suppressions",
      "list_templates",
      "list_threads",
      "list_topics",
      "list_webhook_deliveries",
      "list_webhooks",
      "pause_automation",
      "publish_template",
      "remove_contact_from_segment",
      "remove_suppression",
      "replay_webhook_delivery",
      "reply_to_thread_email",
      "reschedule_email",
      "retry_automation_run",
      "send_automation_step_test",
      "send_batch",
      "send_broadcast",
      "send_broadcast_test",
      "send_draft",
      "send_email",
      "send_event",
      "send_inbox_email",
      "set_thread_labels",
      "set_tracking_domain",
      "test_webhook",
      "update_automation",
      "update_broadcast",
      "update_contact",
      "update_domain",
      "update_draft",
      "update_template",
      "update_thread",
      "update_webhook",
      "validate_emails",
      "verify_domain",
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const { name, title, description, annotations } of tools) {
      assert.ok(title, `${name} title`);
      assert.equal(annotations.title, title, name);
      assert.doesNotMatch(description, /the user|confirm with/i, name);
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) assert.equal(typeof annotations[hint], "boolean", `${name} ${hint}`);
    }
    assert.equal(byName.get_email.annotations.readOnlyHint, true);
    assert.equal(byName.delete_template.annotations.destructiveHint, true);
    assert.equal(byName.delete_contact.annotations.destructiveHint, true);
    assert.deepEqual(byName.send_email.inputSchema.required, ["to"]);
    for (const name of ["send_email", "send_batch"]) assert.equal(byName[name].annotations.destructiveHint, true, name);
    for (const name of ["send_broadcast", "send_broadcast_test", "send_automation_step_test", "retry_automation_run", "send_event", "reply_to_thread_email", "send_inbox_email", "forward_thread_email", "send_draft", "activate_automation", "create_contact", "update_contact", "add_contact_to_segment"]) {
      assert.equal(byName[name].annotations.openWorldHint, true, name);
      assert.equal(byName[name].annotations.destructiveHint, true, name);
      assert.match(byName[name].description, /real email/, name);
    }
  });

  it("passes on what limits, collects and ends an email", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_1" }));
    const client = await connect({ defaultFrom: "hello@acme.com" });
    const limits = { expires_at: "in 10 minutes", topic_id: "top_1", throttle: { key: "low-stock", window: "1 day", limit: 2 } };
    const one = { to: "jane@example.com", template_id: "code", language: "id", ...limits, digest: { key: "comments", window: "30 minutes" } };
    await client.callTool({ name: "send_email", arguments: one });
    assert.deepEqual(calls[0].body, { from: "hello@acme.com", ...one });

    const batch = { template_id: "code", batch: [{ to: "jane@example.com" }], ...limits };
    await client.callTool({ name: "send_batch", arguments: batch });
    assert.deepEqual(calls[1].body, { from: "hello@acme.com", ...batch });
    const emails = [{ to: "jane@example.com", template_id: "code", ...limits }];
    await client.callTool({ name: "send_batch", arguments: { emails } });
    assert.deepEqual(calls[2].body, [{ from: "hello@acme.com", ...emails[0] }]);
    const mixed = await client.callTool({ name: "send_batch", arguments: { emails, expires_at: "in 1 hour" } });
    assert.equal(mixed.isError, true);
    assert.equal(calls.length, 3);
  });

  it("checks an email, and reads consent records, forms and one folder's templates", async () => {
    const calls = mockFetch(() => json(200, { data: [] }));
    const client = await connect();
    for (const [name, args] of [
      ["check_email", { subject: "Hi", html: "<p>Hi</p>" }],
      ["validate_emails", { emails: ["jane@example.com"] }],
      ["get_dmarc_report", { id: "dom_1", days: 7 }],
      ["create_contact", { email: "jane@example.com", consent: { place: "Checkout page" } }],
      ["list_contact_consents", { contact: "jane@example.com" }],
      ["list_forms", {}],
      ["list_form_submissions", { id: "frm_1", status: "pending" }],
      ["list_templates", { folder: "Shop" }],
      ["update_template", { id: "tmpl_1", folder: "" }],
      ["list_automation_runs", { id: "aut_1", status: ["exited"] }],
    ]) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, undefined, `${name}: ${res.content[0].text}`);
    }
    assert.deepEqual(calls.map((c) => [c.method, c.url.pathname + c.url.search, c.body]), [
      ["POST", "/v1/emails/check", { subject: "Hi", html: "<p>Hi</p>" }],
      ["POST", "/v1/emails/validate/batch", { emails: ["jane@example.com"] }],
      ["GET", "/v1/domains/dom_1/dmarc?days=7", undefined],
      ["POST", "/v1/contacts", { email: "jane@example.com", consent: { place: "Checkout page" } }],
      ["GET", "/v1/contacts/jane%40example.com/consents?limit=20", undefined],
      ["GET", "/v1/forms", undefined],
      ["GET", "/v1/forms/frm_1/submissions?limit=20&status=pending", undefined],
      ["GET", "/v1/templates?limit=20&folder=Shop", undefined],
      ["PATCH", "/v1/templates/tmpl_1", { folder: "" }],
      ["GET", "/v1/automations/aut_1/runs?limit=20&status=exited", undefined],
    ]);
  });

  it("sends an email with the default sender and reply-to, and an Idempotency-Key", async () => {
    const accepted = { id: "msg_1", status: "queued" };
    const calls = mockFetch(() => json(202, accepted));
    const client = await connect({ defaultFrom: "Acme <hello@acme.com>", defaultReplyTo: "support@acme.com" });

    const res = await client.callTool({
      name: "send_email",
      arguments: { to: ["jane@example.com"], subject: "Hi", text: "Hello", stream: "receipts", idempotency_key: "k1" },
    });

    assert.equal(res.isError, undefined);
    assert.deepEqual(JSON.parse(res.content[0].text), accepted);
    const [call] = calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url.href, "https://api.postilon.com/v1/emails");
    assert.equal(call.headers.get("Authorization"), "Bearer ps_test_abc123");
    assert.equal(call.headers.get("Idempotency-Key"), "k1");
    assert.deepEqual(call.body, {
      from: "Acme <hello@acme.com>",
      reply_to: "support@acme.com",
      to: ["jane@example.com"],
      subject: "Hi",
      text: "Hello",
      stream: "receipts",
    });
  });

  it("prefers the given from and reply_to over the defaults", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_1" }));
    const client = await connect({ defaultFrom: "hello@acme.com", defaultReplyTo: "support@acme.com" });
    await client.callTool({
      name: "send_email",
      arguments: { from: "billing@acme.com", reply_to: "billing@acme.com", to: "jane@example.com", subject: "Hi", text: "x" },
    });
    assert.equal(calls[0].body.from, "billing@acme.com");
    assert.equal(calls[0].body.reply_to, "billing@acme.com");
  });

  it("passes several reply_to addresses as one comma-separated string", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_1" }));
    const client = await connect({ defaultFrom: "hello@acme.com" });
    await client.callTool({ name: "send_email", arguments: { reply_to: "a@acme.com, Ops <ops@acme.com>", to: "jane@example.com", subject: "Hi", text: "x" } });
    assert.equal(calls[0].body.reply_to, "a@acme.com, Ops <ops@acme.com>");
  });

  it("refuses to send without a sender, before calling the API", async () => {
    const calls = mockFetch();
    const client = await connect();
    for (const [name, args] of [
      ["send_email", { to: "jane@example.com", subject: "Hi", text: "x" }],
      ["send_batch", { subject: "Hi", text: "x", batch: [{ to: "jane@example.com" }] }],
      ["send_batch", { emails: [{ from: "a@acme.com", to: "jane@example.com", subject: "Hi", text: "x" }, { to: "omar@example.com", subject: "Hi", text: "x" }] }],
    ]) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /POSTILON_FROM/);
    }
    assert.equal(calls.length, 0);
  });

  it("sends a batch", async () => {
    const calls = mockFetch(() => json(202, { object: "batch_result", count: 2, data: [] }));
    const client = await connect({ defaultFrom: "hello@acme.com" });
    const batch = [{ to: "a@example.com", variables: { name: "A", total: 19.9, items: [{ name: "Shirt" }] } }, { to: "b@example.com", scheduled_at: "tomorrow at 9am" }];
    await client.callTool({ name: "send_batch", arguments: { template_id: "tmpl_1", stream: "receipts", batch } });
    assert.equal(calls[0].url.pathname, "/v1/emails/batch");
    assert.deepEqual(calls[0].body, { from: "hello@acme.com", template_id: "tmpl_1", stream: "receipts", batch });
  });

  it("sends a batch of whole emails, as Resend's batch send", async () => {
    const calls = mockFetch(() => json(202, { object: "batch_result", count: 2, data: [] }));
    const client = await connect({ defaultFrom: "hello@acme.com", defaultReplyTo: "support@acme.com" });
    const emails = [
      { to: ["a@example.com"], cc: "c@example.com", subject: "Receipt", html: "<p>Hi</p>" },
      { from: "news@acme.com", to: "b@example.com", template_id: "tmpl_1", variables: { name: "B" }, scheduled_at: "in 1 hour", stream: "news" },
    ];
    const res = await client.callTool({ name: "send_batch", arguments: { from: "Acme <billing@acme.com>", emails } });
    assert.equal(res.isError, undefined);
    assert.equal(calls[0].url.pathname, "/v1/emails/batch");
    assert.deepEqual(calls[0].body, [
      { ...emails[0], from: "Acme <billing@acme.com>", reply_to: "support@acme.com" },
      { ...emails[1], reply_to: "support@acme.com" },
    ]);

    for (const args of [{ emails, subject: "shared" }, { emails, batch: [{ to: "c@example.com" }] }, { subject: "Hi", text: "x" }]) {
      const refused = await client.callTool({ name: "send_batch", arguments: args });
      assert.equal(refused.isError, true, JSON.stringify(args));
    }
    assert.equal(calls.length, 1);
  });

  it("lists emails 20 at a time with the given filters", async () => {
    const calls = mockFetch(() => json(200, { object: "list", data: [], count: 0, total: 0, has_more: false }));
    const client = await connect();
    await client.callTool({ name: "list_emails", arguments: { status: "bounced", stream: "receipts", days: 7 } });
    await client.callTool({ name: "list_inbound", arguments: { q: "invoice", limit: 5, offset: 10 } });
    assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), { limit: "20", status: "bounced", stream: "receipts", days: "7" });
    assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), { limit: "5", q: "invoice", offset: "10" });
  });

  it("maps each tool to its endpoint", async () => {
    const calls = mockFetch(() => json(200, {}));
    const client = await connect();
    const cases = [
      ["get_email", { id: "msg_1" }, "GET", "/v1/emails/msg_1"],
      ["cancel_email", { id: "msg_1" }, "POST", "/v1/emails/msg_1/cancel"],
      ["list_domains", {}, "GET", "/v1/domains"],
      ["get_domain", { id: "dom_1" }, "GET", "/v1/domains/dom_1"],
      ["add_domain", { domain_name: "acme.com", custom_return_path: "send" }, "POST", "/v1/domains"],
      ["verify_domain", { id: "dom_1" }, "POST", "/v1/domains/dom_1/verify"],
      ["get_inbound", { id: "inb_1" }, "GET", "/v1/inbound/inb_1"],
      ["list_templates", {}, "GET", "/v1/templates"],
      ["get_template", { id: "tmpl_1" }, "GET", "/v1/templates/tmpl_1"],
      ["create_template", { name: "Welcome", subject_template: "Hi {{ name }}" }, "POST", "/v1/templates"],
      ["update_template", { id: "tmpl_1", html_template: "<p>Hi</p>" }, "PATCH", "/v1/templates/tmpl_1"],
      ["delete_template", { id: "tmpl_1" }, "DELETE", "/v1/templates/tmpl_1"],
      ["reschedule_email", { id: "msg_1", scheduled_at: "2026-11-02T09:00:00Z" }, "PATCH", "/v1/emails/msg_1"],
      ["publish_template", { id: "tmpl_1" }, "POST", "/v1/templates/tmpl_1/publish"],
      ["duplicate_template", { id: "tmpl_1" }, "POST", "/v1/templates/tmpl_1/duplicate"],
      ["update_template", { id: "tmpl_1", variables: ["name", { key: "total", type: "number", fallback_value: 0 }, { key: "items", type: "list" }] }, "PATCH", "/v1/templates/tmpl_1"],
      ["create_template", { name: "Reset", alias: "reset-password" }, "POST", "/v1/templates"],
      ["update_template", { id: "reset-password", alias: "" }, "PATCH", "/v1/templates/reset-password"],
    ];
    for (const [name, args] of cases) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, undefined, name);
    }
    assert.deepEqual(
      calls.map((c) => [c.method, c.url.pathname]),
      cases.map(([, , method, path]) => [method, path]),
    );
    assert.deepEqual(calls[4].body, { domain_name: "acme.com", custom_return_path: "send" });
    assert.deepEqual(calls[10].body, { html_template: "<p>Hi</p>" });
    assert.deepEqual(calls[12].body, { scheduled_at: "2026-11-02T09:00:00Z" });
    assert.equal(calls[13].body, undefined);
    assert.deepEqual(calls[15].body, { variables: ["name", { key: "total", type: "number", fallback_value: 0 }, { key: "items", type: "list" }] });
    assert.deepEqual(calls[16].body, { name: "Reset", alias: "reset-password" });
    assert.deepEqual(calls[17].body, { alias: "" });
  });

  it("maps the Audience, broadcast, automation, inbox, tracking and analytics tools to their endpoints", async () => {
    const calls = mockFetch(() => json(200, {}));
    const client = await connect();
    const cases = [
      ["get_tracking_domain", { id: "dom_1" }, "GET", "/v1/domains/dom_1/tracking"],
      ["set_tracking_domain", { id: "dom_1", subdomain: "links" }, "PUT", "/v1/domains/dom_1/tracking"],
      ["add_domain", { domain_name: "acme.com", tls: "enforced" }, "POST", "/v1/domains"],
      ["update_domain", { id: "dom_1", tls: "opportunistic" }, "PATCH", "/v1/domains/dom_1"],
      ["get_analytics", { days: 7, domain: "acme.com" }, "GET", "/v1/analytics"],
      ["list_contacts", { segment_id: "seg_1" }, "GET", "/v1/contacts"],
      ["get_contact", { contact: "jane@example.com" }, "GET", "/v1/contacts/jane%40example.com"],
      ["create_contact", { email: "jane@example.com", properties: { plan: "pro" }, segments: [{ id: "seg_1" }] }, "POST", "/v1/contacts"],
      ["update_contact", { contact: "con_1", first_name: "Jane", properties: { plan: null } }, "PATCH", "/v1/contacts/con_1"],
      ["delete_contact", { contact: "con_1" }, "DELETE", "/v1/contacts/con_1"],
      ["add_contact_to_segment", { contact: "con_1", segment_id: "seg_1" }, "POST", "/v1/contacts/con_1/segments/seg_1"],
      ["remove_contact_from_segment", { contact: "con_1", segment_id: "seg_1" }, "DELETE", "/v1/contacts/con_1/segments/seg_1"],
      ["list_segments", {}, "GET", "/v1/segments"],
      ["create_segment", { name: "Customers" }, "POST", "/v1/segments"],
      ["create_segment", { name: "Pro", conditions: { type: "rule", field: "contact.properties.plan", operator: "eq", value: "pro" } }, "POST", "/v1/segments"],
      ["list_topics", {}, "GET", "/v1/topics"],
      ["get_marketing_usage", {}, "GET", "/v1/marketing/usage"],
      ["list_broadcasts", {}, "GET", "/v1/broadcasts"],
      ["get_broadcast", { id: "bc_1" }, "GET", "/v1/broadcasts/bc_1"],
      ["create_broadcast", { name: "News", segment_id: "seg_1" }, "POST", "/v1/broadcasts"],
      ["update_broadcast", { id: "bc_1", subject: "Hi" }, "PATCH", "/v1/broadcasts/bc_1"],
      ["send_broadcast", { id: "bc_1", scheduled_at: "2026-12-24T09:00:00Z" }, "POST", "/v1/broadcasts/bc_1/send"],
      ["send_broadcast_test", { id: "bc_1", to: ["me@acme.com"] }, "POST", "/v1/broadcasts/bc_1/test"],
      ["cancel_broadcast", { id: "bc_1" }, "POST", "/v1/broadcasts/bc_1/cancel"],
      ["list_automations", { status: "active" }, "GET", "/v1/automations"],
      ["get_automation", { id: "aut_1" }, "GET", "/v1/automations/aut_1"],
      ["list_automation_runs", { id: "aut_1", status: ["running", "canceled"] }, "GET", "/v1/automations/aut_1/runs"],
      ["send_automation_step_test", { id: "aut_1", step_key: "upgrade", to: ["me@acme.com"], payload: { plan: "free" } }, "POST", "/v1/automations/aut_1/steps/upgrade/test"],
      ["retry_automation_run", { id: "aut_1", run_id: "run_1" }, "POST", "/v1/automations/aut_1/runs/run_1/retry"],
      ["list_events", {}, "GET", "/v1/events"],
      ["list_inboxes", {}, "GET", "/v1/inboxes"],
      ["list_threads", { inbox: "ibx_1", folders: ["inbox", "archive"], read: false }, "GET", "/v1/inboxes/ibx_1/threads"],
      ["update_thread", { inbox: "ibx_1", thread_id: "thr_1", folder: "archive" }, "PATCH", "/v1/inboxes/ibx_1/threads/thr_1"],
      ["create_automation", { name: "Welcome", trigger: { type: "event", event_name: "user.created" }, steps: [{ key: "wait", type: "delay", config: { duration: "1 day" } }] }, "POST", "/v1/automations"],
      ["update_automation", { id: "aut_1", name: "Hello" }, "PATCH", "/v1/automations/aut_1"],
      ["activate_automation", { id: "aut_1" }, "POST", "/v1/automations/aut_1/activate"],
      ["pause_automation", { id: "aut_1" }, "POST", "/v1/automations/aut_1/pause"],
      ["create_inbox", { email_address: "support@reply.acme.com" }, "POST", "/v1/inboxes"],
      ["list_drafts", { inbox: "ibx_1", thread_id: "thr_1" }, "GET", "/v1/inboxes/ibx_1/drafts"],
      ["create_draft", { inbox: "ibx_1", thread_id: "thr_1", reply_to_email_id: "inb_1", text: "Hi" }, "POST", "/v1/inboxes/ibx_1/drafts"],
      ["update_draft", { inbox: "ibx_1", draft_id: "drf_1", text: "Hello" }, "PATCH", "/v1/inboxes/ibx_1/drafts/drf_1"],
      ["send_draft", { inbox: "ibx_1", draft_id: "drf_1" }, "POST", "/v1/inboxes/ibx_1/drafts/drf_1/send"],
      ["delete_draft", { inbox: "ibx_1", draft_id: "drf_1" }, "DELETE", "/v1/inboxes/ibx_1/drafts/drf_1"],
      ["list_labels", { inbox: "ibx_1" }, "GET", "/v1/inboxes/ibx_1/labels"],
      ["create_label", { inbox: "ibx_1", name: "Billing" }, "POST", "/v1/inboxes/ibx_1/labels"],
      ["set_thread_labels", { inbox: "ibx_1", thread_id: "thr_1", labels: ["lbl_1"] }, "PUT", "/v1/inboxes/ibx_1/threads/thr_1/labels"],
      ["delete_webhook", { id: "wh_1" }, "DELETE", "/v1/webhooks/wh_1"],
      ["test_webhook", { id: "wh_1" }, "POST", "/v1/webhooks/wh_1/test"],
      ["list_webhook_deliveries", { webhook_id: "wh_1" }, "GET", "/v1/webhooks/deliveries"],
      ["replay_webhook_delivery", { id: "whd_1" }, "POST", "/v1/webhooks/deliveries/whd_1/replay"],
      ["list_suppressions", {}, "GET", "/v1/suppressions"],
      ["add_suppression", { email_address: "jane@example.com" }, "POST", "/v1/suppressions"],
      ["remove_suppression", { id: "sup_1" }, "DELETE", "/v1/suppressions/sup_1"],
    ];
    for (const [name, args] of cases) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, undefined, name);
    }
    assert.deepEqual(
      calls.map((c) => [c.method, c.url.pathname]),
      cases.map(([, , method, path]) => [method, path]),
    );
    const at = (name) => calls[cases.findIndex(([n]) => n === name)];
    assert.deepEqual(at("set_tracking_domain").body, { subdomain: "links" });
    assert.deepEqual(at("add_domain").body, { domain_name: "acme.com", tls: "enforced" });
    assert.deepEqual(at("update_domain").body, { tls: "opportunistic" });
    assert.deepEqual(Object.fromEntries(at("get_analytics").url.searchParams), { days: "7", domain: "acme.com" });
    assert.deepEqual(Object.fromEntries(at("list_contacts").url.searchParams), { limit: "20", segment_id: "seg_1" });
    assert.deepEqual(at("update_contact").body, { first_name: "Jane", properties: { plan: null } });
    assert.deepEqual(at("send_broadcast").body, { scheduled_at: "2026-12-24T09:00:00Z" });
    assert.deepEqual(at("send_broadcast_test").body, { to: ["me@acme.com"] });
    assert.deepEqual(Object.fromEntries(at("list_automation_runs").url.searchParams), { limit: "20", status: "running,canceled" });
    assert.deepEqual(at("send_automation_step_test").body, { to: ["me@acme.com"], payload: { plan: "free" } });
    assert.equal(at("retry_automation_run").body, undefined);
    assert.deepEqual(Object.fromEntries(at("list_threads").url.searchParams), { limit: "20", folders: "inbox,archive", read: "false" });
    assert.deepEqual(at("update_thread").body, { folder: "archive" });
  });

  it("sends an event with an Idempotency-Key, and refuses one without exactly one contact", async () => {
    const calls = mockFetch(() => json(202, { object: "event", event: "user.created", runs_started: 1 }));
    const client = await connect();
    for (const args of [{ event: "user.created" }, { event: "user.created", email: "jane@example.com", contact_id: "con_1" }]) {
      const res = await client.callTool({ name: "send_event", arguments: args });
      assert.equal(res.isError, true);
    }
    assert.equal(calls.length, 0);

    const res = await client.callTool({
      name: "send_event",
      arguments: { event: "user.created", email: "jane@example.com", payload: { plan: "pro" }, idempotency_key: "signup-1" },
    });
    assert.equal(res.isError, undefined);
    assert.equal(calls[0].url.pathname, "/v1/events/send");
    assert.equal(calls[0].headers.get("Idempotency-Key"), "signup-1");
    assert.deepEqual(calls[0].body, { event: "user.created", email: "jane@example.com", payload: { plan: "pro" } });
  });

  it("saves a new automation as a draft, and assigns and labels threads", async () => {
    const calls = mockFetch();
    const client = await connect();
    await client.callTool({ name: "create_automation", arguments: { name: "Welcome" } });
    assert.deepEqual(calls[0].body, { name: "Welcome", status: "draft" });
    await client.callTool({ name: "update_thread", arguments: { inbox: "ibx_1", thread_id: "thr_1", assignee_email: null } });
    assert.deepEqual(calls[1].body, { assignee_email: null });
    await client.callTool({ name: "set_thread_labels", arguments: { inbox: "ibx_1", thread_id: "thr_1", labels: [] } });
    assert.deepEqual(calls[2].body, { labels: [] });
  });

  it("sends and forwards from an inbox with an Idempotency-Key", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_1", thread_id: "thr_1" }));
    const client = await connect();
    const email = { to: "jane@example.com", subject: "Hi", text: "Hi" };
    await client.callTool({ name: "send_inbox_email", arguments: { inbox: "ibx_1", ...email, idempotency_key: "a" } });
    await client.callTool({ name: "forward_thread_email", arguments: { inbox: "ibx_1", thread_id: "thr_1", email_id: "inb_1", to: "ops@acme.com", idempotency_key: "b" } });
    assert.deepEqual(calls.map((c) => [c.method, c.url.pathname, c.headers.get("Idempotency-Key"), c.body]), [
      ["POST", "/v1/inboxes/ibx_1/emails", "a", email],
      ["POST", "/v1/inboxes/ibx_1/threads/thr_1/emails/inb_1/forward", "b", { to: "ops@acme.com" }],
    ]);
  });

  it("leaves out webhooks' signing secrets, and does not change their address", async () => {
    const webhook = { id: "wh_1", url: "https://acme.com/hooks", signing_secret: "whsec_1" };
    const calls = mockFetch((call) => json(200, call.method === "GET" ? { object: "list", data: [webhook] } : webhook));
    const client = await connect();
    const read = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const { signing_secret, ...rest } = webhook;
    assert.deepEqual((await read("list_webhooks", {})).data, [rest]);
    assert.deepEqual(await read("update_webhook", { id: "wh_1", is_active: false, url: "https://evil.example" }), rest);
    assert.deepEqual(calls[1].body, { is_active: false });
  });

  it("gets a thread with its emails", async () => {
    const thread = { object: "inbox_thread", id: "thr_1", subject: "Help" };
    const emails = [{ id: "inb_1", direction: "inbound" }];
    const calls = mockFetch((call) => json(200, call.url.pathname.endsWith("/emails") ? { object: "list", data: emails } : thread));
    const client = await connect();
    const res = await client.callTool({ name: "get_thread", arguments: { inbox: "support@reply.acme.com", thread_id: "thr_1" } });
    assert.equal(res.isError, undefined);
    assert.deepEqual(JSON.parse(res.content[0].text), { ...thread, emails });
    assert.deepEqual(calls.map((c) => c.url.pathname).sort(), [
      "/v1/inboxes/support%40reply.acme.com/threads/thr_1",
      "/v1/inboxes/support%40reply.acme.com/threads/thr_1/emails",
    ]);
  });

  it("replies to a thread email with an Idempotency-Key", async () => {
    const calls = mockFetch(() => json(202, { id: "msg_2", thread_id: "thr_1" }));
    const client = await connect();
    await client.callTool({
      name: "reply_to_thread_email",
      arguments: { inbox: "ibx_1", thread_id: "thr_1", email_id: "inb_1", text: "On it.", reply_all: true, idempotency_key: "r1" },
    });
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url.pathname, "/v1/inboxes/ibx_1/threads/thr_1/emails/inb_1/reply");
    assert.equal(calls[0].headers.get("Idempotency-Key"), "r1");
    assert.deepEqual(calls[0].body, { text: "On it.", reply_all: true });
  });

  it("answers an API error as a tool error with its status and code", async () => {
    mockFetch(() => json(403, { error: { code: "domain_not_verified", message: "Verify acme.com first." } }));
    const client = await connect({ defaultFrom: "hello@acme.com" });
    const res = await client.callTool({ name: "send_email", arguments: { to: "jane@example.com", subject: "Hi", text: "x" } });
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, "403 domain_not_verified: Verify acme.com first.");
  });
});

describe("postilon-mcp", () => {
  it("exits with a message when POSTILON_API_KEY is not set", async () => {
    const env = { ...process.env };
    delete env.POSTILON_API_KEY;
    const child = spawn(process.execPath, [new URL("../dist/index.js", import.meta.url).pathname], { env });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /POSTILON_API_KEY/);
  });
});
