import { useRef, useState } from 'react';
import { ChevronRight, FileText, FolderOpen, Maximize2 } from 'lucide-react';
import type { DispatchKind } from '../api/client';
import { checkInput, textLimit } from '../dispatch';
import { useLang, type Lang } from '../i18n';
import { Prompt } from './Workspace';

type Part = 'goal' | 'material' | 'constraints' | 'format' | 'criteria';
export type Brief = Record<Part, string>;
const labels: Record<Part, [string, string]> = {
  goal: ['任务目标', 'Goal'], material: ['参考材料', 'Source material'],
  constraints: ['范围与限制', 'Scope and constraints'], format: ['交付格式', 'Deliverable'],
  criteria: ['验收要点', 'Acceptance criteria'],
};
const order: Part[] = ['goal', 'constraints', 'format', 'criteria', 'material'];
const starters = [
  ['提取信息', 'Extract', '从材料中提取指定字段。', 'Extract the requested fields from the source.'],
  ['起草文稿', 'Draft', '根据材料起草一份面向目标读者的文稿。', 'Draft a document for the intended readers using the source.'],
  ['翻译', 'Translate', '翻译所给材料，保留原意与排版。', 'Translate the source while preserving its meaning and formatting.'],
] as const;

export function composeBrief(brief: Brief, lang: Lang) {
  const fields = order.filter(field => brief[field].trim());
  if (fields.length === 1 && fields[0] === 'goal') return brief.goal;
  return fields.map(field => '## ' + labels[field][lang === 'zh' ? 0 : 1] + '\n' + brief[field]).join('\n\n');
}

