import { readFileSync } from 'node:fs';

const adapters = {
  managed: ['openssh', 'tailscale', 'cloudflared'],
  preview: ['http-preview'],
  smtp: ['mailpit'],
  tool: [],
};
export function validate(id, value) {
  const bad = () => {
    throw new Error('Invalid plugin manifest: ' + id);
  };
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,36}$/.test(id) || !value || value.schema !== 1) bad();
  const { name, description, adapter, tool } = value;
  if (typeof adapter !== 'string' || !Object.hasOwn(adapters, adapter)) bad();
  if (!name || !description || [name, description].some((s) => typeof s !== 'string' || !s.trim() || s.length > 160))
    bad();
  if (Object.keys(value).some((k) => !['schema', 'name', 'description', 'adapter', 'tool', 'ports'].includes(k))) bad();
  if (adapter === 'tool') {
    if (tool !== id || Object.values(adapters).flat().includes(id)) bad();
  } else if (!adapters[adapter].includes(id) || tool !== undefined) bad();
  const keys = adapter === 'smtp' ? ['port', 'smtp'] : adapter === 'preview' ? ['port'] : [];
  if (!keys.length && value.ports !== undefined) bad();
  if (Object.keys(value.ports ?? {}).length !== keys.length) bad();
  const defaults = new Set();
  for (const key of keys) {
    const field = value.ports[key];
    if (!field || Object.keys(field).some((k) => !['label', 'default'].includes(k))) bad();
    if (typeof field.label !== 'string' || !field.label.trim() || field.label.length > 60) bad();
    if (
      !Number.isInteger(field.default) ||
      field.default < 1024 ||
      field.default > 65535 ||
      defaults.has(field.default)
    )
      bad();
    defaults.add(field.default);
  }
  return { id, ...value };
}
export function checkIndex(data) {
  if (data?.schema !== 1 || !Array.isArray(data.plugins) || !data.plugins.length || data.plugins.length > 128)
    throw Error('Invalid index');
  const ids = new Set();
  return data.plugins.map(({ id, ...value }) => {
    if (typeof id !== 'string' || ids.has(id)) throw Error('Invalid or duplicate ID');
    ids.add(id);
    return validate(id, value);
  });
}
export function githubSource(pin, request = fetch) {
  const match = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)@([0-9a-f]{40})$/.exec(pin);
  if (!match) throw Error('Expected owner/repository@40-character-commit');
  const [, owner, repo, sha] = match;
  return loadIndex(owner, repo, sha, request);
}

function loadIndex(owner, repo, sha, request = fetch) {
  let cached;
  const read = async () => {
    const response = await request(
      `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/docker/setup/system-plugins.json`,
      { redirect: 'error', signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) throw Error('GitHub returned HTTP ' + response.status);
    let size = 0;
    const buffers = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 131072) throw Error('Index exceeds 128 KiB');
      buffers.push(chunk);
    }
    return checkIndex(JSON.parse(Buffer.concat(buffers).toString()));
  };
  return () =>
    (cached ??= read().catch((error) => {
      cached = undefined;
      throw error;
    }));
}

export function createPluginCatalogue({ pin, imageVersion, request } = {}) {
  const bundled = checkIndex(JSON.parse(readFileSync(new URL('./system-plugins.json', import.meta.url), 'utf8')));
  const revision = imageVersion?.match(/@([0-9a-f]{40})$/)?.[1];
  const ref = revision || imageVersion?.match(/^v[0-9]+\.[0-9]+\.[0-9]+$/)?.[0];
  let remote,
    retryAt = 0;
  return async () => {
    if (!pin && !ref) return { plugins: bundled, source: 'image' };
    if (Date.now() >= retryAt) {
      try {
        remote ??= pin ? githubSource(pin, request) : loadIndex('dizys', 't3code-docker', ref, request);
        const plugins = await remote();
        return { plugins, source: 'github' };
      } catch {
        retryAt = Date.now() + 60000;
      }
    }
    return { plugins: bundled, source: 'fallback' };
  };
}
