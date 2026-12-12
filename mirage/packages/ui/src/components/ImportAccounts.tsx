import type { ImportChoice, ImportResult, LocalImportCandidate } from '../api/client';
import { protocolLabel, useI18n } from '../i18n';
import './provider-import.css';

export function accountChoices(candidates: LocalImportCandidate[], selected: Set<string>, pools: Record<string, string>) {
  return candidates.map((candidate): ImportChoice => {
    const sourceId = candidate.sourceId;
    const poolId = pools[sourceId];
    return {
      sourceId, fingerprint: candidate.fingerprint,
      action: !selected.has(sourceId) ? 'skip' : poolId ? 'pool' : 'separate',
      poolId,
    };
  });
}

export function ImportAccounts({ candidates, selected, pools, update, result }: {
  candidates: LocalImportCandidate[];
  selected: Set<string>;
  pools: Record<string, string>;
  update: (selected: Set<string>, pools: Record<string, string>) => void;
  result?: ImportResult;
}) {
  const { lang, t } = useI18n();
  const L = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const reasons = {
    duplicate: L('同一来源或账号已存在', 'Source or account already imported'),
    excluded: L('未选中', 'Not selected'),
    missing: L('来源已不存在', 'Source unavailable'),
    invalid: L('地址无效', 'Invalid endpoint'),
    incompatible: L('密钥池已变更或不兼容', 'Key pool changed or incompatible'),
  };
  function change(sourceId: string, checked: boolean, poolId = '') {
    const next = new Set(selected);
    if (checked) next.add(sourceId);
    else next.delete(sourceId);
    const targets = { ...pools, [sourceId]: poolId };
    // A dependent pool must be explicitly reselected if its destination goes away.
    for (const [other, destination] of Object.entries(targets)) {
      if (destination === 'source:' + sourceId && (!checked || poolId)) {
        delete targets[other];
        next.delete(other);
      }
    }
    update(next, targets);
  }
  return (
    <div className="account-review">
      {result && (
        <strong role="status">{L(`已处理 ${result.imported} 个账号，跳过 ${result.skipped} 个`, `${result.imported} imported, ${result.skipped} skipped`)}</strong>
      )}
      {candidates.map((c, index) => {
        const outcome = result?.outcomes.find(row => row.sourceId === c.sourceId);
        const conflicting = candidates.some(other => other !== c && selected.has(other.sourceId)
          && (other.duplicateOf || other.sourceId) === (c.duplicateOf || c.sourceId));
        const targets = c.poolTargets.filter(pool => !pool.id.startsWith('source:') ||
          (selected.has(pool.id.slice(7)) && !pools[pool.id.slice(7)]));
        const reason = c.alreadyExists ? reasons.duplicate : conflicting ? L('列表中已有相同账号', 'Same account selected')
          : outcome?.reason && reasons[outcome.reason];
        return (
          <div className="account-row" key={c.sourceId}>
            <label>
              <input
                type="checkbox" checked={selected.has(c.sourceId)} disabled={c.alreadyExists || conflicting || !!result}
                onChange={e => change(c.sourceId, e.target.checked)}
              />
              <span>
                <strong>#{index + 1} · {c.name}</strong> · {protocolLabel(t, c.protocol)}
                {c.source !== 'smart-paste' && ' · ' + c.sourceLabel}
                <small>{c.baseUrl.split('?')[0]} · {c.defaultModel || L('默认模型待选', 'No default model')}</small>
                <small>{c.apiKeyMasked || L('未提供密钥', 'No key')}{c.planHint ? ' · ' + c.planHint : ''}</small>
              </span>
            </label>
            {reason ? <small>{L('跳过', 'Skipped')} · {reason}</small>
              : outcome ? <small>{outcome.action === 'pooled' ? L('已合池', 'Pooled') : L('已添加', 'Added')}</small>
              : !selected.has(c.sourceId) ? <small>{L('跳过', 'Skip')}</small>
              : targets.length > 0 ? (
                <select
                  value={pools[c.sourceId] || ''}
                  aria-label={L('导入方式', 'Import mode') + ' · ' + c.name}
                  onChange={e => change(c.sourceId, true, e.target.value)}
                >
                  <option value="">{L('独立账号', 'Separate account')}</option>
                  {targets.map(pool => <option key={pool.id} value={pool.id}>{L('合入密钥池', 'Pool with')} · {pool.name}</option>)}
                </select>
              ) : <small>{L('独立账号', 'Separate account')}</small>}
          </div>
        );
      })}
      {!result && Object.values(pools).some(Boolean) && (
        <p>{L('合池后沿用目标账号的默认模型，多把密钥共享该账号的路由和轮换策略。', 'Pooled keys share the destination’s default model, routes and rotation policy.')}</p>
      )}
    </div>
  );
}
