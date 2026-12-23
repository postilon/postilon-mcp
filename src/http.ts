// The remote MCP server, https://mcp.postilon.com/mcp: the same tools over Streamable HTTP, for
// apps that connect with OAuth (or an API key as the Bearer token). It keeps no state: each request
// is authenticated by the Postilon API and answered by a server of its own.
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Postilon } from "@postilon/node";
import { createServer } from "./server.js";

const MAX_BODY = 10 * 1024 * 1024;

export interface HttpOptions {
  /** The API, which is also the OAuth authorization server's issuer. */
  apiUrl: string;
  /** This server's public address, which apps' tokens are for. */
  mcpUrl: string;
}

/** What GET /v1/oauth/me says of a token. */
interface Access {
  workspace_name: string;
  scope: string;
  environment: "live" | "test";
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "The request body is larger than 10 MB.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The request body must be JSON.");
  }
}

export function createRemoteServer({ apiUrl, mcpUrl }: HttpOptions) {
  const { origin, pathname } = new URL(mcpUrl);
  const metadataPath = "/.well-known/oauth-protected-resource";
  const challenge = `Bearer resource_metadata="${origin}${metadataPath}${pathname}"`;

  /** Asks the API what the token may do; null when it is not (or no longer) valid. */
  async function authenticate(token: string): Promise<Access | null> {
    const res = await fetch(`${apiUrl}/v1/oauth/me`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) return null;
    if (res.status === 403) {
      const { error } = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      if (error?.code === "two_factor_setup_required") throw new HttpError(403, error.message!);
      // An API key of a workspace with an IP allowlist: requests reach the API from this server.
      throw new HttpError(403, "This workspace has an IP allowlist, so its API keys do not work here. Sign in to Postilon instead, or run @postilon/mcp on an allowed address.");
    }
    if (!res.ok) throw new Error(`the API answered HTTP ${res.status}`);
    return (await res.json()) as Access;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Any site may call: only the Authorization header gives access, never a cookie or the network
    // the request comes from, so there is no Origin to refuse.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version");
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] ?? "Authorization, Content-Type");
      res.writeHead(204).end();
      return;
    }
    if (path === "/health") return send(res, 200, { status: "healthy" });
    if (path === metadataPath || path === metadataPath + pathname) {
      return send(res, 200, {
        resource: mcpUrl,
        resource_name: "Postilon",
        authorization_servers: [apiUrl],
        bearer_methods_supported: ["header"],
        resource_documentation: "https://postilon.com/docs/mcp",
      });
    }
    if (path === "/") {
      res.writeHead(302, { Location: "https://postilon.com/docs/mcp" }).end();
      return;
    }
    if (path !== pathname) throw new HttpError(404, `Not found. The MCP server is at ${mcpUrl}.`);

    const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    let access: Access | null = null;
    if (token) {
      try {
        access = await authenticate(token);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        console.error("postilon-mcp: could not check a token:", err);
        throw new HttpError(503, "Postilon is temporarily unavailable. Try again shortly.");
      }
    }
    if (!token || !access) {
      const error = token ? `${challenge}, error="invalid_token"` : challenge;
      return send(res, 401, rpcError("Sign in to Postilon to use this server."), { "WWW-Authenticate": error });
    }
    // Without sessions there is nothing to stream or to close.
    if (req.method !== "POST") return send(res, 405, rpcError("Use POST."), { Allow: "POST" });

    const body = await readJson(req);
    const readOnly = access.scope === "read_access";
    const server = createServer(new Postilon(token, { baseUrl: apiUrl }), {
      readOnly,
      instructions:
        `Connected to the Postilon workspace ${JSON.stringify(access.workspace_name)}. ` +
        (readOnly
          ? "This connection can only read: to send or change anything, the person must connect Postilon again with another permission."
          : access.environment === "test"
          ? "This is the test environment: emails are accepted and reported, but never delivered."
          : "This is the live environment: emails are really delivered and count toward the workspace's plan."),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return createHttpServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const known = err instanceof HttpError;
      if (!known) console.error("postilon-mcp:", err);
      if (res.headersSent) return void res.end();
      // The rest of a body that is too large is not read.
      send(res, known ? err.status : 500, rpcError(known ? err.message : "Something went wrong."), known && err.status === 413 ? { Connection: "close" } : {});
    });
  });
}

function rpcError(message: string) {
  return { jsonrpc: "2.0", error: { code: -32000, message }, id: null };
}
