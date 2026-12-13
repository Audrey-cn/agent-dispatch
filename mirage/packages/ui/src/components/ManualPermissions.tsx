import { useState } from 'react';
import { Cloud, Terminal } from 'lucide-react';
import type { DispatchAPI } from '../api/client';
import { useLang } from '../i18n';
import './dispatch-workspace.css';

type Access = 'dispatchAPI' | 'dispatchClaude';
export function ManualPermissions({
  runtime,
  refresh,
  disabled,
}: {
  runtime?: Awaited<ReturnType<DispatchAPI['status']>>;
  refresh: () => Promise<void>;
  disabled: boolean;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const number = (n: number) => n.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const routeCount = runtime?.routes.length;
  const [saving, setSaving] = useState(false);
  const [saveFailed, failed] = useState(false);
  const changeAccess = async (key: Access, value: boolean) => {
    if (!window.mirageDesktop?.setPrefs || saving || disabled) return;
    setSaving(true);
    failed(false);
    try {
      const prefs = await window.mirageDesktop.setPrefs({ [key]: value });
      if (prefs[key] !== value) throw Error();
      await refresh();
    } catch {
      failed(true);
    } finally {
      setSaving(false);
    }
  };
  const executors = [
    {
      key: 'dispatchAPI',
      icon: Cloud,
      name: t('模型 API', 'Model API'),
      note: routeCount
        ? t(
            number(routeCount) + ' 条固定路由，提交前确认模型与单价。',
            number(routeCount) +
              ' pinned ' +
              (routeCount === 1 ? 'route' : 'routes') +
              '. Review models and rates before sending.',
          )
        : t('请先在「模型编排」中配置直连槽位。', 'Set up a direct slot in Model orchestration first.'),
    },
    {
      key: 'dispatchClaude',
      icon: Terminal,
      name: 'Claude Code',
      note: !runtime?.claudeAvailable
        ? t('未检测到可用的本机命令行工具。', 'No compatible local CLI detected.')
        : t('使用本机 Claude Code 执行单轮任务。', 'Run a single turn with the local Claude Code CLI.'),
    },
  ] as const;
  return (
    <details className="job-panel dispatch-access manual-permissions">
      <summary data-home-action="manual-access">
        {t('手动调试权限', 'Manual test permissions')}
        <small>{t('直连槽位 · 共用网关预算', 'Direct slots · Shared gateway budget')}</small>
      </summary>
      <p>
        {t(
          '仅管理本窗口新建的调试任务。两种方式都使用所选直连槽位的主模型，计入网关用量。',
          'These controls apply only to new manual tests. Both methods use the direct slot’s primary model and count toward gateway usage.',
        )}
      </p>
      <div className="executor-grid">
        {executors.map(({ key, icon: Icon, name, note }) => (
          <div key={key}>
            <span className="job-symbol">
              <Icon size={16} />
            </span>
            <div className="job-description">
              <strong>{name}</strong>
              <small>{note}</small>
            </div>
            {runtime ? (
              <button
                type="button"
                role="switch"
                className="executor-switch"
                data-access={key}
                disabled={saving || disabled}
                aria-label={name}
                aria-checked={runtime[key] !== false}
                onClick={() => void changeAccess(key, runtime[key] === false)}
              />
            ) : (
              <span>—</span>
            )}
          </div>
        ))}
      </div>
      {saveFailed && (
        <p role="alert">{t('保存失败，执行权限未更改。请重试。', 'Could not save permissions. Try again.')}</p>
      )}
    </details>
  );
}
