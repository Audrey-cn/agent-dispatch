import { useCallback, useState, useEffect, useRef } from 'react';
import { History, LockKeyhole, RotateCcw, ArrowDownToLine, ArrowUpFromLine } from 'lucide-react';
import type { DispatchAdminClient, Versions, RestorePlan } from '../api/client';
import type { ImportOptions } from './ConfigImportDialog';
import { Prompt } from './Workspace';
import { useI18n } from '../i18n';
import './config-library.css';

type Props = {
  client: DispatchAdminClient;
  refresh: () => Promise<void>;
  preview: (value: unknown, options?: ImportOptions) => Promise<void>;
};
type Check = { title: string; message: string; action: () => Promise<void>; diff?: RestorePlan };
export function ConfigLibrary({ client, refresh, preview }: Props) {
  const zh = useI18n().lang === 'zh';
  const l = (a: string, b: string) => (zh ? a : b);
  const [versions, setVersions] = useState<Versions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preferencesRestored, setPreferencesRestored] = useState(false);
  const [confirm, setConfirm] = useState<Check>();
  const [passphrase, setPassphrase] = useState('');
  const [remote, setRemote] = useState(false);
  const [target, setTarget] = useState({ url: '', user: '', password: '' });
  const [etag, setTag] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const load = useCallback(() => client.versions().then(setVersions), [client]);
  const loadFailure = l('无法读取本机版本', 'Unable to read versions');
  useEffect(() => {
    void load().catch(() => setError(loadFailure));
  }, [load, loadFailure]);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (e) {
      if (e instanceof Error && e.message === '502') {
        setTag('');
        setError(l(
          '远端可能已写入，但无法验证版本。请先拉取核对，再决定是否推送。服务需支持条件写入和强 ETag。',
          'The upload may have succeeded. Pull to verify before retrying. The server must support conditional writes and strong ETags.',
        ));
        return;
      }
      setError(
        e instanceof Error && e.message === '409'
          ? l(
              '本机或远端已有新修改。请重新预览，当前操作已停止。',
              'Configuration changed. Review again before proceeding.',
            )
          : l(
              '操作失败。请检查版本文件、口令或 WebDAV 地址与权限。',
              'Check the version, passphrase, or WebDAV URL and permissions.',
            ),
      );
    } finally {
      setBusy(false);
    }
  };
  const retention = (keep: number, interval: number) => {
    const action = async () => setVersions(await client.retention(keep, interval));
    if (keep < (versions?.items.length ?? 0)) {
      setConfirm({
        title: l('删除超出上限的版本？', 'Remove older versions?'),
        message: l('旧版本会立即从本机删除，此操作无法撤销。', 'Older versions will be removed permanently.'),
        action,
      });
    } else void run(action);
  };
  const restore = async (id: string) => {
    const diff = await client.undoPlan(id);
    setConfirm({
      title: l('恢复 Dispatch 本机版本？', 'Restore this local version?'),
      diff,
      message: l(
        '恢复供应商及其密钥、槽位、编排、扩展和桌面偏好。保留当前预算策略、接入密钥、用量和系统登录项。Antigravity 文件不会改动。',
        'Restore providers and their keys, slots, roles, extensions and desktop preferences. Budgets, client keys, usage, login items and Antigravity files stay unchanged.',
      ),
      action: async () => {
        setVersions(await client.undo(id, diff.revision));
        await refresh();
        void window.dispatchDesktop?.routesChanged?.();
        if (diff.preferences.length) setPreferencesRestored(true);
        else setNotice(l('已恢复本机版本。Antigravity 配置保持不变。','Restored locally. Antigravity settings are unchanged.'));
      },
    });
  };
  const kinds: Record<string, string> = zh
    ? {
        routes: '槽位',
        upstreams: '供应商',
        extensions: '扩展',
        preferences: '偏好',
        daily: '定时',
        manual: '手动',
        import: '批量变更',
        restore: '恢复前',
      }
    : {
        routes: 'Routes',
        upstreams: 'Providers',
        extensions: 'Extensions',
        preferences: 'Preferences',
        daily: 'Scheduled',
        manual: 'Manual',
        import: 'Bulk edit',
        restore: 'Before restore',
      };
  const sync = async (action: 'export' | 'push' | 'import' | 'pull', file?: File) => {
    if (file && file.size > 8 * 1024 * 1024) throw Error('size');
    const result = await client.sync({
      action,
      passphrase,
      target: remote ? target : undefined,
      etag,
      envelope: file ? await file.text() : undefined,
    });
    if (action === 'push') {
      setTag(result.etag || '');
      setNotice(
        result.changed
          ? l('已上传，另有本机修改待同步。', 'Uploaded. Newer changes are still local.')
          : l('已上传加密版本。', 'Encrypted version uploaded.'),
      );
    } else if (result.content) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([result.content], { type: 'application/octet-stream' }));
      a.download = 'Dispatch-' + new Date().toISOString().replaceAll(':', '-') + '.dispatch';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } else {
      await preview(result.bundle, {
        preserveLocal: true,
        expectedRevision: result.revision,
        onApplied: () => {
          void load().catch(() => {});
          setNotice(l('已导入配置。', 'Configuration imported.'));
        },
      });
      if (result.etag) setTag(result.etag);
    }
  };
  const ready = passphrase.trim().length >= 12 && (!remote || target.url.trim());
  const push = () => {
    if (!etag) void run(() => sync('push'));
    else
      setConfirm({
        title: l('用本机版本更新远端？', 'Update the remote version?'),
        message: l(
          '会替换上次读取的远端文件。若其他设备已修改此文件，上传将停止。',
          'Replaces the version last read. If another device has changed it, the upload stops.',
        ),
        action: () => sync('push'),
      });
  };
  return (
    <>
      <section className="panel version-library">
        <header>
          <History size={16} />
          <strong>{l('Dispatch 本机版本', 'Local Dispatch versions')}</strong>
          <button
            className="secondary-button"
            disabled={busy || !versions?.keep}
            onClick={() => void run(async () => setVersions(await client.snapshot()))}
          >
            {l('立即备份', 'Back up now')}
          </button>
        </header>
        {versions && (
          <>
            <div className="vl-two">
              <label>
                {l('保留数量', 'Keep')}
                <select
                  value={versions.keep}
                  disabled={busy}
                  onChange={(e) => retention(Number(e.target.value), versions.interval)}
                >
                  {[0, 5, 10, 20, 50].map((n) => (
                    <option value={n} key={n}>
                      {n || l('关闭', 'Off')}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {l('定时备份', 'Scheduled')}
                <select
                  value={versions.interval}
                  disabled={busy || !versions.keep}
                  onChange={(e) => retention(versions.keep, Number(e.target.value))}
                >
                  {[0, 6, 24, 168].map((n) => (
                    <option value={n} key={n}>
                      {n ? n + l(' 小时', ' h') : l('关闭', 'Off')}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <small>
              {versions.keep
                ? l(
                    '更改前自动保存。版本含密钥，仅限本机恢复。',
                    'Saved before changes. Includes credentials for local recovery only.',
                  )
                : l('本机备份已关闭。', 'Local backups are off.')}
            </small>
            {!!versions.items.length && (
              <div className="vl-list">
                {versions.items.map((item) => (
                  <div key={item.id}>
                    <time>{new Date(item.createdAt).toLocaleString()}</time>
                    <small>{kinds[item.kind]}</small>
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void run(() => restore(item.id))}
                    >
                      <RotateCcw size={13} />
                      {l('比较与恢复…', 'Review…')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>
      <section className="panel version-library">
        <header>
          <LockKeyhole size={16} />
          <strong>{l('加密跨机同步', 'Encrypted sync')}</strong>
          <select
            aria-label={l('同步方式', 'Transfer method')}
            value={remote ? 'dav' : 'file'}
            disabled={busy}
            onChange={(e) => setRemote(e.target.value === 'dav')}
          >
            <option value="file">{l('加密文件', 'Encrypted file')}</option>
            <option value="dav">WebDAV</option>
          </select>
        </header>
        <small>
          {l(
            '手动同步供应商、槽位和编排。凭据与网络偏好留在原设备。导入前可核对差异。',
            'Sync providers, slots and roles on demand. Credentials and network preferences stay local. Review before applying.',
          )}
        </small>
        {remote && (
          <>
            <label>
              {l('WebDAV 文件地址', 'WebDAV file URL')}
              <input
                type="url"
                autoComplete="off"
                placeholder="https://…/Dispatch.dispatch"
                value={target.url}
                disabled={busy}
                onChange={(e) => {
                  setTag('');
                  setTarget({ ...target, url: e.target.value });
                }}
              />
            </label>
            <div className="vl-two">
              <label>
                {l('账号', 'Account')}
                <input
                  autoComplete="off"
                  value={target.user}
                  disabled={busy}
                  onChange={(e) => {
                    setTag('');
                    setTarget({ ...target, user: e.target.value });
                  }}
                />
              </label>
              <label>
                {l('应用密码', 'App password')}
                <input
                  type="password"
                  autoComplete="new-password"
                  disabled={busy}
                  value={target.password}
                  onChange={(e) => setTarget({ ...target, password: e.target.value })}
                />
              </label>
            </div>
            <small>
              {l(
                '需要 HTTPS 和强 ETag。已有文件请先读取，未读取时只能新建。',
                'Requires HTTPS and a strong ETag. Read existing files before updating. Otherwise only creation is allowed.',
              )}
            </small>
          </>
        )}
        <label>
          {l('加密口令', 'Encryption passphrase')}
          <input
            type="password"
            autoComplete="new-password"
            disabled={busy}
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={l('至少 12 个字符，请自行保管', 'At least 12 characters. Keep it safe.')}
          />
        </label>
        <input
          hidden
          ref={picker}
          type="file"
          accept=".dispatch,.mirage"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void run(() => sync('import', file));
          }}
        />
        <div className="vl-actions">
          <button
            className="secondary-button"
            disabled={busy || !ready}
            onClick={() => (remote ? void run(() => sync('pull')) : picker.current?.click())}
          >
            <ArrowDownToLine size={14} />
            {remote ? l('读取并比较…', 'Read & compare…') : l('解密并比较…', 'Decrypt & compare…')}
          </button>
          <button
            className="secondary-button"
            disabled={busy || !ready}
            onClick={() => (remote ? push() : void run(() => sync('export')))}
          >
            <ArrowUpFromLine size={14} />
            {remote ? l('上传', 'Upload') : l('加密导出', 'Encrypted export')}
          </button>
        </div>
      </section>
      {(notice || error) && (
        <p className="vl-notice" role={error ? 'alert' : 'status'}>
          {error || notice}
        </p>
      )}
      {preferencesRestored && <Prompt title={l('本机版本已恢复', 'Local version restored')} close={() => setPreferencesRestored(false)}>
        <p>{l('重新打开 Dispatch 后应用新的桌面偏好。请等请求完成后从托盘退出 Dispatch，再打开应用。', 'To apply desktop preferences, wait for requests to finish, quit Dispatch from the tray, then reopen it.')}</p>
        <p>{l('Antigravity 配置保持不变。', 'Antigravity settings are unchanged.')}</p>
        <div className="bridge-choices"><button className="primary-button" onClick={() => setPreferencesRestored(false)}>{l('知道了', 'Got it')}</button></div>
      </Prompt>}
      {confirm && (
        <Prompt title={confirm.title} close={() => setConfirm(undefined)}>
          <p>{confirm.message}</p>
          {confirm.diff && (
            <div className="vl-diff">
              {(
                [
                  ['upstreams', l('供应商', 'Providers')],
                  ['slots', l('槽位', 'Slots')],
                ] as const
              ).map(([id, title]) => {
                const row = confirm.diff![id];
                return (
                  <div key={id}>
                    <strong>{title}</strong>
                    {(['added', 'replaced', 'deleted'] as const).map((op, i) => (
                      <div key={op}>
                        {(zh ? ['新增', '变更', '移除'] : ['Add', 'Change', 'Remove'])[i]} ·{' '}
                        {row[op].join('、') || '—'}
                      </div>
                    ))}
                  </div>
                );
              })}
              <p>
                {[
                  confirm.diff.fallbacksChanged && l('全局兜底', 'Model defaults'),
                  confirm.diff.defaultChanged && l('默认槽位', 'Default slot'),
                  confirm.diff.extensions && l('扩展', 'Extensions'),
                  !!confirm.diff.preferences.length && l('桌面偏好', 'Preferences'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          )}
          <footer className="vl-actions">
            <button className="secondary-button" autoFocus onClick={() => setConfirm(undefined)}>
              {l('取消', 'Cancel')}
            </button>
            <button
              className="primary-button"
              onClick={() => {
                setConfirm(undefined);
                void run(confirm.action);
              }}
            >
              {confirm.diff ? l('恢复此版本', 'Restore version') : l('确认', 'Confirm')}
            </button>
          </footer>
        </Prompt>
      )}
    </>
  );
}
