import { Box, Layers } from 'lucide-react';
import { useLang } from '../i18n';

export function SlotTypePicker({ group, disabled, switchType }: {
  group: boolean; disabled: boolean; switchType: () => void;
}) {
  const zh = useLang() === 'zh';
  return <div className="slot-kind">
    <div className="segmented type-picker" role="group" aria-label={zh ? '槽位类型' : 'Slot type'}>
      <button type="button" className={group ? '' : 'on'} aria-pressed={!group} disabled={disabled}
        onClick={group ? switchType : undefined}>
        <Box size={14}/>{zh ? '单个模型' : 'Single model'}
      </button>
      <button type="button" className={group ? 'on' : ''} aria-pressed={group} disabled={disabled}
        onClick={!group ? switchType : undefined}>
        <Layers size={14}/>{zh ? '模型编排组' : 'Model group'}
      </button>
    </div>
    <small>{group
      ? (zh ? '客户端只看到一个槽位，按规则调用不同模型。' : 'One slot for the client. Rules select which models to call.')
      : (zh ? '指定一个主模型，可按需设置备援。' : 'Choose a primary model and optional fallback providers.')}</small>
  </div>;
}