// Reading a file is opt-in. Only decoded text can reach the draft, never file names or paths.
export async function readMaterial(file: Pick<File, 'size' | 'arrayBuffer'>) {
  if (file.size > textLimit) throw Error('size');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  if (checkInput(text).issue || /[\u0001-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw Error('invalid');
  return text;
}

export function BriefTools({ kind, text, change, disabled }: {
  kind: DispatchKind; text: string; change: (value: string) => void; disabled: boolean;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [mode, setMode] = useState<'brief' | 'full'>();
  const [saved, setSaved] = useState<{ text: string; brief: Brief }>();
  const [brief, setBrief] = useState<Brief>({ goal: '', material: '', constraints: '', format: '', criteria: '' });
  const [reading, setReading] = useState(false);
  const [error, setError] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const structured = mode === 'brief';
  const value = structured ? composeBrief(brief, lang) : brief.goal;
  const { bytes, issue } = checkInput(value);
  const disabledSave = disabled || reading || !!issue || !brief.goal.trim();
  function open(next: 'brief' | 'full') {
    setMode(next);
    setError(false);
    setBrief(next === 'brief' && saved?.text === text ? saved.brief
      : { goal: text, material: '', constraints: '', format: '', criteria: '' });
  }
  function close() {
    revision.current++;
    setReading(false);
    setMode(undefined);
  }
  const appendFile = async (input: HTMLInputElement) => {
    const selected = input.files?.[0];
    if (!selected) return;
    input.value = '';
    const rev = ++revision.current;
    setReading(true);
    setError(false);
    try {
      const source = await readMaterial(selected);
      if (rev !== revision.current) return;
      const field = structured ? 'material' : 'goal';
      setBrief(old => ({ ...old, [field]: old[field] ? old[field] + '\n' + source : source }));
    } catch { if (rev === revision.current) setError(true); }
    finally { if (rev === revision.current) setReading(false); }
  };
  const field = (name: Part, hint: string, rows = 2) => <label className="brief-field">
    <span>{labels[name][zh ? 0 : 1]}</span>
    <textarea data-brief={name} rows={rows} spellCheck={false} autoCorrect="off" autoComplete="off"
      placeholder={hint} value={brief[name]} onChange={event => setBrief({ ...brief, [name]: event.target.value })}/>
  </label>;
  return <>
    {kind === 'prompt' && <button className="text-button" data-dispatch="brief" disabled={disabled}
      aria-haspopup="dialog" onClick={() => open('brief')}>
      <FileText size={14}/>{zh ? '编写任务书' : 'Build a brief'}
    </button>}
    <button className="text-button" data-dispatch="expand" disabled={disabled} aria-haspopup="dialog"
      onClick={() => open('full')}><Maximize2 size={13}/>{zh ? '展开编辑' : 'Expand'}</button>
    {mode && <Prompt title={structured ? zh ? '编写任务书' : 'Build a brief' : zh ? '展开编辑' : 'Expanded editor'} close={close}>
      <div className="brief-dialog" data-dispatch="brief-editor" data-structured={structured}>
        <div className="brief-body">
          {structured ? <>
            <p>{zh ? '只需填写目标。已填内容会合并到任务正文，确认发送前还可编辑。'
              : 'Only the goal is required. Review and edit the combined text before sending.'}</p>
            {field('goal', zh ? '希望执行者完成什么？' : 'What should the executor deliver?', 3)}
            {!brief.goal.trim() && <div className="brief-starters">
              {starters.map(([title, label, cn, en]) => <button key={label} className="secondary-button"
                onClick={() => setBrief({ ...brief, goal: zh ? cn : en })}>{zh ? title : label}</button>)}
            </div>}
            <div className="brief-pair">
              {field('constraints', zh ? '只依据提供的材料，标注缺失信息' : 'Use only the source and flag any gaps')}
              {field('format', zh ? '例如，按优先级排列的三条建议' : 'For example, three prioritized recommendations')}
            </div>
            {field('criteria', zh ? '写给执行者看的要求。请勿填写参考答案。' : 'Visible to the executor. Keep private answers separate.')}
            {field('material', zh ? '可在此粘贴或追加一份文本文件' : 'Paste source text or append a text file', 4)}
          </> : <textarea data-brief="text" autoFocus spellCheck={false} autoCorrect="off" autoComplete="off"
            aria-label={zh ? '任务输入' : 'Task input'} value={brief.goal} onChange={event => setBrief({ ...brief, goal: event.target.value })}/>}
          <div className="brief-file">
            <input ref={file} hidden type="file" data-brief="file" accept="text/*,.md,.json,.csv,.yaml,.yml,.log"
              onChange={event => void appendFile(event.currentTarget)}/>
            <button className="secondary-button" disabled={reading} data-dispatch="append-file" onClick={() => file.current?.click()}>
              <FolderOpen size={14}/>{zh ? '追加文本文件' : 'Append text file'}
            </button>
            <small>{zh ? 'UTF-8 · 只读正文，不含文件路径' : 'UTF-8 · Contents only, no file path'}</small>
          </div>
          {error && <p role="alert" className="brief-error">{zh ? '请选择非空的 UTF-8 文本，文件不超过 16 KiB。'
            : 'Choose a nonempty UTF-8 text file up to 16 KiB.'}</p>}
          {structured && <details className="brief-combined">
            <summary><ChevronRight size={14}/>{zh ? '预览合并后的正文' : 'Preview combined text'}</summary>
            <pre tabIndex={0}>{value}</pre>
          </details>}
        </div>
        <div className="brief-footer">
          <small role="status" className={issue && bytes ? 'brief-error' : ''}>
            {bytes.toLocaleString(lang)} / {textLimit.toLocaleString(lang)} B
            {issue === 'size' && (zh ? ' · 超出上限' : ' · Over limit')}
            {issue === 'invalid' && (zh ? ' · 含无效字符' : ' · Invalid characters')}
          </small>
          <button className="secondary-button" onClick={close}>{zh ? '取消' : 'Cancel'}</button>
          <button className="primary-button" data-dispatch="apply-brief" disabled={disabledSave} onClick={() => {
            if (disabledSave) return;
            if (structured) setSaved({ text: value, brief });
            change(value);
            close();
          }}>{zh ? '填入正文' : 'Use text'}</button>
        </div>
      </div>
    </Prompt>}
  </>;
}
