import { catalogue, checkIndex, validate } from './catalogue.mjs';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
const [command, id] = process.argv.slice(2);
if (command === 'new' || command === 'service') {
  const { id: folder, ...manifest } = validate(id, {
    schema: 1,
    name: id,
    adapter: command === 'service' ? 'service' : 'tool',
    ...(command === 'service'
      ? { ports: { port: { label: 'HTTP port', default: 8080, flag: '--listen', protocol: 'http' } } }
      : {}),
    description: 'Describe what this command does.',
    tool: id,
  });
  const path = new URL('./' + folder + '/', import.meta.url);
  mkdirSync(path);
  writeFileSync(new URL('plugin.json', path), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  console.log('Edit plugins/' + id + '/plugin.json then run node plugins/author.mjs build');
} else if (['check', 'build'].includes(command)) {
  const index = { schema: 1, plugins: catalogue().sort((a, b) => (a.id < b.id ? -1 : 1)) };
  checkIndex(index);
  const bytes = JSON.stringify(index, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > 131072) throw Error('Index exceeds 128 KiB');
  const file = new URL('../docker/setup/system-plugins.v1.json', import.meta.url);
  if (command === 'build') writeFileSync(file, bytes);
  else if (readFileSync(file, 'utf8') !== bytes) throw Error('Stale index. Run node plugins/author.mjs build');
  console.log(index.plugins.length, 'plugins,', Buffer.byteLength(bytes), 'bytes');
} else throw Error('Use new <registry-id>, service <registry-id>, build or check');
