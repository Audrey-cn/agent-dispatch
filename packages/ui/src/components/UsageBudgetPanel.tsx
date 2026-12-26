import { lookupBuiltinModelPrice } from '../../../core/src/inspector/builtin-pricing';
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { DispatchAdminClient, RecordEntry, StatsPeriod } from '../api/client';
import type {
  BudgetPolicy,
  ChargeRow,
  ModelPrice,
  SkipReason,
  SlotBudget,
  UsageBudgetReport,
  UsageCall,
} from '../../../core/src/inspector/usage-budget-types';
import { useI18n, type Lang } from '../i18n';
import { BalancePanel } from './BalancePanel';
import './usage-budget.css';

const causes: Record<SkipReason, [string, string]> = {
  pool: [
    '该备援池未获允许。请检查槽位的备援列表。',
    'Backup pool excluded. Check the allowed providers for this slot.',
  ],
  exhausted: [
    '上游报告额度耗尽，补足后请刷新余额。',
    'Provider quota exhausted. Refresh the balance after replenishing it.',
  ],
  limit: [
    '今日剩余预算不足。可调整日预算或等到本机午夜。',
    'Insufficient daily budget. Adjust the limit or wait until local midnight.',
  ],
  unpriced: [
    '该线路未定价。请补充供应商和模型的单价。',
    'Missing price. Set rates for this provider and model.',
  ],
  'unknown-usage': [
    '今日已有无法估算的成功调用。请核对预算策略或等到本机午夜。',
    'Some earlier calls have unknown costs. Review the policy or wait until local midnight.',
  ],
  storage: [
    '无法读取或保存用量。请检查本机数据目录。',
    'Billing storage unavailable. Check the local data directory.',
  ],
};

function charge(row: UsageCall | ChargeRow, lang: Lang) {
  if (row.estimatedUsd !== undefined || row.referenceUsd === undefined) return money(row.estimatedUsd, lang);
  return '~' + money(row.referenceUsd, lang) + (lang === 'zh' ? ' (参考)' : ' (ref)');
}

function money(cost: number | undefined, lang: Lang) {
  if (cost === undefined) return lang === 'zh' ? '未知' : 'Unknown';
  if (cost > 0 && cost < 0.000001) return '< $0.000001';
  return '$' + cost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

function roleName({ role, backup }: UsageCall | ChargeRow, lang: Lang) {
  const names: Record<string, string> = {
    primary: '主路',
    backup: '备援',
    vision: '视觉',
    executor: '执行',
    frontend: '前端',
    custom: '自定义',
    fast: '快速通道',
    search: '搜索',
    browser: '浏览器',
    research: '调研',
    image: '生图',
  };
  const [kind, ...rest] = role.split(':');
  const label = lang === 'zh' ? [names[kind!] ?? kind, ...rest].join(' · ') : role;
  return backup && role !== 'backup' ? label + (lang === 'zh' ? ' · 备援' : ' · backup') : label;
}

export function BillingDetails({ calls }: { calls: UsageCall[] }) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const attempts = calls.filter(call => !call.skipped);
  const unmeasured = attempts.filter(call => !call.usage).length;
  return (
    <section className="billing-trace">
      <h4>{zh ? '调用明细与本地估算（USD）' : 'Upstream calls and local estimates (USD)'}</h4>
      {calls.length > 1 && <p className="muted">
        {zh ? `尝试 ${attempts.length} 次 · 跳过 ${calls.length - attempts.length} 次`
          : `${attempts.length} attempted · ${calls.length - attempts.length} skipped`}
        {unmeasured > 0 && (zh ? ` · ${unmeasured} 次用量未知，可能计费`
          : ` · Usage unknown for ${unmeasured}. Charges may apply.`)}
      </p>}
      {calls.map((call, index) => (
        <div key={index}>
          <strong>
            {index === calls.length - 1 && call.statusCode === 200 && (zh ? '最终线路 · ' : 'Final route · ')}
            {roleName(call, lang)} · {call.upstreamName} / {call.model}
          </strong>
          <small>
            {call.keyAlias} ·{' '}
            {call.skipped
              ? zh
                ? '已跳过'
                : 'Skipped'
              : (call.statusCode === undefined ? (zh ? '状态未知' : 'Status unknown') : 'HTTP ' + call.statusCode) + ' · ' + call.elapsedMs + ' ms'}
          </small>
          {call.skipped ? (
            <span className="request-warning">{causes[call.skipped]?.[zh ? 0 : 1] ?? call.skipped}</span>
          ) : (
            <span>
              {call.usage
                ? call.usage.totalTokenCount.toLocaleString() + ' tokens'
                : zh
                  ? '用量未知'
                  : 'Unknown usage'}{' '}
              · {charge(call, lang)}
              {call.estimatedUsd === undefined && call.priceTier && <small> · {call.priceTier === 'peak'
                ? (zh ? '高峰' : 'peak') : (zh ? '空闲' : 'off-peak')}</small>}
            </span>
          )}
        </div>
      ))}
    </section>
  );
}

