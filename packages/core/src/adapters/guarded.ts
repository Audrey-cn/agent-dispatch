import { cleanModelHistory, ResponseGuard } from "../sanitizer/response-guard.js";
import type { GenAIStreamFrame } from "../types.js";
import { createSseWriter, UpstreamError, type AdapterContext, type AdapterResult } from "./shared.js";
import type { SettleUsage } from "../inspector/usage-budget-types.js";

type Execute = (ctx: AdapterContext) => Promise<AdapterResult>;

/** A returned tool request may already be billed. Only repair the received response locally. */
export function guarded(dispatch: Execute): Execute {
  return async ctx => runGuarded(ctx, dispatch);
}

async function runGuarded(ctx: AdapterContext, dispatch: Execute): Promise<AdapterResult> {
  if (ctx.countTokens) return dispatch(ctx);
  const body = cleanModelHistory(ctx.body, ctx.audits);
  const write = createSseWriter(ctx);
  const guard = new ResponseGuard(body, ctx.audits, {
    continuation: ctx.options.continuation,
    repair: ctx.upstream.continuationMode !== "off",
    onUnsafeTool: () => ctx.onUnsafeTool?.(),
  });
  let settle: SettleUsage | undefined;
  let measured: AdapterResult["usage"];
  try {
    const result = await dispatch({
      ...ctx, body,
      onUsage(usage) {
        measured = usage;
        ctx.onUsage?.(usage);
      },
      beforePost(wireBody) {
        if (!ctx.meter) return;
        const wire = wireBody as Record<string, unknown>;
        const generation = wire.generationConfig as Record<string, unknown> | undefined;
        const cap = wire.max_tokens ?? wire.max_completion_tokens ?? wire.max_output_tokens ?? generation?.maxOutputTokens;
        const ticket = ctx.meter(ctx, body, typeof cap === "number" ? cap : undefined);
        settle = ticket;
        // post() settles HTTP rejections itself, including any protocol compatibility attempts.
        return (status, usage) => {
          if (settle === ticket) settle = undefined;
          ticket(status, usage);
        };
      },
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
    settle = undefined;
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
    throw error;
  }
}
