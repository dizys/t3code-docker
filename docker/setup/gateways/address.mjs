// A gateway's address: what someone typed, made into the one form every agent
// can build on. Agents disagree about the path (Claude Code adds /v1/messages,
// Codex and OpenCode want a base ending in /v1), so the stored address never
// ends in a version or an endpoint. Pure, so the sentences here are testable.

import { isIP } from 'node:net';

const MAX_URL = 2048;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// What people paste from a gateway's own docs. Removing it is always right:
// each agent adds back the path it needs.
const ENDPOINT = /\/v1(?:beta)?(?:\/(?:models|messages|responses|chat\/completions|completions))?$/i;
const BARE_ENDPOINT = /\/(?:chat\/completions|messages|responses)$/i;
// A gateway's admin pages. Left on, every test would be a keyless request to a place
// that counts those toward locking this server out.
const MANAGEMENT = /\/(?:v\d+\/management(?:\/.*)?|management\.html)$/i;

const unbracket = host => host.replace(/^\[|\]$/g, '');
// For telling hosts apart only: `localhost.` must not read as a public name. A lookup keeps
// its trailing dot, which is what stops DNS from trying the name under a search domain.
const stripBrackets = host => unbracket(host).replace(/\.+$/, '');
const ipv6 = host => isIP(host) === 6 ? new URL(`http://[${host}]/`).hostname.slice(1, -1) : null;

export function isLoopback(hostname) {
  const host = stripBrackets(String(hostname ?? '').toLowerCase());
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Link-local and cloud metadata: 169.254.169.254 answers where a gateway never should. */
export function isMetadata(hostname) {
  const host = stripBrackets(String(hostname ?? '').toLowerCase());
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  return Boolean(m) && Number(m[1]) === 169 && Number(m[2]) === 254 || ipv6(host) === 'fd00:ec2::254';
}

/** A resolved address in a metadata range. Never allowed, even with private-host consent. */
export function isMetadataIp(ip) {
  const v = stripBrackets(String(ip ?? '').toLowerCase());
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(v);
  if (m) return Number(m[1]) === 169 && Number(m[2]) === 254;
  const canonical = ipv6(v);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical ?? '');
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    return isMetadataIp([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return canonical === 'fd00:ec2::254';
}

/** A Compose service name or LAN host, `my_proxy` included: anything with no dot and no colon. */
export function isSingleLabel(hostname) {
  const host = stripBrackets(String(hostname ?? '').toLowerCase());
  return /^[^.:]+$/.test(host);
}

/** Addresses that need an explicit "Private host" tick before a key goes near them. */
export function needsPrivateConfirm(hostname) {
  const host = stripBrackets(String(hostname ?? '').toLowerCase());
  if (!host) return false;
  return isLoopback(host) || isMetadata(host) || isSingleLabel(host) || isBlockedIp(host);
}

/** A DNS answer that must never receive a key without a confirm, even for a public name. */
export function isBlockedIp(ip) {
  const v = stripBrackets(String(ip ?? '').toLowerCase());
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a === 127) return true;
    if (a === 0 && b === 0 && Number(m[3]) === 0 && Number(m[4]) === 0) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  const canonical = ipv6(v);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical ?? '');
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    return isBlockedIp([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return canonical === '::1' || canonical === '::' || /^fe[89ab][0-9a-f]:/.test(canonical ?? '') || canonical === 'fd00:ec2::254';
}

/** Addresses that stay on a machine or a private network, where plain http is ordinary. */
export function isPrivate(hostname) {
  const host = stripBrackets(String(hostname ?? '').toLowerCase());
  if (isLoopback(host) || isBlockedIp(host)) return true;
  // A single label is a Compose service name or a LAN host.
  if (isSingleLabel(host) || /\.(?:local|internal|lan|home|test|ts\.net)$/.test(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  // IPv6 unique local addresses. The colon matters: fd-proxy.example.com is a public name.
  return /^f[cd][0-9a-f]{2}:/.test(host);
}

/** The host as typed. `1234` is a single word here, and only becomes 0.0.4.210 once parsed. */
const typedHost = text => text.replace(SCHEME, '').split(/[/:?#]/)[0];

const assumedScheme = text => {
  const host = text.split(/[/:]/)[0];
  return isPrivate(host) || /:\d+(?:\/|$)/.test(text) ? 'http://' : 'https://';
};

/**
 * Read an address. Answers `{ ok, url, host, notes, insecure, loopback }`, or
 * `{ ok: false, error, code }` with a sentence for the field.
 * Loopback, 0.0.0.0, link-local/metadata and single-label names need
 * `{ allowPrivateHost: true }`, the tick of an explicit "Private host" confirm.
 */
export function parseAddress(input, options = {}) {
  const allowPrivateHost = options?.allowPrivateHost === true;
  const text = String(input ?? '').trim();
  if (!text) return { ok: false, error: 'Enter your gateway’s address.' };
  if (/["`\\]/.test(text)) return { ok: false, error: 'Remove " and \\ and ` from the address.' };
  if (text.length > MAX_URL || /[\s\0]/.test(text)) return { ok: false, error: 'Enter a single address, without spaces.' };
  let parsed;
  try { parsed = new URL(SCHEME.test(text) ? text : assumedScheme(text) + text); }
  catch { return { ok: false, error: 'That doesn’t look like an address. Try http://gateway:8317.' }; }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return { ok: false, error: 'Use an http:// or https:// address.' };
  if (parsed.username || parsed.password) return { ok: false, error: 'Put the key in the API key field, not in the address.' };
  if (parsed.search || parsed.hash) return { ok: false, error: 'Remove the part after ? or #. The key goes in the API key field.' };
  const notes = [];
  let pathname = parsed.pathname.replace(/\/+$/, '');
  const trimmed = pathname.replace(MANAGEMENT, '').replace(ENDPOINT, '').replace(BARE_ENDPOINT, '').replace(/\/+$/, '');
  if (trimmed !== pathname) {
    notes.push(`Removed ${pathname.slice(trimmed.length)}. Each agent adds the path it needs.`);
    pathname = trimmed;
  }
  const hostname = unbracket(parsed.hostname);
  if (isMetadata(hostname) || isMetadataIp(hostname)) {
    return { ok: false, code: 'metadata-host', hostname, host: parsed.host,
      error: `“${hostname}” is a cloud metadata address. A gateway can never use it.` };
  }
  if (!allowPrivateHost && (needsPrivateConfirm(hostname) || isSingleLabel(typedHost(text)))) {
    return { ok: false, code: 'private-host', hostname, host: parsed.host,
      error: `“${hostname}” looks like a private host. Confirm that you trust this address with your credentials.` };
  }
  // Codex's launch arguments are single-quoted, and URLs leave an apostrophe as it is.
  const url = parsed.origin + pathname.replaceAll("'", '%27');
  return { ok: true, url, host: parsed.host, hostname, notes,
    insecure: parsed.protocol === 'http:' && !isPrivate(parsed.hostname), loopback: isLoopback(parsed.hostname) };
}

/** The same address on another host, keeping the scheme, port and path. */
export function withHost(url, host) {
  const parsed = new URL(url);
  parsed.hostname = host;
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/** A name for a gateway nobody has named yet. */
export function suggestName(url, presetName) {
  if (presetName) return presetName;
  try {
    const { hostname } = new URL(url);
    if (isLoopback(hostname) || hostname === 'host.docker.internal') return 'Local gateway';
    const parts = hostname.split('.');
    const label = parts.length > 2 ? parts[parts.length - 2] : parts[0];
    return label.charAt(0).toUpperCase() + label.slice(1);
  } catch { return 'Gateway'; }
}
