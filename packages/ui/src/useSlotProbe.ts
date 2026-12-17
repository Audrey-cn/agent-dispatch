import { useLayoutEffect, useRef, useState } from 'react';
import type { ModelCapabilityRecord, Routes, Upstream } from './api/client';
import { rememberProbe, summarizeProbe, type ProbeSummary } from './probe-summary';
import { runSlotProbe, slotVisionSkip, type SlotProbe, type SlotProbeReport } from './slot-probe';

export function useSlotProbe(options: {
  routes: Routes;
  upstreams: Upstream[];
  capabilities: ModelCapabilityRecord[];
  probe?: SlotProbe;
  legacyProbe?: (id: string) => Promise<string>;
}) {
  const latest = useRef<typeof options | null>(null);
  useLayoutEffect(() => {
    latest.current = options;
    return () => { latest.current = null; };
  }, [options]);
  const pending = useRef(false);

  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ slotId: string; key?: string; report?: SlotProbeReport; summary?: ProbeSummary }>();
  const run = async (slotId: string) => {
    const config = latest.current;
    if (pending.current || !config || !slotId || !(config.probe || config.legacyProbe)) return;
    pending.current = true;
    const key = config.routes.probeKeys?.[slotId];
    setTesting(true);
    setTest({ slotId, key });
    try {
      const report = await runSlotProbe(async () => config.probe ? config.probe(slotId, false) : {
        ok: true, totalMs: 0, attempts: [], replyPreview: await config.legacyProbe?.(slotId),
      }, () => {
        const current = latest.current;
        const probe = current?.probe;
        if (!current || !probe || current.routes.probeKeys?.[slotId] !== key) return 'unavailable';
        const skip = slotVisionSkip(current.routes.slots.find(slot => slot.slotId === slotId),
          current.upstreams, current.capabilities, current.routes);
        return skip ?? (() => probe(slotId, true));
      });
      if (latest.current && latest.current.routes.probeKeys?.[slotId] === key) {
        const summary = summarizeProbe(report);
        rememberProbe(key, summary);
        setTest({ slotId, key, report, summary });
      } else if (latest.current) setTest(undefined);
    } finally {
      pending.current = false;
      if (latest.current) setTesting(false);
    }
  };
  return {
    test,
    testing,
    run,
    close: () => setTest(undefined),
  };
}
