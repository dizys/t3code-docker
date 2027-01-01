import { catalogue } from '../../plugins/catalogue.mjs';
import { githubSource } from '../../docker/setup/system-plugins.mjs';

export function preview(args) {
  const pin = args.indexOf('--github');
  const source = pin < 0 ? catalogue : githubSource(args[pin + 1]);
  const packages = new Map();
  const versions = new Map([
    ['mailpit', '1.35.1'],
    ['watchexec', '2.10.0'],
    ['just', '1.60.0'],
    ['lazygit', '0.69.0'],
  ]);
  let pending;
  const status = (snapshot) => {
    if (pending) {
      const { id } = pending;
      const state = pending.started ? 'ok' : 'running';
      snapshot.operations = { ...snapshot.operations, ['package:' + id]: { state, kind: 'install' } };
      if (pending.started) {
        packages.set(id, pending.tool);
        pending = null;
      } else pending.started = true;
    }
    snapshot.packages = [...(snapshot.packages || []), ...packages.values()];
    return snapshot;
  };
  const respond = async (url, input) => {
    const path = url.pathname.replace(/^\/__setup/, '');
    if (path === '/system-plugins') {
      try {
        return { body: { plugins: await source(), source: pin < 0 ? 'Local preview' : 'GitHub' } };
      } catch (error) {
        console.warn(error.message);
        return { status: 503, body: { error: 'Could not load the plugin catalogue.' } };
      }
    }
    if (path === '/services/inventory' && packages.has('mailpit'))
      return {
        body: {
          tools: [
            { tool: 'mailpit', version: versions.get('mailpit') },
            { tool: 'python', version: '3.14.0' },
            { tool: 'node', version: '24.13.0' },
          ],
        },
      };
    if (!path.startsWith('/packages/')) return;
    const id = url.searchParams.get('id') || input?.id;
    const version = versions.get(id) || '1.0.0';
    if (path.endsWith('/registry')) return { body: { tools: [] } };
    if (path.endsWith('/info')) return { body: { backend: 'Preview only · ' + id, security: [] } };
    if (path.endsWith('/versions')) return { body: { latest: version, releases: [{ version }] } };
    if (path.endsWith('/install')) {
      const tool = { id, name: id, version, installed: true, configured: true, managedVersions: [version] };
      if (id === 'mailpit') {
        pending = { id, tool };
        return { status: 202, body: { ok: true } };
      }
      packages.set(id, tool);
    } else if (path.endsWith('/uninstall')) packages.delete(id);
    else return;
    return { body: { ok: true, message: 'Preview inventory updated. No software downloaded.' } };
  };
  return { respond, status };
}
