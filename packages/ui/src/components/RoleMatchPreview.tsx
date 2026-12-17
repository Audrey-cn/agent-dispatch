import { useState } from 'react';
import { matchAuxiliaryKeyword } from '../../../core/src/router/role-keywords';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import type { AuxiliaryRole, Target, Upstream } from '../api/client';

interface Props {
  roles: AuxiliaryRole[];
  upstreams: Upstream[];
  primary?: Target;
  slotId?: string;
  zh: boolean;
}

export function previewRoleMatches(text: string, roles: AuxiliaryRole[], upstreams: Upstream[]) {
  const matches = roles.flatMap((role, index) => {
    const keyword = matchAuxiliaryKeyword(role, text);
    if (keyword === undefined) return [];
    const upstream = upstreams.find(candidate => candidate.id === role.target.upstreamId);
    return [{ role, keyword, priority: index + 1, upstream }];
  });
  const first = matches.find(match => match.upstream?.enabled);
  return { first, remaining: matches.filter(match => match !== first) };
}

export function RoleMatchPreview({ roles, upstreams, primary, slotId = '', zh }: Props) {
  const [text, setText] = useState('');
  const L = (cn: string, en: string) => zh ? cn : en;
  const { first, remaining } = previewRoleMatches(text, roles, upstreams);
  const primaryProvider = upstreams.find(upstream => upstream.id === primary?.upstreamId);
  const targetName = (target: Target, upstream: Upstream) => {
    const model = parseModelEffort(target.model || upstream.defaultModel || slotId).slotId;
    return model ? `${upstream.name} · ${model}` : upstream.name;
  };
  const ruleName = ({ role, keyword, priority }: (typeof remaining)[number]) => {
    const label = role.label || (role.kind === 'frontend' ? L('前端', 'Frontend') : L('自定义', 'Custom'));
    return L(`第 ${priority} 条 · ${label} · “${keyword}”`, `Rule ${priority} · ${label} · “${keyword}”`);
  };
  return (
    <details className="disclosure group-role-note group-role-preview" data-role-match-preview>
      <summary>{L('试匹配关键词', 'Try keyword matching')}</summary>
      <div className="disclosure-body group-role-preview-body">
        <p>{L(
          '仅在本机预览纯文字的编排关键词规则，不发送请求。图片、工具、加速和研究分流不在预览范围内。',
          'Preview text keyword rules locally without sending a request. Image and tool routing, fast-tier routing, and research routing are outside this preview.',
        )}</p>
        <label>
          {L('输入一句试试', 'Enter a sample message')}
          <input data-role-match-input value={text} onChange={event => setText(event.target.value)}
            placeholder={L('例如：检查这个页面的 CSS', 'e.g. Review the CSS on this page')} />
        </label>
        <div aria-live="polite" data-role-match-result>
          {text.trim() && <>
            {first?.upstream ? (
              <p><strong>{targetName(first.role.target, first.upstream)}</strong> · {ruleName(first)}</p>
            ) : (
              <p>{L('无可用关键词命中，交给主模型', 'No eligible keyword match. Use the primary model.')}
                {primary && primaryProvider?.enabled && <> · <strong>{targetName(primary, primaryProvider)}</strong></>}
                {!primaryProvider?.enabled && <> · {L('主模型未配置或不可用', 'Primary model unset or unavailable')}</>}
              </p>
            )}
            {remaining.length > 0 && (
              <ul>
                {remaining.map(match => (
                  <li key={match.priority}>
                    {ruleName(match)} · {match.upstream?.enabled
                      ? L('被前面的规则覆盖', 'An earlier rule takes precedence')
                      : L('目标已禁用或缺失', 'Target disabled or missing')}
                  </li>
                ))}
              </ul>
            )}
          </>}
        </div>
      </div>
    </details>
  );
}
