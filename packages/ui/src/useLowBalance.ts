import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { Page } from './components/Workspace';
import type { DispatchAdminClient, Routes, Takeover } from './api/client';

export function useLowBalance({
  client,
  tray,
  setPage,
  setRoutes,
  setTakeover,
  setPreview,
}: {
  client: DispatchAdminClient | null;
  tray: boolean;
  setPage: Dispatch<SetStateAction<Page>>;
  setRoutes: Dispatch<SetStateAction<Routes>>;
  setTakeover: Dispatch<SetStateAction<Takeover | null>>;
  setPreview: Dispatch<SetStateAction<{ before: unknown; after: unknown } | null>>;
}) {
  const [lowBalance,setLowBalance]=useState('');
  const mutedBalance=useRef('');
  const showBalances=()=>{
    setPage('inspector');
    requestAnimationFrame(()=>{
      const usage=document.querySelector<HTMLDetailsElement>('.usage-budget');
      if(!usage)return;
      usage.open=true;
      window.dispatchEvent(new Event('dispatch-open-balances'));
    });
  };
  useEffect(() => {
    if (!client||tray)return;
    let active=true;
    const low=()=>void client.balances().then(rows=>{
      if(!active)return;
      const low=rows.filter(r=>r.low);
      const info=low.slice(0,2).map(r=>r.name+' K'+(r.keyIndex+1)+' · '+r.remaining+' '+(r.unit??'')).join(' / ')+(low.length>2?' +'+(low.length-2):'');
      if(!info)mutedBalance.current='';
      setLowBalance(info!==mutedBalance.current?info:'');
    }).catch(()=>{});
    low();
    const timer=window.setInterval(low,60000);
    const onFocus = () => {
      low();
      void Promise.all([client.routes(),client.takeover(),client.preview().catch(()=>null)]).then(([routes,state,preview])=>{
        if(!active)return;
        setRoutes(routes);
        setTakeover(state);
        setPreview(preview);
      }).catch(()=>{});
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('dispatch-balances',low);
    return () => {active=false;window.clearInterval(timer);window.removeEventListener('focus',onFocus);window.removeEventListener('dispatch-balances',low)};
  }, [client, tray, setPreview, setRoutes, setTakeover]);
  return { lowBalance, setLowBalance, mutedBalance, showBalances,
    muteBalance: (value: string) => { mutedBalance.current = value; setLowBalance(''); } };
}
