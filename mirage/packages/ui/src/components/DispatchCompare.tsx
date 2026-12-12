import { useEffect, useState } from 'react';
import { ArrowRight, Columns3 } from 'lucide-react';
import type { DispatchAPI, DispatchRoute, DispatchTask } from '../api/client';
import { executorName, reasonText, stateName, taskState, type Executor } from '../dispatch';
import { useLang } from '../i18n';
import { CheckBadge, type Check } from './DispatchChecks';
import { Prompt } from './Workspace';

export type Receipt = { route: DispatchRoute; id?: string; executor?: Executor };

export async function fetchComparison(api: Pick<DispatchAPI, 'get'>, rows: Receipt[]) {
  return Promise.all(rows.map(async ({ id }) => {
    if (!id) return;
    try {
      const task = await api.get(id);
      return task.id === id ? task : undefined;
    } catch { return; }
  }));
}

export function CompareResults({ api, rows, check, close, inspect }: {
  api: DispatchAPI; rows: Receipt[]; check?: Check;
  close: () => void; inspect: (task: DispatchTask) => void;
}) {
  const zh = useLang() === 'zh';
  const [tasks, setTasks] = useState<(DispatchTask | undefined)[]>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const key = ++revision;
      const updated = await fetchComparison(api, rows);
      if (key === revision) setTasks(updated);
    };
    void refresh();
    const unsubscribe = api.onChange?.(() => void refresh());
    return () => { revision++; unsubscribe?.(); };
  }, [api, rows, retry]);
  return <Prompt title={zh ? '比选交付结果' : 'Compare results'} close={close}>
    <div data-dispatch="comparison" className="dispatch-comparison">
      <div className="dispatch-comparison-bar">
        <Columns3 size={16}/>
        <p>{zh ? '逐份核对产物。验收或驳回只影响选中的任务。'
          : 'Inspect each output. A review decision only applies to the selected task.'}</p>
        <button className="text-button" onClick={() => setRetry(n => n + 1)}>{zh ? '刷新' : 'Refresh'}</button>
      </div>
      <div className="dispatch-comparison-grid" data-count={rows.length}>
        {rows.map(({ route, id, executor }, i) => {
          const task = tasks?.[i];
          const reason = task && reasonText(task, zh ? 'zh' : 'en');
          return <article data-compare-id={id} key={route.id}>
            <header>
              <strong>{route.slot}</strong>
              {task && <span className="dispatch-state" data-state={taskState(task)}>{stateName(task, zh ? 'zh' : 'en')}</span>}
            </header>
            <small>{executorName(executor, zh ? 'zh' : 'en')} · {route.provider} · {route.model}</small>
            {task && <small>{zh ? '输入 / 输出' : 'In / out'} · {task.inputTokens ?? '—'} / {task.outputTokens ?? '—'} tokens</small>}
            {task && check && task.artifact !== undefined && <CheckBadge task={task} check={check}/>}
            {task?.artifact !== undefined && <pre tabIndex={0}>{task.artifact}</pre>}
            {reason && <p className={task?.reason === 'model_mismatch' ? 'dispatch-warning' : undefined}>{reason}</p>}
            {!task && <p role="status">{!id ? zh ? '未收到回执，未自动重发。' : 'No receipt. Nothing was resent.'
              : !tasks ? zh ? '正在读取…' : 'Loading…' : zh ? '无法读取此任务，请刷新核对。' : 'Could not read this task. Refresh to check.'}</p>}
            <button className="secondary-button" disabled={!task} data-dispatch="inspect-result"
              onClick={() => { if (task) { close(); inspect(task); } }}>
              {task?.state === 'review' ? zh ? '查看并验收' : 'Open for review' : zh ? '查看详情' : 'View details'} <ArrowRight size={14}/>
            </button>
          </article>;
        })}
      </div>
    </div>
  </Prompt>;
}
