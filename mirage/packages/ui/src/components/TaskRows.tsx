import { useEffect, useState } from 'react';
import { AlignLeft, Braces, Code2, FileCheck2, FileText, Image as ImageIcon, MessageSquareText, Palette, Sparkles } from 'lucide-react';
import type { DispatchAPI, DispatchTask } from '../api/client';
import { stateName, taskName, taskState } from '../dispatch';
import { useLang, type Lang } from '../i18n';
import './dispatch-workspace.css';

const icons: Record<string, typeof AlignLeft> = {
  count: AlignLeft,
  json: Braces,
  prompt: MessageSquareText,
  review: FileCheck2,
  summarize: Sparkles,
  docs: FileText,
  draft: FileText,
  extract: FileText,
  frontend: Palette,
  code: Code2,
  patch: Code2,
  vision: ImageIcon,
};

export const dateLabel = (at: number, lang: Lang) => new Date(at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-GB', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

// Batch completion notifications can arrive together. Avoid starting several sets of
// Python readers while the previous snapshot is still loading.
export function useDispatchRevision(api: DispatchAPI) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let timer: number | undefined;
    const changed = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; setRevision(value => value + 1); }, 240);
    };
    const visible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') changed();
    };
    const close = api.onChange(changed);
    window.addEventListener('focus', visible);
    // External agents write the pool database directly and emit no IPC event.
    const poll = window.setInterval(visible, 4000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      close();
      window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [api]);
  return [revision, () => setRevision(value => value + 1)] as const;
}

export function StateLabel({task}: {task: DispatchTask}) {
  const lang = useLang();
  return <span className="job-state" data-job-state={taskState(task)}>{stateName(task,lang)}</span>;
}

export function TaskRow({task, open, selected}: {
  task: DispatchTask; open: (keyboard: boolean) => void; selected?: boolean;
}) {
  const lang = useLang();
  const Icon = icons[task.kind] ?? MessageSquareText;
  const dest = task.executor === 'cli' ? ['CLI',task.model].filter(Boolean).join(' · ') : task.executor === 'claude' ? 'Claude Code · ' + task.model : task.executor === 'codex' ? 'Codex CLI · ' + task.model : task.model || (lang === 'zh' ? '本机工具' : 'On device');
  return <button type="button" className="job-row" data-job={task.id} onClick={event => open(event.detail === 0)}
    onKeyDown={event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (!event.repeat) open(true);
    }}
    aria-current={selected ? 'true' : undefined}>
    <span className="job-symbol" data-kind={task.kind}><Icon size={16}/></span>
    <span className="job-description">
      <span className="job-name">
        <strong>{taskName(task.kind, lang)}</strong>
        <StateLabel task={task}/>
      </span>
      <small className="job-meta" title={[task.provider,task.slot,dest,dateLabel(task.createdAt,lang)].filter(Boolean).join(' · ')}>
        <span>{dest} · {dateLabel(task.createdAt, lang)}</span>
        <code title={task.id}>#{task.id.slice(-8)}</code>
      </small>
    </span>
  </button>;
}
