import { readFileSync } from 'node:fs';

const adapters = {
  managed: ['openssh', 'tailscale', 'cloudflared'],
  preview: ['http-preview'],
  service: [],
  tool: [],
};
export function validate(id, value) {
  const bad = () => {
    throw new Error('Invalid plugin manifest: ' + id);
  };
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,36}$/.test(id) || !value || value.schema !== 1) bad();
  const { name, description, adapter, tool } = value;
  if (typeof adapter !== 'string' || !Object.hasOwn(adapters, adapter)) bad();
  if (!name || !description || [name, description].some((s) => typeof s !== 'string' || !s.trim() || s.includes('\0') || s.length > 160))
    bad();
  if (['service', 'preview'].includes(adapter) && name.length > 100) bad();
  if (Object.keys(value).some((k) => !['schema', 'name', 'description', 'adapter', 'tool', 'ports'].includes(k))) bad();
  if (adapter === 'tool' || adapter === 'service') {
    if (
      tool !== id ||
      id === 'playwright' ||
      (id === 'mailpit' && adapter !== 'service') ||
      Object.values(adapters).flat().includes(id)
    )
      bad();
  } else if (!adapters[adapter].includes(id) || tool !== undefined) bad();
  const service = adapter === 'service';
  const keys = Object.keys(value.ports ?? {});
  if (service) {
    if (!keys.length || keys.length > 8 || !keys.includes('port')) bad();
  } else if (adapter === 'preview') {
    if (keys.length !== 1 || keys[0] !== 'port') bad();
  } else if (value.ports !== undefined) bad();
  const flags = new Set();
  const defaults = new Set();
  for (const key of keys) {
    const field = value.ports[key];
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(key) || ['cwd', 'version', 'enabled', 'constructor'].includes(key)) bad();
    const fields = service ? ['label', 'default', 'flag', 'protocol'] : ['label', 'default'];
    if (!field || Object.keys(field).some((k) => !fields.includes(k))) bad();
    if (service) {
      if (typeof field.flag !== 'string' || !/^--[a-z][a-z0-9-]{0,40}$/.test(field.flag) || flags.has(field.flag))
        bad();
      if (!['http', 'tcp'].includes(field.protocol)) bad();
      flags.add(field.flag);
    }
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
export function checkIndex(data, { tolerateInvalid = false } = {}) {
  if (data?.schema !== 1 || !Array.isArray(data.plugins) || !data.plugins.length || data.plugins.length > 128)
    throw Error('Invalid index');
  const ids = new Set(),
    plugins = [];
  for (const entry of data.plugins) {
    try {
      const { id, ...value } = entry;
      if (ids.has(id)) throw Error('Duplicate plugin ID');
      plugins.push(validate(id, value));
      ids.add(id);
    } catch (error) {
      if (!tolerateInvalid) throw error;
    }
  }
  if (!plugins.length) throw Error('No compatible plugins');
  return plugins;
}
export function githubSource(pin, request = fetch) {
  const match = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)@([0-9a-f]{40})$/.exec(pin);
  if (!match) throw Error('Expected owner/repository@40-character-commit');
  const [, owner, repo, sha] = match;
  return loadIndex(owner, repo, sha, request);
}

function loadIndex(owner, repo, sha, request = fetch) {
  let cached,
    expires = 0;
  const read = async () => {
    const response = await request(
      `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/docker/setup/system-plugins.v1.json`,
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
    return checkIndex(JSON.parse(Buffer.concat(buffers).toString()), { tolerateInvalid: true });
  };
  return () => {
    if (!cached || Date.now() >= expires) {
      expires = sha === 'main' ? Date.now() + 3600000 : Infinity;
      cached = read().catch((error) => {
        cached = undefined;
        throw error;
      });
    }
    return cached;
  };
}

export function createPluginCatalogue({ pin, imageVersion, request, readBundle = readFileSync } = {}) {
  let bundled = [];
  try {
    const text = readBundle(new URL('./system-plugins.v1.json', import.meta.url), 'utf8');
    bundled = checkIndex(JSON.parse(text), { tolerateInvalid: true });
  } catch {
    console.warn('[setup] Bundled plugin catalogue unavailable');
  }
  const local = !pin && (!imageVersion || imageVersion === 'dev');
  let remote,
    retryAt = 0;
  return async () => {
    if (local) return { plugins: bundled, source: 'image' };
    if (Date.now() >= retryAt) {
      try {
        remote ??= pin ? githubSource(pin, request) : loadIndex('dizys', 't3code-docker', 'main', request);
        const entries = await remote();
        // Keep the image's recipes for existing IDs, including installed services.
        const merged = new Map(bundled.map((p) => [p.id, p]));
        for (const p of entries) if (!merged.has(p.id)) merged.set(p.id, p);
        return { plugins: [...merged.values()], source: 'github' };
      } catch {
        retryAt = Date.now() + 60000;
      }
    }
    return { plugins: bundled, source: 'fallback' };
  };
}
