import type { IncomingMessage, ServerResponse } from "node:http";
import { handleMcpRequest } from "../capabilities/mcp-server.js";
import type { ServerContext } from "./context.js";
import { json, readBody } from "./http.js";
import { authorizeMcpRequest } from "./middleware.js";

export async function handleMcpRoute(
  req: IncomingMessage, res: ServerResponse, signal: AbortSignal, ctx: ServerContext,
): Promise<void> {
  authorizeMcpRequest(req, ctx.mcpToken);
  if (req.method === "DELETE") {
    res.writeHead(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST, DELETE, OPTIONS" }).end();
    return;
  }
  const mcpOut = await handleMcpRequest(await readBody(req), {
    dataDir: ctx.store.dataDir,
    config: ctx.sidecars.get(),
    upstreams: ctx.store.getUpstreams().upstreams,
    signal,
  });
  if (mcpOut.status === 202 || !mcpOut.body) {
    res.writeHead(mcpOut.status).end();
    return;
  }
  json(res, mcpOut.status, mcpOut.body);
}
