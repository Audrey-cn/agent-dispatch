import { readFileSync } from 'node:fs';
const [entry, ...history] = JSON.parse(
  readFileSync(new URL('../packages/ui/src/releases.json', import.meta.url), 'utf8'),
);
const previous = history.find(item => !item.localOnly);
const tag = process.argv[2];
if (
  !entry ||
  entry.localOnly ||
  !previous ||
  'v' + entry.version !== tag ||
  !entry.zh.length ||
  entry.en.length !== entry.zh.length
)
  throw Error('Add bilingual release highlights for ' + tag + ' to packages/ui/src/releases.json');
for (const [heading, lines] of [
  ['Dispatch ' + tag, entry.zh],
  ['English', entry.en],
]) {
  console.log('## ' + heading + '\n');
  for (const line of lines) console.log('- ' + line);
  console.log();
}
console.log('[升级与恢复 · Migration and recovery](https://github.com/Audrey-cn/agent-dispatch/blob/' + tag + '/docs/upgrade.md)\n');
console.log(
  'macOS (Apple silicon / Intel) · Windows x64 (installer / portable) · Linux x64 (AppImage / DEB).',
);
console.log(
  'SHA-256 checksums are included. macOS 构建未经 Apple 公证。The macOS builds are not notarized.\n',
);
console.log(
  '[完整变更 · Full changelog](https://github.com/Audrey-cn/agent-dispatch/compare/v' +
    previous.version +
    '...' +
    tag +
    ')',
);
