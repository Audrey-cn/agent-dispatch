import { ChevronRight, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { ModalBackdrop } from './ModalBackdrop';
import './slot-picker.css';

export type SlotType = 'single' | 'group';

// The single diamond is the same unit in the three-part group mark.
export function SlotGlyph({ group = false, size = 24 }: { group?: boolean; size?: number }) {
  const crystal = <g stroke="currentColor" strokeWidth={group ? 2.55 : 1.65} strokeLinejoin="round" strokeLinecap="round">
    <path d="M12 2 21 7v10l-9 5-9-5V7Z" fill="currentColor" fillOpacity=".12"/>
    <path d="m3 7 9 5 9-5M12 12v10" fill="none"/>
    <path d="m3 7 9 5-9 5Z" fill="currentColor" fillOpacity=".28" stroke="none"/>
  </g>;
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    className="slot-glyph" data-slot-icon={group ? 'group' : 'single'}>
    {group ? <>
      <g transform="translate(6 -.5) scale(.5)">{crystal}</g>
      <g transform="translate(.2 11.8) scale(.5)">{crystal}</g>
      <g transform="translate(11.8 11.8) scale(.5)">{crystal}</g>
    </> : <>
      {crystal}
      <path fill="currentColor" d="m12 5.6 3.3 1.85L12 9.3 8.7 7.45Z"/>
    </>}
  </svg>;
}

export function SlotTypePicker({ choose, close }: { choose: (type: SlotType) => void; close: () => void }) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  return <ModalBackdrop close={close}>
    <div className="modal-card slot-chooser" role="dialog" aria-modal="true" onClick={event => event.stopPropagation()}>
      <div className="modal-header">
        <h3>{zh ? '新建槽位' : 'New slot'}</h3>
        <button className="icon-button" aria-label={t.modal.close} onClick={close}><X size={16}/></button>
      </div>
      <div className="modal-body">
        {(['single','group'] as const).map(type => {
          const group = type === 'group';
          return <button key={type} type="button" data-type={type} data-initial-focus={!group || undefined} onClick={() => choose(type)}>
            <span className={'route-tile' + (group ? ' tint2' : '')}><SlotGlyph group={group} size={27}/></span>
            <span><strong>{group ? (zh ? '模型编排组' : 'Model group') : (zh ? '单个模型' : 'Single model')}</strong>
              <small>{group
                ? (zh ? '由主模型处理常规请求，辅助模型按分工接手。' : 'Assign roles to auxiliary models. The primary handles other requests.')
                : (zh ? '指定一个模型处理请求，可设置故障备援。' : 'Choose one model and an optional fallback.')}</small>
            </span>
            <ChevronRight size={17}/>
          </button>;
        })}
      </div>
    </div>
  </ModalBackdrop>;
}
