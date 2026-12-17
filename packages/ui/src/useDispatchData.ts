import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CapabilitySidecarsState,
  type Connection,
  type DispatchAdminClient,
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

export function useDispatchData(
  client: DispatchAdminClient | null,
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
  const revisions = useRef({ all: 0, capabilities: 0, sidecars: 0 });
  const acceptSidecars = useCallback((saved: CapabilitySidecarsState) => {
    ++revisions.current.sidecars;
    setSidecars(saved);
  }, []);
  const refreshCapabilities = useCallback(async (invalidate = false) => {
    if (!client || tray) return;
    const epoch = ++revisions.current.capabilities;
    // Provider changes can invalidate the effective search, image and helper targets.
    // A response started before an extension save must not overwrite that save.
    const sidecarEpoch = invalidate ? ++revisions.current.sidecars : undefined;
    if (invalidate) setCapabilities([]);
    const [result, extensions] = await Promise.all([
      client.capabilities().catch(() => null),
      invalidate ? client.capabilitySidecars().catch(() => null) : null,
    ]);
    if (sidecarEpoch === revisions.current.sidecars) setSidecars(extensions);
    if (result && epoch === revisions.current.capabilities) setCapabilities(result.records);
  }, [client, tray]);
  const refresh = useCallback(async () => {
    const epoch = ++revisions.current.all;
    if (!client) return;
    try {
      // A retained tray needs only the gateway and active routing data. Do not
      // let a slower diagnostics request prevent refreshing its controls.
      if (tray) {
        const [status, routes, upstreams, takeover] = await Promise.all([
          client.status(), client.routes(), client.upstreams(), client.takeover(),
        ]);
        if (epoch !== revisions.current.all) return;
        setOffline(false);
        setStatus(status);
        setRoutes(routes);
        setUpstreams(upstreams.upstreams);
        setTakeover(takeover);
        return;
      }
      const capsEpoch = ++revisions.current.capabilities;
      const sidecarEpoch = ++revisions.current.sidecars;
      const [s, r, u, h, t, p, c, sc] = await Promise.all([
        client.status(),
        client.routes(),
        client.upstreams(),
        client.inspector(),
        client.takeover(),
        client.preview().catch(() => null),
        client.capabilities().catch(() => null),
        client.capabilitySidecars().catch(() => null),
      ]);
      if (epoch !== revisions.current.all) return;
      setOffline(false);
      setStatus(s);
      setRoutes(r);
      setUpstreams(u.upstreams);
      setRecords([...h].reverse());
      setTakeover(t);
      setPreview(p);
      if (c && capsEpoch === revisions.current.capabilities) setCapabilities(c.records);
      if (sidecarEpoch === revisions.current.sidecars) setSidecars(sc);
    } catch {
      if (epoch === revisions.current.all) setOffline(true);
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
        if (r.sanitizations.some(a => a.rule === 'image_rejected')) {
          void refreshCapabilities(true);
          void window.dispatchDesktop?.routesChanged?.();
        }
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
    const activeRevisions = revisions.current;
    const unsubRefresh = window.dispatchDesktop?.onRefreshState?.(() => {
      void refresh();
    });
    return () => {
      ++activeRevisions.all;
      ++activeRevisions.capabilities;
      ++activeRevisions.sidecars;
      stream.close();
      unsubRefresh?.();
    };
  }, [client, refresh, refreshCapabilities, connection]);
  return {
    routes, setRoutes,
    upstreams, setUpstreams,
    records, setRecords,
    capabilities,
    refreshCapabilities,
    sidecars, setSidecars: acceptSidecars,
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
