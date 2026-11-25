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
      "add_domain",
      "cancel_email",
      "create_template",
      "delete_template",
      "get_domain",
      "get_email",
      "get_inbound",
      "get_template",
      "list_domains",
      "list_emails",
      "list_inbound",
      "list_templates",
      "send_batch",
      "send_email",
      "update_template",
      "verify_domain",
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.equal(byName.get_email.annotations.readOnlyHint, true);
    assert.equal(byName.delete_template.annotations.destructiveHint, true);
    assert.deepEqual(byName.send_email.inputSchema.required, ["to"]);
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

  it("refuses to send without a sender, before calling the API", async () => {
    const calls = mockFetch();
    const client = await connect();
    for (const [name, args] of [
      ["send_email", { to: "jane@example.com", subject: "Hi", text: "x" }],
      ["send_batch", { subject: "Hi", text: "x", batch: [{ to: "jane@example.com" }] }],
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
    const batch = [{ to: "a@example.com", variables: { name: "A" } }, { to: "b@example.com" }];
    await client.callTool({ name: "send_batch", arguments: { template_id: "tmpl_1", stream: "receipts", batch } });
    assert.equal(calls[0].url.pathname, "/v1/emails/batch");
    assert.deepEqual(calls[0].body, { from: "hello@acme.com", template_id: "tmpl_1", stream: "receipts", batch });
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
      ["add_domain", { domain_name: "acme.com" }, "POST", "/v1/domains"],
      ["verify_domain", { id: "dom_1" }, "POST", "/v1/domains/dom_1/verify"],
      ["get_inbound", { id: "inb_1" }, "GET", "/v1/inbound/inb_1"],
      ["list_templates", {}, "GET", "/v1/templates"],
      ["get_template", { id: "tmpl_1" }, "GET", "/v1/templates/tmpl_1"],
      ["create_template", { name: "Welcome", subject_template: "Hi {{ name }}" }, "POST", "/v1/templates"],
      ["update_template", { id: "tmpl_1", html_template: "<p>Hi</p>" }, "PATCH", "/v1/templates/tmpl_1"],
      ["delete_template", { id: "tmpl_1" }, "DELETE", "/v1/templates/tmpl_1"],
    ];
    for (const [name, args] of cases) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, undefined, name);
    }
    assert.deepEqual(
      calls.map((c) => [c.method, c.url.pathname]),
      cases.map(([, , method, path]) => [method, path]),
    );
    assert.deepEqual(calls[4].body, { domain_name: "acme.com" });
    assert.deepEqual(calls[10].body, { html_template: "<p>Hi</p>" });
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