export function SpendingTable({ rows }: { rows: ChargeRow[] }) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  if (!rows.length) return <p>{L('本周期暂无分账记录。', 'No itemized calls in this period.')}</p>;
  const subtotal = rows.some(r => r.priced > 0)
    ? rows.reduce((sum, row) => sum + (row.estimatedUsd ?? 0), 0)
    : undefined;
  const reference = subtotal === undefined && rows.some(row => row.referenceUsd !== undefined)
    ? rows.reduce((sum, row) => sum + (row.referenceUsd ?? 0), 0)
    : undefined;
  const unknown = rows.reduce((count, row) => count + row.unpricedSuccesses + (row.unpricedFailures ?? 0), 0);
  return (
    <div className="budget-table" tabIndex={0} role="region" aria-label={L('分账明细', 'Cost breakdown')}>
      <table>
        <caption>
          {reference === undefined
            ? L('本周期估算', 'Period estimate') + ' · ' + money(subtotal, lang)
            : L('参考估算', 'Reference est.') + ' · ~' + money(reference, lang)}
          {unknown > 0 && L(' · 另有 ' + unknown + ' 次费用未知', ' · ' + unknown + ' calls with unknown cost')}
        </caption>
        <thead>
          <tr>
            <th>{L('槽位 / 角色', 'Slot / role')}</th>
            <th>{L('供应商 / 密钥别名', 'Provider / key alias')}</th>
            <th>{L('模型', 'Model')}</th>
            <th>{L('调用', 'Calls')}</th>
            <th>{L('输入 / 输出', 'Input / output')}</th>
            <th>{L('本地估算（USD）', 'Estimate (USD)')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                {r.slotId}
                <small>{roleName(r, lang)}</small>
                {r.clientName && <small>{r.clientName}</small>}
              </td>
              <td>
                {r.upstreamName}{' '}
                <small>
                  {r.upstreamId} · {r.keyAlias}
                </small>
              </td>
              <td>{r.model}</td>
              <td>
                {r.calls}
                {!!r.failures && (
                  <small>
                    {L('失败 ', 'Failed ')}
                    {r.failures}
                  </small>
                )}
                {!!r.skipped && (
                  <small>
                    {L('跳过 ', 'Skipped ')}
                    {r.skipped}
                  </small>
                )}
              </td>
              <td>
                {r.measured ? r.input.toLocaleString() + ' / ' + r.output.toLocaleString() : '—'}
                {r.measured > 0 && (
                  <small>
                    {L('缓存 ', 'Cached ')}
                    {r.cached.toLocaleString()}
                  </small>
                )}
              </td>
              <td>
                {r.calls ? charge(r, lang) : '—'}
                {r.unpricedSuccesses + (r.unpricedFailures ?? 0) > 0 && (
                  <small>
                    {r.unpricedSuccesses + (r.unpricedFailures ?? 0)}
                    {L(' 次费用未知', ' unknown')}
                  </small>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface EditorProps {
  report: UsageBudgetReport;
  save: (policy: BudgetPolicy) => void;
  busy: boolean;
}

function SlotEditor({ report, save, busy }: EditorProps) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [id, setId] = useState('');
  const slot = report.slots.find((s) => s.slotId === id) ?? report.slots[0];
  if (!slot) return <p>{L('请先在模型编排添加槽位。', 'Add a model slot to configure a budget.')}</p>;
  const { slotId } = slot;
  const today = report.today.find((s) => s.slotId === slotId);
  const saved = report.policy.slots.find((s) => s.slotId === slotId);
  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const limit = data.get('limit');
    const entry: SlotBudget = { slotId, onLimit: data.get('onLimit') === 'stop' ? 'stop' : 'no-backups' };
    if (limit !== '') entry.dailyLimit = Number(limit);
    if (data.has('restricted')) entry.allowedBackups = data.getAll('backups').map(String);
    const slots = report.policy.slots.filter((s) => s.slotId !== slotId);
    if (entry.dailyLimit !== undefined || entry.allowedBackups !== undefined) slots.push(entry);
    save({ ...report.policy, slots });
  }
  return (
    <div className="budget-editor">
      <div className="budget-fields">
        <label>
          {L('槽位', 'Slot')}
          <select value={slotId} onChange={(e) => setId(e.target.value)}>
            {report.slots.map((s) => (
              <option key={s.slotId} value={s.slotId}>
                {s.displayName} · {s.slotId}
              </option>
            ))}
          </select>
        </label>
        <div>
          {L('今日估算', 'Today’s estimate')}
          <strong>
            {money(today?.spent, lang)}
            {today?.unknown && L('（不完整）', ' (partial)')}
          </strong>
        </div>
        <div>
          {L('请求预留', 'Reserved')}
          <strong>{today?.pending ? money(today.pending, lang) : '—'}</strong>
        </div>
      </div>
      <form
        key={JSON.stringify([report.revision, slotId])}
        onSubmit={(e) => {
          e.preventDefault();
          submit(e.currentTarget);
        }}
      >
        <div className="budget-fields">
          <label>
            {L('每日预算（USD）', 'Daily budget (USD)')}
            <input
              type="number"
              name="limit"
              min="0"
              max="1000000000"
              step="any"
              defaultValue={saved?.dailyLimit}
              placeholder={L('留空不限', 'Blank for no limit')}
            />
          </label>
          <label>
            {L('预算不足或费用未知时', 'Insufficient budget or unknown cost')}
            <select name="onLimit" defaultValue={saved?.onLimit ?? 'stop'}>
              <option value="stop">{L('阻止该槽位全部调用', 'Block all calls on this slot')}</option>
              <option value="no-backups">
                {L('仅阻止备援，主路和辅助仍可调用', 'Block backups only, allow primary and helpers')}
              </option>
            </select>
          </label>
        </div>
        <p>
          {L(
            '日预算按本机午夜重置。发送前按输入估算和输出上限预留，完成后按上游返回的用量结算，实际费用可能超出预估。',
            'Resets at local midnight. Reservations use estimated input and the output limit. Reported usage determines the final estimate, which may exceed the reservation.',
          )}
        </p>
        <div className="budget-allowlist">
          <label>
            <input type="checkbox" name="restricted" defaultChecked={saved?.allowedBackups !== undefined} />
            {L('限制允许的备援池', 'Restrict backup pools')}
          </label>
          <p>{L('套餐耗尽或上游返回 HTTP 402 时，只使用明确勾选的备援池。','After quota exhaustion or HTTP 402, only explicitly selected backups can be used.')}</p>
          <div>
            <p>
              {L(
                '只允许下列勾选的供应商承担备援。全部取消将停用备援。',
                'Only checked providers can serve as backups. Uncheck all to disable fallback.',
              )}
            </p>
            {report.providers.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  name="backups"
                  value={p.id}
                  defaultChecked={saved?.allowedBackups?.includes(p.id) ?? false}
                />
                {p.name} · {p.id}
                {slot.backups.includes(p.id) && L('（当前备援）', ' (configured backup)')}
              </label>
            ))}
          </div>
        </div>
        <button className="primary-button" type="submit" disabled={busy}>
          {L('保存槽位策略', 'Save slot policy')}
        </button>
      </form>
    </div>
  );
}

