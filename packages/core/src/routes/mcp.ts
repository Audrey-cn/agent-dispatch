import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { UpstreamError } from "../adapters/shared.js";
import { executeImageSidecar, resolveImageSidecarTarget } from "../capabilities/image-sidecar.js";
import { handleMcpRequest } from "../capabilities/mcp-server.js";
import type { SettleUsage, UsageCall } from "../inspector/usage-budget-types.js";
import type { InspectorRecord } from "../types.js";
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
  // MCP uses a dedicated token and has no originating user slot. Attribute
  // actual image generation to the tool itself, never to the default route.
  const start = performance.now();
  let record: InspectorRecord | undefined;
  const mcpOut = await handleMcpRequest(await readBody(req), {
    dataDir: ctx.store.dataDir,
    config: ctx.sidecars.get(),
    upstreams: ctx.store.getUpstreams().upstreams,
    signal,
    async generateImage(input) {
      const target = resolveImageSidecarTarget(input.config, input.upstreams, input.requestedModel);
      if (!target) return executeImageSidecar(input);
      const billing: UsageCall[] = [];
      const clientName = "MCP";
      const slotId = "MCP · dispatch_generate_image";
      record = {
        id: randomUUID(), timestamp: new Date().toISOString(), slotId, clientName, billing,
        upstreamId: target.upstream.id, upstreamName: target.upstream.name, targetModel: target.model,
        protocol: target.upstream.protocol === "google-native" ? "google-native" : "openai",
        statusCode: 200, totalMs: 0, isStream: false, hasImages: false, imageCount: 0, toolCount: 1,
        sanitizations: input.audits, failoverAttempts: [],
      };
      let settle: SettleUsage | undefined;
      try {
        settle = ctx.usageBudget.meter(slotId, 1024, billing, { clientName })({ ...target, billingRole: "image" }, input.body);
        const generated = await executeImageSidecar(input);
        record.usage = generated.frame.usageMetadata;
        settle(200, record.usage);
        return generated;
      } catch (error) {
        record.statusCode = signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 502;
        settle?.(record.statusCode);
        record.errorMessage = signal.aborted ? "Client disconnected" : "MCP image generation failed (HTTP " + record.statusCode + ")";
        throw error;
      }
    },
  });
  if (record) {
    // JSON-RPC tool failures still use HTTP 200. Separate an upstream success
    // from a missing image or a local save failure without logging output paths.
    const result = mcpOut.body?.result as { isError?: boolean } | undefined;
    if (result?.isError && record.statusCode === 200) {
      record.statusCode = 500;
      record.errorMessage = "MCP could not deliver the generated image";
    }
    record.responseState = result?.isError ? "incomplete" : "answer";
    record.totalMs = performance.now() - start;
    ctx.recordInference(record);
  }
  if (mcpOut.status === 202 || !mcpOut.body) {
    res.writeHead(mcpOut.status).end();
    return;
  }
  json(res, mcpOut.status, mcpOut.body);
}
