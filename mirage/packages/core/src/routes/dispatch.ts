import type { IncomingMessage, ServerResponse } from "node:http";
import { isDispatchSseResult } from "../router/dispatch-gateway.js";
import type { ServerContext } from "./context.js";
import { json, readBody } from "./http.js";
import { taskBodyLimit } from "./middleware.js";

export async function handleDispatchTask(
  req: IncomingMessage, res: ServerResponse, taskKey: string, signal: AbortSignal, ctx: ServerContext,
): Promise<void> {
  const bodyLimit = taskBodyLimit(taskKey);
  const result = await ctx.dispatchGateway.handle(req, taskKey, signal, () => readBody(req, bodyLimit), ctx.listeningPort());
  if (isDispatchSseResult(result)) {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(result.__dispatchSse);
    return;
  }
  json(res, 200, result);
}