function PriceEditor({ report, save, busy }: EditorProps) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [providerId, setProvider] = useState('');
  const [modelId, setModel] = useState('');
  const provider = report.providers.find((p) => p.id === providerId) ?? report.providers[0];
  if (!provider) return <p>{L('请先添加供应商。', 'Add a provider to set prices.')}</p>;
  const upstreamId = provider.id;
  const models = [
    ...new Set([
      ...provider.models,
      ...report.policy.prices.filter((p) => p.upstreamId === upstreamId).map((p) => p.model),
    ]),
  ];
  const model = modelId || models[0] || '';
  const reference = lookupBuiltinModelPrice(model);
  const saved = report.policy.prices.find((p) => p.upstreamId === upstreamId && p.model === model);
  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const price: ModelPrice = {
      upstreamId,
      model,
      input: Number(data.get('input')),
      output: Number(data.get('output')),
    };
    if (data.get('cached') !== '') price.cached = Number(data.get('cached'));
    save({ ...report.policy, prices: [...report.policy.prices.filter((p) => p !== saved), price] });
  }
  return (
    <div className="budget-editor">
      <p>
        {L(
          '美元 / 百万 tokens。明确填 0 表示免费。缓存读取价留空按输入价估算，修改仅影响后续调用。',
          'USD per million tokens. Enter 0 for free usage. Blank cache rates use the input price. Changes apply to future calls.',
        )}
      </p>
      <div className="budget-fields">
        <label>
          {L('供应商', 'Provider')}
          <select
            value={upstreamId}
            onChange={(e) => {
              setProvider(e.target.value);
              setModel('');
            }}
          >
            {report.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          {L('模型', 'Model')}
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      </div>
      {provider.aliases.length > 0 && (
        <p>
          {L('密钥顺序 ', 'Key order ')}
          {provider.aliases.map((alias, i) => '#' + (i + 1) + ' ' + alias).join(' · ')}
        </p>
      )}
      {model ? (
        <form
          key={JSON.stringify([report.revision, upstreamId, model])}
          onSubmit={(e) => {
            e.preventDefault();
            submit(e.currentTarget);
          }}
        >
          <div className="budget-fields">
            {(['input', 'output', 'cached'] as const).map((field) => (
              <label key={field}>
                {
                  {
                    input: L('输入', 'Input'),
                    output: L('输出', 'Output'),
                    cached: L('缓存读取', 'Cached input'),
                  }[field]
                }
                <input
                  type="number"
                  name={field}
                  min="0"
                  step="any"
                  max="1000000000"
                  defaultValue={saved?.[field]}
                  required={field !== 'cached'}
                  placeholder={field === 'cached' ? L('按输入价', 'Input rate') : L('未知', 'Unknown')}
                />
              </label>
            ))}
          </div>
          <div>
            <button className="primary-button" type="submit" disabled={busy}>
              {L('保存单价', 'Save prices')}
            </button>
            {reference && (
              <button type="button" className="text-button" disabled={busy} onClick={event => {
                const form = event.currentTarget.form!;
                for (const field of ['input', 'output', 'cached'] as const) {
                  const input = form.elements.namedItem(field) as HTMLInputElement;
                  input.value = String(reference[field]);
                }
              }}>
                {L('填入参考单价', 'Fill reference rate')}
              </button>
            )}
            {saved && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() =>
                  save({ ...report.policy, prices: report.policy.prices.filter((p) => p !== saved) })
                }
              >
                {L('移除单价', 'Remove prices')}
              </button>
            )}
          </div>
        </form>
      ) : (
        <p>{L('请为该供应商添加模型。', 'Add a model for this provider.')}</p>
      )}
    </div>
  );
}

