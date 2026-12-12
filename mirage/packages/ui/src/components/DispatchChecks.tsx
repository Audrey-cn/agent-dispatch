import { ShieldCheck } from 'lucide-react';
import type { DispatchTask } from '../api/client';
import { checkInput } from '../dispatch';
import { useLang } from '../i18n';

export type Reference = { mode: 'manual' | 'sha256' | 'json'; value: string };
export type Check = { mode: 'json' | 'sha256'; expected: string };
export type CheckResult = 'match' | 'different' | 'invalid' | 'missing';
export const manualReview: Reference = { mode: 'manual', value: '' };

// Compare the entire JSON root. A colon outside strings corresponds to exactly one
// object member. If parsing folded duplicate keys, the two counts will differ.
function canonical(raw: string): string {
  if (raw.length > 128 * 1024) throw Error('size');
  const tree: unknown = JSON.parse(raw);
  const syntax = raw.replace(/"(?:\\.|[^"\\])*"/g, '');
  if (/\d[.eE]/.test(syntax)) throw Error('integer required');
  let members = 0;
  function encode(value: unknown, depth: number): string {
    if (depth > 64) throw Error('depth');
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Error('precision');
    if (typeof value === 'string' && /[\ud800-\udfff]/u.test(value)) throw Error('surrogate');
    if (Array.isArray(value)) return '[' + value.map(v => encode(v, depth + 1)).join(',') + ']';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    const entries = Object.keys(value).sort();
    members += entries.length;
    return '{' + entries.map(key =>
      encode(key, depth + 1) + ':' + encode((value as Record<string, unknown>)[key], depth + 1)).join(',') + '}';
  }
  const normalized = encode(tree, 0);
  if (members !== (syntax.match(/:/g)?.length ?? 0)) throw Error('duplicate key');
  return normalized;
}

// This object is scoped to the current renderer. Never spread it into a submission.
export function compileCheck({ mode, value }: Reference): Check | undefined {
  if (mode === 'manual' || checkInput(value).issue) return;
  if (mode === 'sha256') {
    const hash = value.trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(hash) ? { mode, expected: hash } : undefined;
  }
  try { return { mode, expected: canonical(value) }; } catch { return; }
}

export function checkResult(task: DispatchTask, check: Check): CheckResult {
  if (task.artifact === undefined) return 'missing';
  if (check.mode === 'sha256') {
    // The worker validates the SHA-256 of the exact UTF-8 artifact before returning it.
    if (!task.artifactSha256 || !/^[a-f0-9]{64}$/.test(task.artifactSha256)) return 'missing';
    return task.artifactSha256 === check.expected ? 'match' : 'different';
  }
  try { return canonical(task.artifact) === check.expected ? 'match' : 'different'; }
  catch { return 'invalid'; }
}

export function CheckEditor({ reference, valid, disabled, change }: {
  reference: Reference; valid: boolean; disabled: boolean; change: (next: Reference) => void;
}) {
  const zh = useLang() === 'zh';
  const { mode, value } = reference;
  const sha = mode === 'sha256';
  return <div className="dispatch-check">
    <label>
      <ShieldCheck size={14}/>{zh ? '验收方式' : 'Review'}
      <select data-dispatch="check-mode" disabled={disabled} value={mode} onChange={e => change({
        mode: e.currentTarget.value as Reference['mode'], value: '',
      })}>
        <option value="manual">{zh ? '人工验收' : 'Manual review'}</option>
        <option value="json">{zh ? '先比对完整 JSON' : 'Compare exact JSON first'}</option>
        <option value="sha256">{zh ? '先核对 SHA-256' : 'Verify SHA-256 first'}</option>
      </select>
    </label>
    {mode !== 'manual' && <>
      <textarea data-dispatch="check-reference" readOnly={disabled} rows={sha ? 2 : 4} value={value}
        autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
        aria-label={sha ? zh ? '参考 SHA-256' : 'Expected SHA-256' : zh ? '预期 JSON' : 'Expected JSON'}
        aria-invalid={!!value && !valid} aria-describedby="dispatch-check-hint"
        placeholder={sha ? zh ? '粘贴预期输出的 64 位十六进制摘要' : 'Paste the expected 64-digit hex digest'
          : zh ? '输入完整的预期 JSON 值，不含 Markdown 围栏' : 'Enter the full expected JSON value without code fences'}
        onChange={e => change({ mode, value: e.currentTarget.value })}/>
      <p id="dispatch-check-hint">
        {sha ? zh ? '按输出的 UTF-8 原文核对，含空格和换行。' : 'Checks the exact UTF-8 output, including whitespace. '
          : zh ? '忽略键顺序。数字仅支持安全整数，拒绝重复键。' : 'Key order is ignored. Safe integers only. Duplicate keys are rejected. '}
        {zh ? '本页对照后仍需人工验收。参考值不外发、不入库，离开此页即清除。'
          : 'Review manually after this local check. The reference stays out of requests and storage and clears when leaving this page.'}
      </p>
      {!!value && !valid && <p role="alert" className="dispatch-warning">
        {sha ? zh ? '需要 64 位十六进制摘要。' : 'Use a 64-digit hex digest.'
          : zh ? '请检查 JSON 格式、数字或重复键。最多 16 KiB、64 层。'
            : 'Check JSON syntax, numbers and duplicate keys. Limit of 16 KiB and 64 levels.'}
      </p>}
    </>}
  </div>;
}

export function CheckBadge({ task, check }: { task: DispatchTask; check: Check }) {
  const zh = useLang() === 'zh';
  const result = checkResult(task, check);
  const label = {
    match: zh ? '与参考一致' : 'Matches reference',
    different: zh ? '与参考不一致' : 'Reference mismatch',
    invalid: zh ? '结果不符合 JSON 比对规则' : 'Output is not comparable JSON',
    missing: zh ? '缺少结果或摘要' : 'Missing result or digest',
  };
  return <span data-dispatch="check-result" className="dispatch-check-badge" data-check={result}>
    <ShieldCheck size={14}/>{check.mode === 'sha256' ? 'SHA-256' : 'JSON'} · {label[result]}
  </span>;
}
