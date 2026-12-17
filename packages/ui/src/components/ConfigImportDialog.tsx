import { useState } from 'react';
import type { ImportChanges, ImportPreview } from '../api/client';
import { useI18n } from '../i18n';
import { Prompt } from './Workspace';
import './provider-import.css';

export interface ImportOptions {
  preserveLocal?: boolean;
  expectedRevision?: string;
  onApplied?: () => void;
}

export interface PendingImport {
  preview: ImportPreview;
  bundle: Record<string, unknown>;
  onApplied?: () => void;
}

export function repairLabel(fields: string[], zh: boolean) {
  if (!fields.length) return zh ? '待验证' : 'Awaiting verification';
  return fields.map(field => {
    if (field === 'apiKey') return zh ? 'API 密钥' : 'API key';
    if (field === 'query') return zh ? '地址查询参数' : 'URL query';
    return (zh ? '请求头 ' : 'Header ') + field.slice(7);
  }).join(zh ? '、' : ', ');
}

function Changes({ label, changes }: { label: string; changes: ImportChanges }) {
  const zh = useI18n().lang === 'zh';
  const actions = {
    added: zh ? '新增' : 'Add',
    replaced: zh ? '替换' : 'Replace',
    deleted: zh ? '删除' : 'Delete',
  };
  return (
    <section className="import-changes">
      <h3>{label}</h3>
      {(['added', 'replaced', 'deleted'] as const).map(action => (
        <div key={action} data-action={action}>
          <strong>{actions[action]} {changes[action].length}</strong>
          <span>{changes[action].map(item => item.name === item.id ? item.id : item.name + ' (' + item.id + ')').join(' · ') || '—'}</span>
        </div>
      ))}
    </section>
  );
}

export function ConfigImportDialog({ preview, apply, close }: {
  preview: ImportPreview;
  apply: () => Promise<void>;
  close: () => void;
}) {
  const zh = useI18n().lang === 'zh';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await apply();
    } catch (e) {
      setError(e instanceof Error && e.message === '409'
        ? (zh ? '本机配置已变更，请关闭后重新预览。' : 'Local configuration changed. Close and preview again.')
        : (zh ? '导入失败，请检查文件内容和写入权限。' : 'Import failed. Check the file and write permissions.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Prompt title={zh ? '确认导入配置' : 'Review configuration import'} close={() => { if (!busy) close(); }}>
      <div className="config-import">
        <Changes label={zh ? '供应商' : 'Providers'} changes={preview.upstreams} />
        <Changes label={zh ? '槽位与编排' : 'Slots and groups'} changes={preview.slots} />
        {preview.changedFallbacks && <section className="import-changes">
          <h3>{zh ? '全局兜底将变更' : 'New global defaults'}</h3>
          {(['vision','failure'] as const).map(role=>{
            const next = preview.changedFallbacks?.[role];
            return <div key={role}><strong>{role==='vision' ? (zh?'识图代读':'Image reader') : (zh?'故障备援':'Backup')}</strong>
              <span>{next ? next.upstreamId+' · '+next.model : zh?'关闭':'Off'}</span></div>;
          })}
        </section>}
        {preview.previousDefaultSlotId !== preview.defaultSlotId && (
          <p>{zh ? '默认槽位' : 'Default slot'}　{preview.previousDefaultSlotId || '—'} → {preview.defaultSlotId || '—'}</p>
        )}
        <section className="import-changes">
          <h3>{zh ? '暂停使用' : 'Paused providers'} · {preview.pending.length}</h3>
          {preview.pending.map(item => (
            <div key={item.id}>
              <strong>{item.name}</strong><span>{repairLabel(item.missing, zh)}</span>
            </div>
          ))}
          {!!preview.pending.length && <p>{zh ? '导入后请到「供应商」补齐并验证，再启用。' : 'Complete and verify these entries in Providers to enable them.'}</p>}
        </section>
      </div>
      {error && <span className="error" role="alert">{error}</span>}
      <div className="import-actions">
        <button className="secondary-button" disabled={busy} onClick={close}>{zh ? '取消' : 'Cancel'}</button>
        <button className="primary-button" disabled={busy || !!error} onClick={submit}>
          {busy ? (zh ? '导入中…' : 'Importing…') : (zh ? '确认导入' : 'Import')}
        </button>
      </div>
    </Prompt>
  );
}
