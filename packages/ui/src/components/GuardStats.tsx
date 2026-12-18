import type { RecordEntry } from '../api/client';
import { useI18n } from '../i18n';

export default function GuardStats({ records }: { records: RecordEntry[] }) {
  const { lang } = useI18n();
  const L = (cn: string, en: string) => (lang === 'zh' ? cn : en);
  const ruleCount = (rules: string[]) =>
    records.reduce(
      (sum, r) => sum + r.sanitizations.reduce((a, s) => a + (rules.includes(s.rule) ? s.count || 1 : 0), 0),
      0,
    );

  const engineCards = [
    {
      title: L('等待与故障恢复', 'Timeouts and recovery'),
      desc: L(
        '优先等待当前请求。上游可能已处理时停止自动重发，避免重复执行',
        'Wait for the current request first. Stop automatic replay when the provider may have processed it.',
      ),
      hits: ruleCount(['wait_extended', 'replay_blocked', 'transient_retry', 'failover_triggered']),
    },
    {
      title: L('上游三态熔断器', 'Upstream Circuit Breaker'),
      desc: L(
        '连续故障自动冷却 30s 并 0ms 跳过坏节点，到期半开自动恢复',
        'Trips after 3 consecutive errors, skips at 0ms, and auto-recovers via half-open probe',
      ),
      hits: ruleCount(['circuit_breaker_skipped']),
    },
    {
      title: L('全协议 Prompt Caching 省流', 'Auto Prompt Caching'),
      desc: L(
        '自动为 Anthropic/MiniMax 注入 3 断点缓存，400 自动降级重试',
        'Injects 3 ephemeral cache breakpoints for Anthropic/MiniMax with automatic 400 fallback',
      ),
      hits: ruleCount(['prompt_cache_injected']),
    },
    {
      title: L('历史旧图自动瘦身', 'History Image Pruning'),
      desc: L(
        '只保留最近 N 张高清原图、折叠历史旧图 base64，不伤文本缓存',
        'Keeps the latest N images and folds older base64 turns without breaking text prefix cache',
      ),
      hits: ruleCount(['history_images_pruned']),
    },
    {
      title: L('上下文爆窗自救 & 历史折叠', 'Context Overflow Self-Rescue'),
      desc: L(
        '早期超长工具日志自动头尾折叠，遇 400/413 爆窗自动紧急压缩单节点重试或切大窗口备援',
        'Folds oversized history tool logs, emergency-compacts on 400/413 overflow, and fails over if needed',
      ),
      hits: ruleCount([
        'context_overflow_failover',
        'context_overflow_compacted',
        'history_tool_output_folded',
      ]),
    },
    {
      title: L('同厂商多 Key 配额池', 'Multi-Key Quota Pool'),
      desc: L(
        '429 临时冷却无感轮转，401/402/403 持久标红提示替换失效 Key',
        'Rotates on 429 with ephemeral cooldown and persists redacted alerts for dead 401/402/403 keys',
      ),
      hits: ruleCount(['key_rotated']),
    },
  ];

  return (
    <details className="disclosure guard-stats">
      <summary>
        {L('内核守护', 'Core protections')}
        <small>{L('已载入 ' + records.length + ' 条请求', records.length + ' loaded requests')}</small>
      </summary>
      <div className="disclosure-body">
        {engineCards.map((c) => (
          <div key={c.title} className="guard-item">
            <strong>{c.title}</strong>
            <span data-active={c.hits > 0}>
              {L(c.hits + ' 次', c.hits + (c.hits === 1 ? ' hit' : ' hits'))}
            </span>
            <small className="muted">{c.desc}</small>
          </div>
        ))}
        <small>
          {L(
            '可在「供应商 → 编辑 → 高级兼容」调整单个供应商。',
            'Tune individual providers in Providers → Edit → Compatibility.',
          )}
        </small>
      </div>
    </details>
  );
}
