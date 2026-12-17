import { useI18n } from '../../i18n';
import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { SectionKey } from './shared';

export function CapabilityHeader({
  section, icon, title, description, status, active, changed, action, expanded, onToggle,
}: {
  section: SectionKey;
  icon: ReactNode;
  title: string;
  description: string;
  status: string;
  active?: boolean;
  changed?: boolean;
  action?: ReactNode;
  expanded: boolean;
  onToggle: (key: SectionKey) => void;
}) {
  const id = 'cap-' + section;
  const { lang } = useI18n();
  return (
    <div className="cap-accordion-head">
      <button
        id={section === 'image' ? 'image-tools' : id + '-toggle'}
        type="button"
        className="cap-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-describedby={id + '-status'}
        onClick={() => onToggle(section)}
      >
        <span className="cap-icon-box" aria-hidden="true">{icon}</span>
        <span className="cap-head-text">
          <strong>{title}</strong>
          <small>{description}</small>
        </span>
      </button>
      <span id={id + '-status'} className={'cap-status' + (active && !changed ? ' active' : '')}
        aria-live="polite">{changed ? (lang === 'zh' ? '未保存' : 'Unsaved') : status}</span>
      {action}
      <ChevronDown size={16} aria-hidden="true" className={'cap-chevron' + (expanded ? ' open' : '')} />
    </div>
  );
}
