# Web search, proxy selection and usage budgets

[English README](../README_EN.md) · [Account and recovery notes (中文)](11-ACCOUNTS-AND-RECOVERY.md)

These examples use fictional values and describe the settings available in Dispatch. You can inspect existing requests without making a new paid call.

## Which service receives a search query?

Open **Capabilities → Web search** and inspect **Search method**.

| Setting | Request destination |
|---|---|
| Follow main model (default) | The current model receives compatible native search tools. Older automatic settings migrate to this behavior. |
| Choose a Gemini search model | A dedicated search can send the conversation to the explicitly selected Gemini provider/model and use its quota. |
| An external service (for example Tavily Search API, SearchApi, SearXNG or Keenable) | The selected service receives the current query for a dedicated search; the main model answers using the result. |
| Off | Gateway search is disabled. Client-run tools remain the client's responsibility. |

Client-side tools such as `search_web` can run outside the gateway. Dispatch will not automatically cascade to another search service on failure. Where conversion cannot preserve search-tool restrictions, an explicit search can fail with a configuration hint.

**Example:** Slot A uses a chat model and you leave **Follow main model (default)** selected. A forwarded native search declaration reaches that model. If it is ignored, forwarding has still succeeded but a web search has not necessarily run. Choosing and saving an external service allows dedicated searches to use that service.

**Check:** Open **Usage & logs**, select the request and inspect its actual provider/model, search events and relevant settings links. Look for evidence of an executed search in the request events. A tool declaration only confirms forwarding. Search providers may charge separately; the **Test search** action may use service quota.

## When does Dispatch change network routes?

Open **Capabilities → Network & proxy**. Each provider has its own outbound network mode. **Benchmark** compares the direct route and the system proxy. You can also inspect or change a provider's mode in **Gateway health check**. Automatic mode can recommend a faster route when two tests agree, the slower route takes at least 1.6 times as long and the difference is at least 200 ms; an unreachable route can also produce a recommendation. A manually chosen route does not receive a speed-based switch suggestion.

**Example:** A provider is set to **Auto**. Two tests measure direct at 120 ms and proxy at 350 ms. Dispatch recommends Direct; the stored mode stays Auto until you select Direct or apply the recommendation. If you manually select the system proxy, fluctuations alone do not override that choice.

**Check:** Confirm the recommendation in **Gateway health check** or use the relevant row in **Network & proxy** (or **Apply All Recommended**). Check the saved provider mode. The next request uses the updated setting; requests already underway retain their existing connection.

## Which calls count toward a daily budget?

Open **Usage & logs → Cost breakdown and budgets → Prices**. Enter the actual provider/model prices in USD per million input, output and cache tokens. In **Slot budgets**, choose a slot, set **Daily budget (USD)** and choose the behavior under **Insufficient budget or unknown cost**.

| Policy | Behavior when the remaining budget is insufficient or cost is unknown |
|---|---|
| Block all calls on this slot | Calls covered by the slot budget are blocked when insufficient or unpriced. |
| Block backups only, allow primary and helpers | Backups are limited; primary and helper calls can still run. |

Use the backup allowlist to restrict which providers may receive fallback requests. An enabled restriction with an empty list disallows backups. The daily estimate covers model inference for configured slots, including applicable auxiliary model calls, retries and backups. Standalone connectivity and inference probes, external search services, independent MCP and stateless forwarding fall outside this budget.

**Example:** A fictional slot has a daily cap of $1.00, $0.92 already estimated and a new request estimated at $0.12. With **Block all calls on this slot**, the request cannot reserve sufficient budget. With **Block backups only, allow primary and helpers**, the primary remains usable, but a backup subject to that cap cannot proceed. A missing price or missing usage may leave cost unknown; treating it as $0 would hide a possible charge.

**Check:** Review **Today’s estimate**, **Reserved** and the **Usage** breakdown for the relevant slot, provider and model. Reservations use estimated input and the output limit. The final estimate uses reported usage and can exceed the reservation. Daily limits reset at local midnight. Confirm actual charges with the provider's billing records; missing usage and prices remain incomplete, and new prices do not retroactively calculate historical charges. Resetting cumulative usage also resets today's accounted amount.

For recovery after uncertain failures, see [Recovery and backups](../README_EN.md#recovery-and-backups).
