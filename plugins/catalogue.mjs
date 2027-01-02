import { readdirSync, readFileSync } from 'node:fs';
import { validate } from '../docker/setup/system-plugins.mjs';
export { validate, checkIndex } from '../docker/setup/system-plugins.mjs';
export function catalogue() {
  return readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) =>
      validate(d.name, JSON.parse(readFileSync(new URL('./' + d.name + '/plugin.json', import.meta.url), 'utf8'))),
    );
}
