import { describe, expect, it, vi } from 'vitest';
import { Box } from 'lucide-react';
import { matchJumps } from '../src/components/QuickJump';

describe('quick jump', () => {
  const run = vi.fn();
  const options = [
    { key: 'slot/a', label: '北极星', detail: '槽位', icon: Box, keywords: 'polaris API slot primary', run },
    { key: 'slot/b', label: 'Studio', detail: 'Slot', icon: Box, keywords: 'studio slot vision', run },
  ];

  it('finds a slot across its user-defined name and model ID', () => {
    expect(matchJumps(options, '  北极  PRIMARY ')).toEqual([options[0]]);
    expect(matchJumps(options, 'vision stu')).toEqual([options[1]]);
    expect(matchJumps(options, 'Studio primary')).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('preserves the list order and handles literal metacharacters', () => {
    expect(matchJumps(options, ' ')).toEqual(options);
    expect(matchJumps(options, 'SLOT')).toEqual(options);
    expect(matchJumps(options, '.*')).toEqual([]);
  });
});
