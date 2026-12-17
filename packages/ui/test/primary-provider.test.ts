import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Slot, Upstream } from '../src/api/client';
import { PrimaryProvider } from '../src/components/PrimaryProvider';

const source = { id: 'a', name: 'Alpha', enabled: true, defaultModel: 'pro', enabledModels: ['pro', 'flash'] };
const second = { id: 'b', name: 'Beta', enabled: true, defaultModel: 'flash', enabledModels: ['pro', 'flash'] };
const current = { upstreamId: 'a', model: 'pro' };
const backup = { upstreamId: 'b', model: 'reserve' };
for (const tray of [false, true]) {
  const view = (upstreams: Partial<Upstream>[], targets = [current]) => renderToStaticMarkup(h(PrimaryProvider, {
    slot: { slotId: 's', displayName: 'Demo', targets } as Slot, upstreams: upstreams as Upstream[],
    choose: vi.fn(), zh: true, tray, disabled: false,
  }));
  const where = tray ? 'tray' : 'deck';
  it(where + ' omits the picker when there is no eligible alternative', () => {
    const html = view([source, second, { ...source, id: 'c', enabled: false }]);
    expect(html).toContain('data-primary-static');
    expect(html).toContain('Alpha · pro');
    expect(html).not.toMatch(/<select|下次请求生效|Beta/);
  });
  it(where + ' offers a same-default provider and prioritizes an explicit binding once', () => {
    const match = { ...second, defaultModel: 'pro' };
    expect(view([source, match])).toContain('Beta · pro');
    const html = view([source, match], [current, backup, { ...backup, model: 'another' }]);
    expect(html.match(/<option/g)).toHaveLength(2);
    expect(html).toContain('Beta · reserve');
    expect(html).not.toContain('Beta · pro');
  });
  it(where + ' retains a disabled current target while allowing recovery', () => {
    const html = view([second], [current, backup]);
    expect(html).toContain('供应商不可用');
    expect(html).toContain('Beta · reserve');
    expect(html).toContain('disabled=""');
    expect(view([], [])).not.toContain('<select');
  });
}
