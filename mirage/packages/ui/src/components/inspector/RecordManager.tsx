import { ChevronRight, ListX, Trash2 } from 'lucide-react';
import { useI18n } from '../../i18n.js';
import { Prompt } from '../Workspace';

export type RecordAction = 'live' | 'errors' | 'reset';

export function RecordManager({
  step,
  history,
  canClear,
  choose,
  confirm,
  close,
}: {
  step: 'choose' | RecordAction;
  history: boolean;
  canClear: boolean;
  choose: (action: RecordAction) => void;
  confirm: (action: RecordAction) => void;
  close: () => void;
}) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  if (step === 'choose') {
    return (
      <Prompt title={L('管理记录', 'Manage records')} close={close}>
        <div className="record-choices">
          <button type="button" disabled={!canClear} onClick={() => choose(history ? 'errors' : 'live')}>
            <ListX size={18} />
            <span>
              <strong>
                {history
                  ? L('清空异常日志…', 'Clear error log…')
                  : L('清空实时请求…', 'Clear live requests…')}
              </strong>
              <small>
                {history
                  ? L('仅删除异常日志，保留实时请求和统计。', 'Keep the live feed and statistics.')
                  : L(
                      '移除全部实时请求，保留累计统计。',
                      'Remove all live requests and keep cumulative statistics.',
                    )}
              </small>
            </span>
            <ChevronRight size={15} />
          </button>
          {!history && (
            <button type="button" className="record-reset" onClick={() => choose('reset')}>
              <Trash2 size={18} />
              <span>
                <strong>{L('清空请求并重置统计…', 'Clear and reset statistics…')}</strong>
                <small>
                  {L(
                    '清空全部实时请求和网关累计数据，保留调度任务。',
                    'Clear all live requests and gateway statistics. Keep Dispatch tasks.',
                  )}
                </small>
              </span>
              <ChevronRight size={15} />
            </button>
          )}
        </div>
      </Prompt>
    );
  }
  const messages = {
    live: {
      title: L('清空实时请求？', 'Clear live requests?'),
      detail: L(
        '将清空全部实时请求，包括筛选范围之外的记录。保留累计统计和异常日志。',
        'This clears all live requests, including those hidden by filters. Statistics and the error log will be kept.',
      ),
    },
    errors: {
      title: L('清空异常日志？', 'Clear error log?'),
      detail: L(
        '将永久删除全部异常日志，包括筛选范围之外的记录。保留实时请求和统计。',
        'This permanently deletes all error log entries, including those hidden by filters. Live requests and statistics will be kept.',
      ),
    },
    reset: {
      title: L('清空请求并重置统计？', 'Clear requests and reset statistics?'),
      detail: L(
        '将删除全部实时请求和所有时间段的累计数据，包括今日预算已用金额。保留调度任务、异常日志、单价与预算设置。此操作无法撤销。',
        'All live requests and statistics for every reporting period, including today’s spend, will be deleted. Dispatch tasks, error logs, prices and budget settings will be kept. This cannot be undone.',
      ),
    },
  };
  return (
    <Prompt title={messages[step].title} close={close}>
      <p>{messages[step].detail}</p>
      <button type="button" className="secondary-button" autoFocus onClick={close}>
        {L('取消', 'Cancel')}
      </button>
      <button
        type="button"
        className="primary-button discard"
        disabled={(step === 'errors') !== history || (step !== 'reset' && !canClear)}
        onClick={() => confirm(step)}
      >
        {step === 'reset' ? L('清空并重置', 'Clear and reset') : L('确认清空', 'Clear')}
      </button>
    </Prompt>
  );
}
