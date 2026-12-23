// The remote server (dist/http.js) between a real MCP client and a stand-in for the Postilon API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRemoteServer } from "../dist/http.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));

const seen = [];
const api = createServer((req, res) => {
  const token = req.headers.authorization?.slice(7);
  seen.push(`${req.method} ${req.url} ${token}`);
  const json = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  if (token === "down") return json(500, {});
  if (token === "elsewhere") return json(403, { error: { code: "ip_not_allowed", message: "Not from here" } });
  if (token === "no-2fa") return json(403, { error: { code: "two_factor_setup_required", message: "Turn on two-factor" } });
  if (!["ann", "bob", "reader"].includes(token)) return json(401, { error: { code: "unauthorized", message: "Expired" } });
  if (req.url === "/v1/oauth/me") return json(200, { workspace_name: `${token}'s "team"`, environment: token === "bob" ? "test" : "live", scope: token === "reader" ? "read_access" : "full_access" });
  if (req.url.startsWith("/v1/domains")) return json(200, { object: "list", data: [{ id: `dom_${token}` }], count: 1, total: 1, has_more: false });
  return json(404, { error: { code: "not_found", message: "No" } });
});
let base, remote;

before(async () => {
  const apiUrl = await listen(api);
  // The public address differs from the one it listens on, as behind the load balancer.
  remote = createRemoteServer({ apiUrl, mcpUrl: "https://mcp.example.test/mcp" });
  base = await listen(remote);
  base = { url: `${base}/mcp`, root: base, apiUrl };
});
after(() => {
  for (const s of [api, remote]) {
    s.closeAllConnections();
    s.close();
  }
});

async function connect(token) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

const post = (headers = {}, body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })) =>
  fetch(base.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body });

describe("remote server", () => {
  it("says where to sign in", async () => {
    const res = await post();
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), 'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"');
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const meta = await (await fetch(base.root + path)).json();
      assert.equal(meta.resource, "https://mcp.example.test/mcp");
      assert.deepEqual(meta.authorization_servers, [base.apiUrl]);
    }
  });

  it("answers 401 for an expired token, so that the app refreshes it", async () => {
    const res = await post({ Authorization: "Bearer old" });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /error="invalid_token"/);
  });

  it("offers a read-only app only the tools that read", async () => {
    const [reader, ann] = [await connect("reader"), await connect("ann")];
    const all = (await ann.listTools()).tools;
    const { tools } = await reader.listTools();
    assert.deepEqual(tools.map((t) => t.name), all.filter((t) => t.annotations.readOnlyHint).map((t) => t.name));
    assert.ok(tools.length > 10 && tools.length < all.length && !tools.some((t) => t.name === "send_email"));
    assert.match(reader.getInstructions(), /can only read/);
    assert.doesNotMatch(ann.getInstructions(), /can only read/);
    await Promise.all([reader.close(), ann.close()]);
  });

  it("does not ask to sign in again while the API is down", async () => {
    assert.equal((await post({ Authorization: "Bearer down" })).status, 503);
  });

  it("tells an API key of a workspace with an IP allowlist to sign in instead", async () => {
    const res = await post({ Authorization: "Bearer elsewhere" });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /IP allowlist.*Sign in/);
  });

  it("passes on that the workspace requires two-factor authentication", async () => {
    const res = await post({ Authorization: "Bearer no-2fa" });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /Turn on two-factor/);
  });

  it("offers the tools and calls the API with each caller's own token", async () => {
    const [ann, bob] = await Promise.all([connect("ann"), connect("bob")]);
    assert.ok((await ann.listTools()).tools.length > 50);
    const results = await Promise.all([ann, bob, ann, bob].map((c) => c.callTool({ name: "list_domains", arguments: {} })));
    assert.deepEqual(results.map((r) => JSON.parse(r.content[0].text).data[0].id), ["dom_ann", "dom_bob", "dom_ann", "dom_bob"]);
    assert.match(ann.getInstructions(), /workspace "ann's \\"team\\""\. This is the live environment/);
    assert.match(bob.getInstructions(), /never delivered/);
    assert.ok(seen.some((s) => s.startsWith("GET /v1/domains") && s.endsWith("bob")));
    await Promise.all([ann.close(), bob.close()]);
  });

  it("refuses what it does not serve", async () => {
    const auth = { Authorization: "Bearer ann" };
    assert.equal((await fetch(base.url, { headers: auth })).status, 405);
    assert.equal((await post(auth, "{")).status, 400);
    assert.equal((await fetch(`${base.root}/other`)).status, 404);
    const big = await post(auth, `"${"x".repeat(11 * 1024 * 1024)}"`).catch(() => ({ status: 413 })); // the connection may close mid-body
    assert.equal(big.status, 413);
    assert.equal((await fetch(`${base.root}/health`)).status, 200);
  });
});
