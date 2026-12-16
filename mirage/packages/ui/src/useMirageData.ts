import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CapabilitySidecarsState,
  type Connection,
  type MirageAdminClient,
  type ModelCapabilityRecord,
  type OpenCircuit,
  type RecordEntry,
  type Routes,
  type StickyKeyAlert,
  type Takeover,
  type Upstream,
} from './api/client';
import { nextFailure, requestNotice } from './feedback';

const initialRoutes: Routes = { version: 1, defaultSlotId: '', slots: [] };

export function useMirageData(
  client: MirageAdminClient | null,
  tray: boolean,
  connection: Connection | null,
) {
  const [routes, setRoutes] = useState<Routes>(initialRoutes);
  const [upstreams, setUpstreams] = useState<Upstream[]>([]);
  const [records, setRecords] = useState<RecordEntry[]>([]);
  const [capabilities, setCapabilities] = useState<ModelCapabilityRecord[]>([]);
  const [sidecars, setSidecars] = useState<CapabilitySidecarsState | null>(null);
  const [takeover, setTakeover] = useState<Takeover | null>(null);
  const [preview, setPreview] = useState<{
    before: unknown;
    after: unknown;
  } | null>(null);
  const [status, setStatus] = useState<{
    host: string;
    port: number;
    openCircuits?: OpenCircuit[];
    keyAlerts?: StickyKeyAlert[];
  } | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [offline, setOffline] = useState(false);
  const [requestFailure, setRequestFailure] = useState<RecordEntry | null>(null);
  const [thoughtAlert, setThoughtAlert] = useState<{
    detail: string;
    taskId?: string;
    id: string;
    model: string;
  } | null>(null);
  const [imageAlert, setImageAlert] = useState<string | null>(null);
  const reconnecting = useRef(false);
  const refreshEpoch = useRef(0);
  const refresh = useCallback(async () => {
    const epoch = ++refreshEpoch.current;
    if (!client) return;
    try {
      // A retained tray needs only the gateway and active routing data. Do not
      // let a slower diagnostics request prevent refreshing its controls.
      if (tray) {
        const [status, routes, upstreams, takeover] = await Promise.all([
          client.status(), client.routes(), client.upstreams(), client.takeover(),
        ]);
        if (epoch !== refreshEpoch.current) return;
        setOffline(false);
        setStatus(status);
        setRoutes(routes);
        setUpstreams(upstreams.upstreams);
        setTakeover(takeover);
        return;
      }
      const [s, r, u, h, t, p, c, sc] = await Promise.all([
        client.status(),
        client.routes(),
        client.upstreams(),
        client.inspector(),
        client.takeover(),
        client.preview().catch(() => null),
        client.capabilities().catch(() => ({ records: [] })),
        client.capabilitySidecars().catch(() => null),
      ]);
      if (epoch !== refreshEpoch.current) return;
      setOffline(false);
      setStatus(s);
      setRoutes(r);
      setUpstreams(u.upstreams);
      setRecords([...h].reverse());
      setTakeover(t);
      setPreview(p);
      setCapabilities(c.records);
      setSidecars(sc);
    } catch {
      if (epoch === refreshEpoch.current) setOffline(true);
    }
  }, [client, tray]);
  useEffect(() => {
    void refresh();
    if (!client) return;
    if (!connection || !URL.canParse(connection.baseUrl)) {
      setOffline(true);
      return;
    }
    const stream = client.stream(
      (r) => {
        setStreaming(true);
        setRequestFailure((prev) => nextFailure(prev, r));
        setRecords((old) => [r, ...old.filter((x) => x.id !== r.id)].slice(0, 100));
        const kind = requestNotice(r);
        if (r.continuity) setThoughtAlert((prev) => (prev?.taskId === r.continuity?.id ? null : prev));
        if (kind === 'thought')
          setThoughtAlert({
            taskId: r.continuity?.id,
            id: r.id,
            model: r.targetModel || r.slotId,
            detail:
              r.continuity?.state ??
              r.sanitizations.find(
                (a) => a.rule === 'thinking_runaway_rescued' || a.rule === 'continuation_stopped',
              )?.detail ??
              '',
          });
        if (kind === 'image') setImageAlert(r.targetModel || r.slotId);
      },
      () => {
        reconnecting.current = true;
        setStreaming(false);
        setOffline(true);
      },
    );
    stream.onopen = () => {
      setStreaming(true);
      if (reconnecting.current) {
        reconnecting.current = false;
        void refresh();
      }
    };
    const unsubRefresh = window.mirageDesktop?.onRefreshState?.(() => {
      void refresh();
    });
    return () => {
      ++refreshEpoch.current;
      stream.close();
      unsubRefresh?.();
    };
  }, [client, refresh, connection]);
  return {
    routes, setRoutes,
    upstreams, setUpstreams,
    records, setRecords,
    capabilities, setCapabilities,
    sidecars, setSidecars,
    takeover, setTakeover,
    preview, setPreview,
    status, setStatus,
    streaming,
    offline,
    requestFailure, setRequestFailure,
    thoughtAlert, setThoughtAlert,
    imageAlert, setImageAlert,
    refresh,
  };
}
