import type { ProviderReference } from '../../../core/src/router/provider-references';
import type { Upstream } from '../api/client';
import { useI18n } from '../i18n';
import { Prompt } from './Workspace';
import './provider-removal.css';

const usageLabels: Record<ProviderReference['kind'], [string, string]> = {
  primary: ['主模型', 'Primary model'],
  backup: ['备援模型', 'Backup model'],
  relay: ['图片代读', 'Image relay'],
  executor: ['执行', 'Execution'],
  vision: ['识图', 'Vision'],
  frontend: ['前端', 'Frontend'],
  custom: ['自定义任务', 'Custom task'],
  globalVision: ['模型兜底 · 全局图片代读', 'Model defaults · Global image relay'],
  globalFailure: ['模型兜底 · 全局故障备援', 'Model defaults · Global failure fallback'],
  search: ['联网搜索 · Gemini 搜索供应商', 'Web search · Gemini provider'],
  image: ['图片生成', 'Image generation'],
  fast: ['子代理与后台任务 · 轻量任务', 'Subagents & background tasks · Utility tasks'],
  browser: ['子代理与后台任务 · 浏览器', 'Subagents & background tasks · Browser'],
  research: ['子代理与后台任务 · 代码调研', 'Subagents & background tasks · Code research'],
};

export function ProviderRemoval({ provider, uses, busy, failed, stale, close, confirm }: {
  provider: Upstream; uses: ProviderReference[]; busy: boolean; failed: boolean; stale: boolean;
  close: () => void; confirm: () => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const blocked = stale || !!uses.length;
  return <Prompt title={t.upstreams.deleteUpstream} close={close} dismissible={!busy}>
    <div className="provider-removal" aria-busy={busy}>
      <strong>{provider.name}</strong>
      {!!uses.length && <>
        <p>{zh ? '此供应商仍在使用。请先更换或移除以下引用。' : 'Change or remove these references before deleting this provider.'}</p>
        <ul aria-label={zh ? '引用位置' : 'References'}>
          {uses.map(({ kind, slot, role, model }, index) => <li key={index}>
            {[slot ? (zh ? '模型编排' : 'Models') : (zh ? '扩展能力' : 'Capabilities'), slot,
              usageLabels[kind][zh ? 0 : 1], role, model].filter(Boolean).join(' · ')}
          </li>)}
        </ul>
        {uses.some(u => u.kind === 'search') && <p>{zh
          ? '在联网搜索中改用其他供应商，或切换到「跟随主模型」并解除关联，再保存。'
          : 'Select a different provider, or follow the main model and unlink this provider, then save.'}</p>}
        {uses.some(u => ['image', 'fast', 'browser', 'research'].includes(u.kind)) && <p>{zh
          ? '更换供应商或关闭对应功能后，请在该分区保存设置。'
          : 'Change the provider or turn the feature off, then save that section.'}</p>}
      </>}
      {stale && <p role="alert">{zh ? '无法核对当前配置，请刷新后重试。' : 'Refresh and review the current settings before deleting.'}</p>}
      {!blocked && <p>{zh
        ? '确认删除此供应商及其保存在当前配置中的密钥和模型列表？历史用量和配置备份会保留。'
        : 'Delete this provider, its keys and model list from the current configuration? Usage history and backups will remain.'}</p>}
      {failed && !blocked && <p role="alert">{zh
        ? '删除未完成，请刷新并检查引用。' : 'Could not complete deletion. Refresh and check the references.'}</p>}
      <footer className="vl-actions">
        <button type="button" className="secondary-button" autoFocus disabled={busy} onClick={close}>
          {blocked ? t.modal.close : t.modal.cancel}
        </button>
        <button type="button" className="primary-button" data-danger="true" data-provider-confirm={provider.id}
          disabled={busy || blocked} onClick={confirm}>{busy ? (zh ? '删除中…' : 'Deleting…') : t.modal.delete}</button>
      </footer>
    </div>
  </Prompt>;
}
