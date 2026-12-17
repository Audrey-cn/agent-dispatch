import type { Dispatch, SetStateAction } from 'react';
import type { Routes, Takeover } from '../api/client';
import { gatewayHost, gatewayLabel } from '../gateway-state';
import { useI18n } from '../i18n';
import type { BridgeChoice } from '../useBridgeActions';
import { RestoreDirect, RestoreDirectEntry } from './RestoreDirect';
import { Prompt, type Page } from './Workspace';

export function BridgePrompt({
  review,
  decision,
  setDecision,
  takeover,
  drift,
  routes,
  preview,
  prior,
  confirmMode,
  openBackups,
  setPage,
}: {
  review: { choice: BridgeChoice; snapshot: Takeover } | undefined;
  decision: BridgeChoice | undefined;
  setDecision: (choice: BridgeChoice | null) => void;
  takeover: Takeover | null;
  drift: boolean;
  routes: Routes;
  preview: { before: unknown; after: unknown } | null;
  prior: string;
  confirmMode: (source?: string, disableAuto?: boolean) => Promise<void>;
  openBackups: () => void;
  setPage: Dispatch<SetStateAction<Page>>;
}) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
  if (review?.choice === 'official')
    return (
      <RestoreDirect snapshot={review.snapshot} cancel={() => setDecision(null)} backups={openBackups}
        confirm={disable => void confirmMode('official', disable)}/>
    );
  if (!decision || !takeover) return null;
  return (
    <Prompt
      title={
        decision === 'restore'
          ? L('关闭 Antigravity 接管？', 'Turn off the Antigravity bridge?')
          : drift ? L('核对 Antigravity 配置', 'Review Antigravity changes') : L('接管 Antigravity', 'Enable the Antigravity bridge')
      }
      close={() => setDecision(null)}
    >
      {decision === 'restore' ? (
        <>
          <p>{review?.snapshot.preserveOnRestore
            ? L('恢复接管前的连接和模型，保留其他设置。', 'Restore the original connection and models, keeping other changes.')
            : L('先备份当前设置，再恢复接管前的配置。', 'Back up the current settings and restore the original configuration.')}
            {L('关闭后不再自动接管，重启 Antigravity 后生效。', ' Automatic bridging will turn off. Restart Antigravity to apply.')}</p>
          <button
            className="primary-button previous"
            disabled={!prior}
            onClick={() => void confirmMode('previous')}
          >
            {L('关闭并还原', 'Turn off and restore')} · {prior || L('暂不可用', 'Unavailable')}
          </button>
          <RestoreDirectEntry open={() => setDecision('official')}/>
          <button
            className="text-button"
            onClick={openBackups}
          >
            {L('查看设置与历史备份', 'Settings and backups')}
          </button>
        </>
      ) : (
        <>
          {drift ? <div className="bridge-comparison" data-bridge="comparison">
            {takeover.gatewayEnabled && takeover.currentGatewayUrl === takeover.bridgeUrl && takeover.currentWireProtocol === 'genai' ? <>
              <p>{L('当前仍指向 Dispatch，配置与上次接管时不同。','Antigravity still points to Dispatch. Its configuration has changed since setup.')}</p>
              <div><span>{L('当前网关','Current gateway')}</span><code>{gatewayHost(takeover)}</code></div>
            </> : <>
              <p>{L('配置与上次接管时不同，请核对请求去向。','The configuration has changed. Check where requests will go.')}</p>
              <div><span>{L('当前网关','Current gateway')}</span><code>{gatewayHost(takeover) || (takeover.gatewayEnabled ? L('地址未知','Unknown address') : L('官方直连','Direct'))}</code></div>
              <div><span>{L('接管后','After connecting')}</span><code>{takeover.bridgeUrl}</code></div>
            </>}
          </div> : <p>{gatewayLabel(takeover, lang)} {gatewayHost(takeover)} → {takeover?.bridgeUrl}</p>}
          {review?.snapshot.unownedBridge && <p>{L('未找到可靠的接管记录。请从备份恢复或改用官方直连。','No verified restore point. Choose a backup or switch to a direct connection.')}</p>}
          {!review?.snapshot.unownedBridge && routes.slots.length > 0 && <p>
            {L(
              drift ? '重新接管会先备份，再写入 Dispatch 的网关和模型。重启 Antigravity 后生效。' : '先备份当前配置，再写入本机网关和模型列表。重启 Antigravity 后生效。',
              'Back up the current configuration and write the local gateway and model list. Restart Antigravity to apply.',
            )}
          </p>}
          {(drift || takeover?.modelsOutOfSync) && !!routes.slots.length &&
            <details className="bridge-models">
              <summary>{L('核对模型列表','Compare model lists')}</summary>
              <p>{L('当前模型','Current models')} · {((preview?.before as {models?:{modelIds?:string[]}})?.models?.modelIds||[]).join(' · ')||'—'}<br/>{L('将写入','Proposed')} · {routes.slots.map(s=>s.displayName).join(' · ')||'—'}</p>
            </details>}
          {review?.snapshot.canRestorePreservingEdits && <button type="button" className="secondary-button" data-bridge="preserve"
            onClick={() => void confirmMode('preserve')}>{L('还原原连接与模型，保留其他设置','Restore original connection and models, keep other edits')}</button>}
          {drift && !takeover.configInvalid && <RestoreDirectEntry open={() => setDecision('official')}/>}
          <div className="bridge-choices">
          {(drift || takeover?.modelsOutOfSync) && <button className="secondary-button" data-bridge="keep"
            onClick={()=>setDecision(null)}>{L('保留现状','Keep current')}</button>}
          {review?.snapshot.unownedBridge ? (
            <button className="primary-button" onClick={openBackups}>{L('查看备份','View backups')}</button>
          ) : routes.slots.length ? (
            <button className="primary-button apply-bridge" onClick={() => void confirmMode()}>
              {drift ? L('重新接管','Reconnect') : L('备份并写入', 'Back up and apply')}
            </button>
          ) : (
            <button
              className="primary-button"
              onClick={() => {
                setDecision(null);
                setPage('routing');
              }}
            >
              {L('配置槽位', 'Configure slots')}
            </button>
          )}
          </div>
        </>
      )}
    </Prompt>
  );
}
