import type { DispatchQuality, DispatchRoute } from './api/client';

export type Strategy = 'quality' | 'cost';
export type Outcomes = Pick<DispatchQuality, 'accepted'|'failed'|'rejected'|'uncertain'|'review'>;

export function combine(rows: Outcomes[]): Outcomes {
  const counts = {accepted:0, failed:0, rejected:0, uncertain:0, review:0};
  for (const row of rows) {
    for (const key of Object.keys(counts) as (keyof Outcomes)[]) counts[key] += row[key];
  }
  return counts;
}

// An ungrouped route remains its own scope. Display names never identify an account.
export const poolOf = (route: DispatchRoute) => route.poolId ? 'pool-' + route.poolId : 'route-' + route.id;

// A comparable scenario, not a provider quote or a reservation. Ignore cache discounts.
export function referenceCost(route: DispatchRoute, bytes: number) {
  const {inputPrice, outputPrice} = route;
  if (inputPrice == null || outputPrice == null || !Number.isSafeInteger(bytes) || bytes < 0 ||
      ![inputPrice, outputPrice].every(n => Number.isFinite(n) && n >= 0)) return;
  const amount = (Math.ceil(bytes / 4) * inputPrice + 1024 * outputPrice) / 1e6;
  return Number.isFinite(amount) ? amount : undefined;
}

export const minimumOutcomes = 5;
export function advise(
  routes: DispatchRoute[], history: DispatchQuality[], allowed: readonly string[],
  kind: DispatchQuality['kind'], executor: DispatchQuality['executor'], strategy: Strategy, bytes: number,
) {
  const scoped = routes.filter(r => !r.blocked && allowed.includes(poolOf(r)));
  const candidates = scoped.map(route => {
    const counts = combine(history.filter(row => row.routeId && row.routeId === route.id &&
      row.kind === kind && row.executor === executor));
    const settled = counts.accepted + counts.rejected + counts.failed;
    // Rank only resolved deliveries. Do not turn reviews in progress into failures.
    const score = settled >= minimumOutcomes && counts.accepted > 0 ? counts.accepted / settled : undefined;
    return {route, counts, settled, score, cost:referenceCost(route, bytes)};
  });
  const eligible = candidates.filter(c => strategy === 'cost' ? c.cost !== undefined : c.score !== undefined);
  // Stable sort leaves equal candidates in the user's slot order.
  eligible.sort((a,b) => {
    const byEvidence = (b.score ?? -1) - (a.score ?? -1) || b.settled - a.settled;
    const byCost = (a.cost ?? Infinity) - (b.cost ?? Infinity);
    return strategy === 'cost' ? byCost || byEvidence : byEvidence || byCost;
  });
  return {available: scoped.length, best: eligible[0]};
}