export function UsageBudgetPanel({
  client,
  period,
  records,
}: {
  client: DispatchAdminClient;
  period: StatsPeriod;
  records: RecordEntry[];
}) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<UsageBudgetReport>();
  const [mode, setMode] = useState<'usage' | 'budget' | 'prices'>('usage');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'saved' | 'failed' | 'conflict' | 'unavailable'>();
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const show=()=>{
      setOpen(true);
      requestAnimationFrame(()=>{
        const details=document.querySelector<HTMLDetailsElement>('.bal-root');
        if(details){details.open=true;details.scrollIntoView({block:'start'})}
      });
    };
    window.addEventListener('dispatch-open-balances',show);
    return ()=>window.removeEventListener('dispatch-open-balances',show);
  },[]);
  useEffect(() => {
    if (!open || busy) return;
    let live = true;
    client
      .usageBudget(period)
      .then((data) => {
        if (!live) return;
        setReport((prev) => (mode !== 'usage' && prev && prev.revision !== data.revision ? prev : data));
        setStatus((previous) => (previous === 'unavailable' ? undefined : previous));
      })
      .catch(() => {
        if (live) setStatus('unavailable');
      });
    return () => {
      live = false;
    };
  }, [open, client, period, records, reload, busy, mode]);
  async function save(policy: BudgetPolicy) {
    if (!report || busy) return;
    setBusy(true);
    setStatus(undefined);
    try {
      setReport(await client.saveUsageBudget(period, report.revision, policy));
      setStatus('saved');
    } catch (error) {
      setStatus(error instanceof Error && error.message === '409' ? 'conflict' : 'failed');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="disclosure usage-budget" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{L('用量分账与预算', 'Cost breakdown and budgets')}</summary>
      {open && (
        <div className="disclosure-body">
          <div className="budget-nav">
            <div className="segmented" role="group" aria-label={L('分账与策略', 'Usage and policies')}>
              {(['usage', 'budget', 'prices'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  disabled={busy}
                  className={mode === key ? 'on' : ''}
                  aria-pressed={mode === key}
                  onClick={() => {
                    setMode(key);
                    setStatus(undefined);
                  }}
                >
                  {
                    {
                      usage: L('分账明细', 'Usage'),
                      budget: L('槽位策略', 'Slot budgets'),
                      prices: L('模型单价', 'Prices'),
                    }[key]
                  }
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                setReport(undefined);
                setStatus(undefined);
                setReload((n) => n + 1);
              }}
            >
              <RefreshCw size={14} />
              {L('重新载入', 'Reload')}
            </button>
          </div>
          {status && (
            <p
              role={status === 'saved' ? 'status' : 'alert'}
              className={status === 'saved' ? 'success' : 'error'}
            >
              {
                {
                  saved: L('已保存', 'Saved'),
                  failed: L('保存失败，请检查输入并重试。', 'Could not save. Review the values and retry.'),
                  conflict: L('策略已更改，请重新载入后再编辑。', 'Policy changed. Reload before editing.'),
                  unavailable: L('暂时无法读取用量，请重新载入。', 'Usage unavailable. Reload to retry.'),
                }[status]
              }
            </p>
          )}
          {report?.persistenceFailed && (
            <p role="alert" className="error">
              {L(
                '用量存储异常，请检查本机数据目录。',
                'Billing storage unavailable. Check the local data directory.',
              )}
            </p>
          )}
          {report ? (
            mode === 'budget' ? (
              <SlotEditor report={report} busy={busy} save={save} />
            ) : mode === 'prices' ? (
              <PriceEditor report={report} busy={busy} save={save} />
            ) : (
              <>
                <p>
                  {L(
                    '按上方统计周期汇总实际调用，含辅助、重试和备援。缺少单价或用量的调用不计入金额。',
                    'Actual calls for the selected period include helpers, retries and fallback. Amounts exclude calls with missing rates or usage.',
                  )}
                </p>
                <SpendingTable rows={report.rows} />
              </>
            )
          ) : (
            !status && <p role="status">{L('载入中…', 'Loading…')}</p>
          )}
          <BalancePanel client={client} />
        </div>
      )}
    </details>
  );
}
