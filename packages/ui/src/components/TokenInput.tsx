import { useState } from 'react';
import { parseTokenShorthand } from '../orchestration';

export function TokenInput({ value, output, invalid, change }: {
  value: number;
  output?: boolean;
  invalid?: boolean;
  change: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return <input
    data-context-tokens={output ? undefined : ''}
    data-max-tokens={output ? undefined : ''}
    data-max-output-tokens={output ? '' : undefined}
    type="text" inputMode="numeric" placeholder={output ? '8k / 8192' : '128k / 131072'}
    aria-invalid={invalid}
    value={draft ?? (value || '')}
    onChange={event => {
      setDraft(event.target.value);
      change(parseTokenShorthand(event.target.value) ?? 0);
    }}
    onBlur={() => setDraft(undefined)}
  />;
}
