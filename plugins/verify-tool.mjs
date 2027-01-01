import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogue } from './catalogue.mjs';

const id = process.argv[2];
const plugin = catalogue().find((p) => p.id === id);
if (!plugin || !['tool', 'service'].includes(plugin.adapter)) throw Error('Choose a registered Mise tool or service');
const root = mkdtempSync(join(tmpdir(), 'plugin-check-'));
const env = {
  ...process.env,
  MISE_DATA_DIR: join(root, 'data'),
  MISE_CACHE_DIR: join(root, 'cache'),
  MISE_CONFIG_DIR: join(root, 'config'),
  MISE_STATE_DIR: join(root, 'state'),
  MISE_NO_CONFIG: '1',
};
const run = (...args) =>
  execFileSync('mise', args, { cwd: root, env, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 }).trim();
try {
  const entry = run('registry')
    .split('\n')
    .find((line) => line.split(/\s+/)[0] === id);
  if (!entry) throw Error('Not in this Mise registry: ' + id);
  console.log(entry);
  const version = run('latest', id);
  if (!/^\d+[.][\w.+-]+$/.test(version)) throw Error('No exact release found');
  console.log('Resolved', id, version);
  if (process.argv.includes('--download')) {
    run('install', id + '@' + version);
    console.log('Installed into a temporary Mise store:', run('where', id + '@' + version));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
