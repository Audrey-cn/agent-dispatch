import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X, type LucideIcon } from 'lucide-react';
import { useI18n } from '../i18n';

export interface JumpItem {
  key: string;
  label: string;
  detail: string;
  icon: LucideIcon;
  keywords: string;
  run: () => void;
}

export function matchJumps(items: JumpItem[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  return items.filter(({ label, keywords }) => {
    const text = (label + ' ' + keywords).toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function QuickJump({ items, close }: { items: JumpItem[]; close: () => void }) {
  const zh = useI18n().lang === 'zh';
  const [query, search] = useState('');
  const [index, highlight] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  const resultsId = useId();
  const rows = matchJumps(items, query);
  const selected = Math.max(0, Math.min(index, rows.length - 1));
  const active = rows[selected];
  const label = zh ? '快速跳转' : 'Quick jump';
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector('input')?.focus();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    ref.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, query]);
  function choose(item: JumpItem) {
    ref.current?.close();
    close();
    item.run();
  }
  return (
    <dialog
      ref={ref}
      className="quick-jump"
      aria-label={label}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="jump-search">
        <Search size={18} />
        <input
          type="text"
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={resultsId}
          aria-activedescendant={active ? resultsId + '-' + selected : undefined}
          placeholder={zh ? '查找槽位、页面或操作' : 'Find a slot, page or action'}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            search(e.currentTarget.value);
            highlight(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !active) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              choose(active);
            }
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              highlight((selected + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length);
            }
          }}
        />
        <button className="icon-button" aria-label={zh ? '关闭' : 'Close'} onClick={close}>
          <X size={16} />
        </button>
      </div>
      <div className="jump-list" role="listbox" aria-label={label} id={resultsId}>
        {rows.map(({ icon: Icon, label, detail, key }, i) => (
          <div
            role="option"
            id={resultsId + '-' + i}
            aria-selected={i === selected}
            key={key}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(rows[i]!)}
          >
            <Icon size={17} />
            <strong>{label}</strong>
            <small>{detail}</small>
          </div>
        ))}
      </div>
      {!active && (
        <p role="status">
          {zh ? '没有匹配项，试试槽位名称或模型 ID。' : 'No results. Try a slot name or model ID.'}
        </p>
      )}
      <footer>
        <ArrowUp size={13} />
        <ArrowDown size={13} />
        {zh ? '选择' : 'Select'}
        <CornerDownLeft size={13} />
        {zh ? '打开' : 'Open'}
        <kbd>Esc</kbd>
        {zh ? '关闭' : 'Close'}
      </footer>
    </dialog>
  );
}
