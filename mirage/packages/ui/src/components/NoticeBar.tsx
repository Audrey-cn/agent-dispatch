import { Children, isValidElement, useState, type ReactElement, type ReactNode } from 'react';
import { ChevronRight, CircleAlert, ArrowDownCircle, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';

// The caller orders active notices by urgency. A new leading issue takes
// precedence over a previous manual selection, without discarding other work.
export function NoticeBar({ children }: { children: ReactNode }) {
  const items = Children.toArray(children).filter(isValidElement);
  if (!items.length) return null;
  const signature = items.map((item) => item.key).join('|');
  return <ActiveNotice key={signature} items={items} />;
}

function ActiveNotice({ items }: { items: ReactElement[] }) {
  const { lang } = useI18n();
  const [index, setIndex] = useState(0);
  const current = items[index]!;
  const kind = (current.props as { 'data-kind'?: string })['data-kind'];
  const Icon = kind === 'restart' ? RefreshCw : kind === 'update' ? ArrowDownCircle : CircleAlert;
  const next = lang === 'zh' ? '下一条提醒' : 'Next notice';
  return (
    <div className="notice-bar" data-kind={kind} data-count={items.length}>
      <Icon size={16} aria-hidden="true" />
      {current}
      {items.length > 1 && (
        <button
          className="notice-next"
          aria-label={next}
          title={next}
          onClick={() => setIndex((index + 1) % items.length)}
        >
          {index + 1} / {items.length}
          <ChevronRight size={14} />
        </button>
      )}
    </div>
  );
}
