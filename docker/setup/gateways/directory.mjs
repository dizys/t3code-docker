// Hosted providers for the Add gateway search. The names and addresses are
// models.dev's, the catalog OpenCode reads, so nothing here picks, ranks or
// vouches for a company. A provider that wants to be found adds itself there.
//
// A key goes to whatever address is chosen, so only a public https one is ever
// filled in, and only in the shape agents build on: a bare host or one ending
// in /v1. The rest stay findable, with their docs to copy an address from.

import { isIP } from 'node:net';
import { isPrivate, parseAddress } from './address.mjs';

/** The length a gateway's name may have, since a provider's name becomes one. */
const MAX_NAME = 40;
const MAX_URL = 2048;

const publicHttps = value => {
  if (typeof value !== 'string' || value.length > MAX_URL || /[\s${}]/.test(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    // A company is found at a name. A bare IP has no place here, however it's written.
    return url.protocol === 'https:' && !url.username && !url.password && !isIP(host) && !isPrivate(host) ? url : null;
  } catch { return null; }
};

/** What the shared provider cache keeps of one models.dev entry. */
export const catalogEntry = (id, provider) => ({
  id,
  name: typeof provider?.name === 'string' && provider.name ? provider.name : id,
  api: typeof provider?.api === 'string' ? provider.api : null,
  doc: typeof provider?.doc === 'string' ? provider.doc : null,
});

/** An address every agent can build on, or null when this one isn't. */
export function hostedAddress(api) {
  const url = publicHttps(api);
  if (!url || !/^(?:.*\/v1)?$/i.test(url.pathname.replace(/\/+$/, ''))) return null;
  const parsed = parseAddress(api);
  return parsed.ok ? parsed.url : null;
}

/**
 * What the page searches. `loaded` is false until a list with addresses is in:
 * the bundled fallback and a cache from an older image only have names.
 */
export function providerDirectory({ list = [], refreshing = false } = {}) {
  const loaded = list.some(entry => entry && Object.hasOwn(entry, 'api'));
  const providers = !loaded ? [] : list.flatMap(entry => {
    const name = String(entry.name ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_NAME).trim();
    return name ? [{ id: String(entry.id), name, url: hostedAddress(entry.api), doc: publicHttps(entry.doc)?.href ?? null }] : [];
  });
  return { ok: true, loaded, refreshing: Boolean(refreshing), providers };
}
