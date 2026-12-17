import type { DispatchAdminClient, BalanceRow, BalanceRule } from '../api/client';
import { useI18n } from '../i18n';
import './balance.css';
import { RefreshCw, Settings } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

type FormState = {
  path: string;
  field: string;
  resetField: string;
  unit: string;
  threshold: string;
  auto: boolean;
  value: string;
  resetAt: string;
};

const emptyForm = (): FormState => ({
  path: '',
  field: '',
  resetField: '',
  unit: '',
  threshold: '',
  auto: false,
  value: '',
  resetAt: '',
});

const rowId = (r: BalanceRow) => JSON.stringify([r.id, r.keyIndex]);
export function BalancePanel({ client }: { client: DispatchAdminClient }) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [rows, setRows] = useState<BalanceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [dirty, setDirty] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const t = (en: string, cn: string) => (zh ? cn : en);

  const load = async () => {
    setLoading(true);
    setMsg(null);
    try {
      const data = await client.balances();
      setRows(data);
      if (data.length && !data.some((row) => rowId(row) === selId)) setSelId(rowId(data[0]!));
    } catch {
      setMsg(t('Failed to load', '加载失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = useMemo(() => rows.find((r) => rowId(r) === selId) ?? null, [rows, selId]);

  useEffect(() => {
    if (!selected) {
      setForm(emptyForm());
      setDirty(false);
      return;
    }
    const r = selected.rule;
    setForm({
      path: r?.path ?? '',
      field: r?.field ?? '',
      resetField: r?.resetField ?? '',
      unit: r?.unit ?? selected.unit ?? '',
      threshold: r?.threshold != null ? String(r.threshold) : '',
      auto: r?.auto ?? false,
      value: r?.value != null ? String(r.value) : '',
      resetAt: r?.resetAt ?? '',
    });
    setDirty(false);
  }, [selected]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setDirty(true);
    setMsg(null);
  };

  const ruleOf = (f: FormState, row: BalanceRow): BalanceRule => ({
    id: row.id,
    keyIndex: row.keyIndex,
    path: f.path.trim(),
    field: f.field.trim(),
    resetField: f.resetField.trim(),
    unit: f.unit.trim(),
    threshold: f.threshold.trim() ? Number(f.threshold) : 0,
    auto: f.path.trim() ? f.auto : false,
    ...(f.path.trim()
      ? {}
      : {
          value: f.value.trim() ? Number(f.value) : undefined,
          resetAt: f.resetAt.trim() || undefined,
        }),
  });

  const applyRows = async (fn: () => Promise<BalanceRow[]>) => {
    try {
      const data = await fn();
      window.dispatchEvent(new Event('dispatch-balances'));
      setRows(data);
      setDirty(false);
      setMsg(
        data.find((row) => rowId(row) === selId)?.error
          ? t('Query failed. Check the endpoint and fields.', '查询失败，请核对接口和字段。')
          : t('Updated', '已更新'),
      );
    } catch {
      setMsg(t('Operation failed', '操作失败'));
    } finally {
      setBusyId(null);
    }
  };

  const onSave = () => {
    if (!selected) return;
    if (
      (!form.path.trim() && form.value.trim() && !Number.isFinite(Number(form.value))) ||
      !Number.isFinite(Number(form.threshold)) ||
      Number(form.threshold) < 0 ||
      (form.path.trim() && !form.field.trim())
    ) {
      setMsg(t('Check the fields and threshold', '请核对余额、字段路径和提醒阈值'));
      return;
    }
    setBusyId(selected.id);
    void applyRows(() => client.saveBalance(ruleOf(form, selected)));
  };

  const onCheck = () => {
    if (!selected) return;
    setBusyId(selected.id);
    void applyRows(() => client.checkBalance(selected.id, selected.keyIndex));
  };

  const status = (r: BalanceRow) =>
    r.error
      ? t('error', '查询失败')
      : !r.checkedAt
        ? t('Not queried', '未查询')
        : r.low
          ? t('low', '偏低')
          : r.stale
            ? t('stale', '过期')
            : t('current', '最新');

  return (
    <details className="bal-root">
      <summary>{t('Account balances & plan resets', '账号余额与套餐重置')}</summary>
      <div className="bal-head">
        <Settings size={18} />
        <h3>{t('Balance', '余额')}</h3>
        <button type="button" className="secondary-button" onClick={load} disabled={loading}>
          <RefreshCw size={14} /> {t('Refresh', '刷新')}
        </button>
      </div>

      {loading && <div className="bal-empty">{t('Loading', '加载中')}</div>}
      {!loading && rows.length === 0 && (
        <div className="bal-empty">{t('No balances configured', '未配置余额')}</div>
      )}

      {!loading && rows.length > 0 && (
        <div className="bal-grid">
          <div className="bal-list">
            {rows.map((r) => (
              <button
                type="button"
                key={rowId(r)}
                className={`bal-item${rowId(r) === selId ? ' is-sel' : ''}${r.low ? ' is-low' : ''}`}
                onClick={() => {
                  setSelId(rowId(r));
                  setDirty(false);
                  setMsg(null);
                }}
              >
                <div className="bal-item-top">
                  <span className="bal-name">{r.name}</span>
                  <span className="bal-idx">K{r.keyIndex + 1}</span>
                </div>
                <div className="bal-item-bot">
                  <span className="bal-val">
                    {r.remaining != null
                      ? `${r.remaining}${r.unit ? ` ${r.unit}` : ''}`
                      : t('unknown', '未知')}
                  </span>
                  <span className={`bal-status${r.low ? ' is-low' : ''}${r.stale ? ' is-stale' : ''}`}>
                    {status(r)}
                  </span>
                </div>
                {r.resetAt && (
                  <div className="bal-reset">
                    {t('reset', '重置')} {new Date(r.resetAt).toLocaleString()}
                  </div>
                )}
              </button>
            ))}
          </div>

          <div className="bal-detail">
            {!selected && <div className="bal-empty">{t('Select an item', '请选择项目')}</div>}
            {selected && (
              <div className="bal-form">
                <div className="bal-form-head">
                  <strong>{selected.name}</strong>
                  <span className="bal-idx">K{selected.keyIndex + 1}</span>
                </div>

                <label className="bal-field">
                  <span>{t('Query path optional', '余额查询路径（留空则手动填写）')}</span>
                  <input
                    value={form.path}
                    placeholder="/user/balance"
                    onChange={(e) => set('path', e.target.value)}
                  />
                </label>

                {form.path.trim() ? (
                  <>
                    <label className="bal-field">
                      <span>{t('Field dot path', '余额字段路径')}</span>
                      <input
                        value={form.field}
                        placeholder="balance_infos.0.total_balance"
                        onChange={(e) => set('field', e.target.value)}
                      />
                    </label>
                    <label className="bal-field">
                      <span>{t('Reset field optional', '重置字段可选')}</span>
                      <input
                        value={form.resetField}
                        placeholder="reset_at"
                        onChange={(e) => set('resetField', e.target.value)}
                      />
                    </label>
                    <div className="bal-row">
                      <label className="bal-field">
                        <span>{t('Unit', '单位')}</span>
                        <input
                          value={form.unit}
                          placeholder="USD"
                          onChange={(e) => set('unit', e.target.value)}
                        />
                      </label>
                      <label className="bal-field">
                        <span>{t('Low balance alert', '低余额提醒阈值')}</span>
                        <input
                          value={form.threshold}
                          placeholder="10"
                          onChange={(e) => set('threshold', e.target.value)}
                        />
                      </label>
                    </div>
                    <label className="bal-check">
                      <input
                        type="checkbox"
                        checked={form.auto}
                        onChange={(e) => set('auto', e.target.checked)}
                      />
                      <span>{t('Auto check hourly', '每小时查询一次')}</span>
                    </label>
                  </>
                ) : (
                  <>
                    <div className="bal-row">
                      <label className="bal-field">
                        <span>{t('Remaining manual', '手动填写剩余额度')}</span>
                        <input
                          value={form.value}
                          placeholder="100"
                          onChange={(e) => set('value', e.target.value)}
                        />
                      </label>
                      <label className="bal-field">
                        <span>{t('Unit', '单位')}</span>
                        <input
                          value={form.unit}
                          placeholder="USD"
                          onChange={(e) => set('unit', e.target.value)}
                        />
                      </label>
                    </div>
                    <label className="bal-field">
                      <span>{t('Reset at ISO optional', '重置时间（ISO 格式，可选）')}</span>
                      <input
                        value={form.resetAt}
                        placeholder="2030-01-01T00:00:00Z"
                        onChange={(e) => set('resetAt', e.target.value)}
                      />
                    </label>
                    <label className="bal-field">
                      <span>{t('Low balance alert', '低余额提醒阈值')}</span>
                      <input
                        value={form.threshold}
                        placeholder="10"
                        onChange={(e) => set('threshold', e.target.value)}
                      />
                    </label>
                  </>
                )}

                <details className="bal-help">
                  <summary>{t('How it works', '查询方式与有效期')}</summary>
                  <p>
                    {t(
                      'Set a same origin path starting with slash to query balance using the provider key. Use dot path field. Leave path empty to enter remaining manually. Never both.',
                      '查询会使用当前密钥，向供应商同一域名和端口发送 GET 请求。用点号分隔嵌套字段。没有查询接口时，请留空路径并手动填写余额。',
                    )}
                  </p>
                  <p>
                    {t(
                      'Auto check runs hourly and is disabled for manual mode. No secrets in fields.',
                      '仅自动查询模式每小时访问一次。请勿在路径和字段中填写密钥。',
                    )}
                  </p>
                </details>

                {selected.checkedAt && (
                  <small className="muted">
                    {t('Updated ', '更新于 ')}
                    {new Date(selected.checkedAt).toLocaleString()}
                  </small>
                )}
                <small className="muted">
                  {t(
                    'A current zero balance blocks this key. Manual readings expire in 24h, queries in 2h or at reset. Clear the manual amount and save to remove.',
                    '余额为零时暂停使用此密钥。手动值 24 小时、查询值 2 小时后失效，遇重置提前失效。手动值留空保存可移除。',
                  )}
                </small>
                {msg && (
                  <div className="bal-msg" role="status">
                    {msg}
                  </div>
                )}

                <div className="bal-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={onSave}
                    disabled={busyId !== null || !dirty}
                  >
                    {t('Save', '保存')}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={onCheck}
                    disabled={busyId !== null || dirty || !form.path.trim()}
                  >
                    {t('Query now', '立即查询')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </details>
  );
}
