#!/usr/bin/env node
// The real console with disposable test data and no production API. Useful for native
// browser review without installing seven agents or authorizing any writes.
// node scripts/console-preview.mjs [--port 23785]
import http from 'node:http';
import { createServicesFixtures } from './lib/services-fixtures.mjs';
import { preview } from './lib/system-plugin-fixtures.mjs';
const plugins = preview(process.argv);
const services = await createServicesFixtures();
import { createRequire } from 'node:module';
import { loadAssets, renderConsole, contentSecurityPolicy } from '../docker/setup/page.mjs';
import { requestLocale } from '../docker/setup/i18n.mjs';
const require = createRequire(import.meta.url);
const { statusFor, portsFor, fixture } = require('./lib/console-fixtures.cjs');
const { createSkillsFixtures } = require('./lib/skills-fixtures.cjs');
const { createStorageFixtures } = require('./lib/storage-fixtures.cjs');
const { createMcpFixtures } = require('./lib/mcp-fixtures.cjs');
const { createFilesFixtures } = require('./lib/files-fixtures.cjs');
const { createCredentialsFixtures } = require('./lib/credentials-fixtures.cjs');
const { createGatewaysFixtures } = require('./lib/gateways-fixtures.cjs');
const credentials = createCredentialsFixtures();
const gatewayScenario = process.env.T3_GATEWAY_SCENARIO || 'set-up';
const gateways = createGatewaysFixtures({ scenario: gatewayScenario });
const previewStatus = () => {
  const status = statusFor('skills');
  if (gatewayScenario === 'pi-error') for (const agent of status.harnesses) {
    if (agent.id === 'pi') agent.installed = true;
    if (agent.id === 'grok') agent.installed = false;
  }
  return plugins.status(status);
};
const files = createFilesFixtures();
const mcp = createMcpFixtures();
const api = createSkillsFixtures();
const storage = createStorageFixtures();
const portArg = process.argv[process.argv.indexOf('--port') + 1];
const port = portArg === '0' ? 0 : Number(portArg) || 23785;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__console-screens-host') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end('<!doctype html><style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style><iframe src="/__setup/?embed=t3&host=tab&layout=wide&theme=dark#gateways"></iframe>');
    return;
  }
  if (url.pathname === '/.well-known/t3/environment') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ environmentId: 'fixture-preview', serverVersion: 'fixture', label: 'Fixture preview' })); return; }
  if (url.pathname === '/__setup/' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'content-security-policy': contentSecurityPolicy('fixture') });
    // Match both real Setup entry points, including direct-port image smoke tests.
    res.end(renderConsole({ assets: loadAssets(), nonce: 'fixture', mount: url.pathname === '/' ? '' : '/__setup', embed: url.searchParams.get('embed') === 't3', host: url.searchParams.get('host'), layout: url.searchParams.get('layout'), locale: requestLocale(req) }));
    return;
  }
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { chunks.push(chunk); bytes += chunk.length; if (bytes > (url.pathname.endsWith('/files/upload/chunk')?8*1024*1024+65536:url.pathname.endsWith('/files/write')?5*1024*1024+65536:150000)) { res.writeHead(413); res.end(); return; } }
  let input;
  try { input = url.pathname.endsWith('/files/upload/chunk')?Buffer.concat(chunks):chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}; }
  catch { res.writeHead(400); res.end(); return; }
  const result = await plugins.respond(url,input) || await services.respond(req.method, url, input) || await credentials.respond(req.method, url, input) || await gateways.respond(req.method, url, input) || await files.respond(req.method, url, input) || await mcp.respond(req.method, url, input) || storage.respond(req.method, url, input) || api.respond(req.method, url, input) || (url.pathname.endsWith('/status') ? { body: { ...previewStatus(), credentials: credentials.status(), storage: storage.status(), context: { ...statusFor('skills').context, mcp: mcp.status() } } }
    : url.pathname.endsWith('/ports') ? { body: portsFor('ready') }
      : url.pathname.endsWith('/providers') ? { body: fixture(url.searchParams.get('agent') === 'pi' ? 'pi-providers.json' : 'providers.json') }
        : { status: 404, body: { ok: false, error: 'This is a read-only fixture preview. No live API is connected.' } });
  if (result.body?.etag && req.headers['if-none-match'] === result.body.etag) { res.writeHead(304, { ETag: result.body.etag }); res.end(); return; }
  res.writeHead(result.status || 200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...result.headers });
  res.end(result.raw || JSON.stringify(result.body));
}).listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/__setup/`;
  if (process.send) process.send(url);
  else console.log(`Fixture console: ${url}#instructions/skills (all writes use disposable test state)`);
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  server.close(); server.closeAllConnections();
  await services.close();
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
process.on('disconnect', () => void stop());
