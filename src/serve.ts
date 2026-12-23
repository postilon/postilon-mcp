// Runs the remote MCP server (http.ts); see Dockerfile.
import { createRemoteServer } from "./http.js";

const server = createRemoteServer({
  apiUrl: (process.env.API_URL || "http://localhost:8080").replace(/\/+$/, ""),
  mcpUrl: process.env.MCP_URL || "http://localhost:3003/mcp",
});
const port = Number(process.env.PORT) || 3003;
server.listen(port, () => console.error(`postilon-mcp: listening on port ${port}`));
process.on("SIGTERM", () => server.close());
