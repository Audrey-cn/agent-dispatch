import {ExternalLink} from 'lucide-react';
import { useEffect, useState } from 'react';
import { CheckCircle2, FolderOpen, RotateCw, Sparkles } from 'lucide-react';
import { useI18n } from '../i18n';
import { Prompt } from './Workspace';
import { Research } from './Research';
import type { UpdateState } from '../api/client';
import type { useSoftwareUpdate } from '../useSoftwareUpdate';
import history from '../releases.json';

export function UpdateNotes({ update }: { update: UpdateState }) {
  const { lang } = useI18n();
  const notes = update.notes?.[lang]?.length ? update.notes[lang] : update.notes?.zh;
  if (!notes?.length)
    return (
      <a
        className="release-link"
        target="_blank"
        rel="noreferrer"
        href={'https://github.com/Audrey-cn/agy-mirage/releases/tag/v' + encodeURIComponent(update.latest)}
      >
        {lang === 'zh' ? '查看 GitHub 发布说明' : 'View release notes on GitHub'} <ExternalLink size={14} aria-hidden="true" />
      </a>
    );
  return (
    <ul className="release-notes">
      {notes.map((line, i) => (
        <li key={i}>{line}</li>
      ))}
    </ul>
  );
}

export function ReleaseHistory() {
  const { lang } = useI18n();
  return (
    <div className="release-history">
      <h3>{lang === 'zh' ? '更新记录' : 'Release history'}</h3>
      <div className="setting-block">
        {history.map((item) => (
          <details key={item.version}>
            <summary>Mirage v{item.version}</summary>
            <UpdateNotes update={{ latest: item.version, available: false, notes: item }} />
          </details>
        ))}
      </div>
    </div>
  );
}

export function installLabel(update: UpdateState, zh: boolean) {
  if (update.manual) return zh ? '显示安装包' : 'Show installer';
  if (update.active) return zh ? '请求结束后安装并重启' : 'Install and restart when idle';
  return zh ? '立即安装并重启' : 'Install and restart';
}

export function UpdateDialogs({
  software,
  onInitialHighlight,
  blocked,
  details,
  skip,
}: {
  software: ReturnType<typeof useSoftwareUpdate>;
  onInitialHighlight?: (version: string | null) => void;
  blocked: boolean;
  details: () => void;
  skip: () => void;
}) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const { update, busyUpdate, getUpdate } = software;
  const [visible, setVisible] = useState(!document.hidden);
  const [dismissed, dismiss] = useState('');
  const [highlight, setHighlight] = useState<string | null>();
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  useEffect(() => {
    if (!visible || highlight !== undefined) return;
    let alive = true;
    const legacy = localStorage.getItem('mirage-welcome-seen') === '1';
    const request = window.mirageDesktop?.highlights?.(legacy, false);
    if (!request) {
      onInitialHighlight?.(null);
      setHighlight(null);
      return;
    }
    void request
      .then((v) => {
        if (alive) {
          onInitialHighlight?.(v);
          setHighlight(v);
        }
      })
      .catch(() => {
        if (alive) setHighlight(null);
      });
    return () => {
      alive = false;
    };
  }, [visible, highlight, onInitialHighlight]);
  useEffect(() => {
    if (update?.remind === false) dismiss('');
  }, [update?.remind]);
  const entry = history.find((x) => x.version === highlight);
  useEffect(() => {
    if (!blocked && visible && entry) void window.mirageDesktop?.highlights?.(true, true).catch(() => {});
  }, [blocked, visible, entry]);
  if (blocked || !visible || highlight === undefined) return null;
  if (entry) {
    const close = () => setHighlight(null);
    return (
      <Prompt
        title={zh ? '已更新至 Mirage v' + entry.version : 'Updated to Mirage v' + entry.version}
        close={close}
      >
        <div className="release-welcome">
          <div className="update-lead">
            <Sparkles size={18} />
            {zh ? '本次更新亮点' : 'What’s new'}
          </div>
          <UpdateNotes update={{ latest: entry.version, available: false, notes: entry }} />
          <Research surface="upgrade" />
        </div>
        <div className="release-actions">
          <button
            className="text-button"
            onClick={() => {
              close();
              details();
            }}
          >
            {zh ? '查看更新记录' : 'Release history'}
          </button>
          <button className="primary-button" onClick={close}>
            {zh ? '开始使用' : 'Get started'}
          </button>
        </div>
      </Prompt>
    );
  }
  if (
    !update?.ready ||
    !update.available ||
    !update.remind ||
    update.skipped ||
    update.queued ||
    update.installing ||
    update.installFailed ||
    dismissed === update.latest
  )
    return null;
  const close = () => dismiss(update.latest);
  const later = () => {
    close();
    void window.mirageDesktop?.remindLater?.(update.latest).catch(() => {});
  };
  return (
    <Prompt
      title={zh ? 'Mirage v' + update.latest + ' 已准备就绪' : 'Mirage v' + update.latest + ' is ready'}
      close={later}
    >
      <div className="update-ready-dialog">
        <div className="update-lead">
          <CheckCircle2 size={18} />
          {zh ? '安装包已校验' : 'Download verified'}
          {!!update.size && <span>{(update.size / 1048576).toFixed(1)} MB</span>}
        </div>
        <UpdateNotes update={update} />
        <p>
          {update.manual
            ? zh
              ? '请打开已校验的安装包，手动完成更新。'
              : 'Open the verified download to finish installing.'
            : update.active
              ? zh
                ? '正在处理请求。确认后将在请求结束时安装并重启，可在设置中取消等待。'
                : 'Requests are running. You can cancel the queued restart in Settings.'
              : zh
                ? '安装时 Mirage 将重启，网关会短暂离线。请先保存工作。'
                : 'Mirage will restart and the gateway will briefly go offline. Save your work first.'}
        </p>
      </div>
      <div className="release-actions">
        <button
          className="text-button"
          onClick={() => {
            close();
            details();
          }}
        >
          {zh ? '查看详情' : 'Details'}
        </button>
        <button className="secondary-button update-later" onClick={later}>
          {zh ? '稍后提醒' : 'Later'}
        </button>
        <button
          className="primary-button"
          disabled={busyUpdate}
          onClick={() => {
            close();
            void getUpdate();
          }}
        >
          {update.manual ? <FolderOpen size={15} /> : <RotateCw size={15} />}
          {installLabel(update, zh)}
        </button>
      </div>
      <button className="text-button release-skip" onClick={skip}>
        {zh ? '忽略此版本' : 'Skip this version'}
      </button>
    </Prompt>
  );
}
