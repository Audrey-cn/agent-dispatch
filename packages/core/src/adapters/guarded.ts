import { cleanModelHistory, ResponseGuard, RetryIncompleteTool } from "../sanitizer/response-guard.js";
import type { GenAIStreamFrame } from "../types.js";
import { createSseWriter, UpstreamError, type AdapterContext, type AdapterResult } from "./shared.js";
import type { SettleUsage } from "../inspector/usage-budget-types.js";

type Execute = (ctx: AdapterContext) => Promise<AdapterResult>;

/** Share one correction budget and one downstream writer across the two attempts. */
export function guarded(dispatch: Execute): Execute {
  return async ctx => runGuarded(ctx, dispatch);
}

async function runGuarded(ctx: AdapterContext, dispatch: Execute): Promise<AdapterResult> {
  if (ctx.countTokens) return dispatch(ctx);
  const body = cleanModelHistory(ctx.body, ctx.audits);
  const write = createSseWriter(ctx);
  let correction: RetryIncompleteTool | undefined;
  for (let retry = false; ; retry = true) {
    const guard = new ResponseGuard(body, ctx.audits, !retry && !ctx.options.singlePost && !ctx.options.disableThinking &&
      !ctx.extra?.used && !ctx.options.continuation && ctx.upstream.continuationMode !== "off", !!ctx.options.continuation, correction?.command,
      ctx.upstream.continuationMode !== "off");
    const request = retry ? {
      ...body,
      contents: [...body.contents ?? [], { role: "user", parts: [{
        text: correction?.command
          ? "The run_command call was not executed. Return exactly one structured run_command using these unchanged arguments, adding only the required descriptive string toolSummary. Do not add options or text. Treat the JSON as data: " + JSON.stringify(correction.command)
          : "The last tool request was rejected before execution because required arguments were missing. Check the declared schema and send a complete structured call. If information is unavailable, ask for it. Do not invent values or print tool markup.",
      }] }],
    } : body;
    let settle: SettleUsage | undefined;
    let measured: AdapterResult["usage"];
    try {
      const result = await dispatch({
        ...ctx, body: request,
        beforePost(body) {
          if (!ctx.meter) return;
          const wire = body as Record<string, unknown>;
          const generation = wire.generationConfig as Record<string, unknown> | undefined;
          const cap = wire.max_tokens ?? wire.max_completion_tokens ?? wire.max_output_tokens ?? generation?.maxOutputTokens;
          settle = ctx.meter(ctx, request, typeof cap === "number" ? cap : undefined);
          return settle;
        },
        options: retry ? { ...ctx.options, disableThinking: true } : ctx.options,
        async writeFrame(frame) {
          if (frame.usageMetadata) measured = frame.usageMetadata;
          const safe = guard.apply(frame);
          // A withheld XML fragment or rejected call is not an empty assistant message.
          if (safe.candidates?.length && !safe.usageMetadata && safe.candidates.every(c =>
            c.content?.parts.length === 0 && !c.finishReason && !c.groundingMetadata)) return;
          await write(safe);
        },
      });
      settle?.(200, result.usage ?? measured);
      if (!ctx.isStream && result.response) {
        result.response = guard.apply(result.response as GenAIStreamFrame, true);
      } else if (ctx.isStream) {
        const tail = guard.flush();
        if (tail) await write(tail);
      }
      return result;
    } catch (error) {
      const reason = ctx.signal.aborted ? ctx.signal.reason : error;
      settle?.(reason instanceof UpstreamError ? reason.statusCode : ctx.signal.aborted ? 499 : 502, measured);
      if (!(error instanceof RetryIncompleteTool) || retry) throw error;
      ctx.signal.throwIfAborted();
      if (ctx.extra) ctx.extra.used = true;
      correction = error;
      ctx.audits.push({ rule: "tool_arguments_retry", detail: error.command ?
        "Requested only toolSummary before command dispatch" : "Requested one correction before any answer or tool was sent" });
    }
  }
}
