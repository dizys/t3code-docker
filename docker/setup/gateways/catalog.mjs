// What a gateway is, as data: the wire protocols, the presets the Add sheet
// offers, and the agents that can use one. The page draws from this over the
// API, so a new preset needs no client change.
//
// An agent is listed here only when a gateway can be scoped to one T3 instance
// without writing to a file that every instance of that agent reads. Anything
// else would send the person's direct sign-in through the gateway as well.

/** The variable an instance carries the key in. The key itself is never in a launch argument or a config value. */
export const GATEWAY_KEY_ENV = 'T3_GATEWAY_KEY';

/** Names an instance on its agent processes, so they can be found later. Not a secret. */
export const GATEWAY_INSTANCE_ENV = 'T3_GATEWAY_INSTANCE';

/** Agents need some token even when a local gateway takes none. */
export const NO_KEY = 'no-key-needed';

export const PROTOCOLS = Object.freeze({
  messages: Object.freeze({ id: 'messages', name: 'Anthropic Messages', short: 'Messages API', path: '/v1/messages' }),
  responses: Object.freeze({ id: 'responses', name: 'OpenAI Responses', short: 'Responses API', path: '/v1/responses' }),
  chat: Object.freeze({ id: 'chat', name: 'OpenAI Chat Completions', short: 'Chat API', path: '/v1/chat/completions' }),
});

// Only self-hosted gateways get a card: they have no public address to look up. Hosted
// providers are found by name in models.dev's list (directory.mjs), so none is listed
// here ahead of another. The two marked `listed: false` were cards once. They stay so
// gateways saved with them keep their type, and so an address is still recognized.
export const PRESETS = Object.freeze([
  Object.freeze({ id: 'cliproxyapi', name: 'CLIProxyAPI', blurb: 'Self-hosted', url: 'http://host.docker.internal:8317', keyHint: 'A value from access.api-keys in its config.', docs: 'https://help.router-for.me/', mark: 'cliproxyapi', hub: true }),
  Object.freeze({ id: 'litellm', name: 'LiteLLM', blurb: 'Self-hosted', url: 'http://host.docker.internal:4000', keyHint: 'A virtual key, or the master key.', docs: 'https://docs.litellm.ai/docs/simple_proxy', mark: 'litellm' }),
  Object.freeze({ id: 'openrouter', name: 'OpenRouter', blurb: 'Hosted', url: 'https://openrouter.ai/api', keyHint: 'Starts with sk-or-.', docs: 'https://openrouter.ai/settings/keys', mark: 'openrouter', listed: false }),
  Object.freeze({ id: 'trustedrouter', name: 'TrustedRouter', blurb: 'Hosted', url: 'https://api.trustedrouter.com', keyHint: 'Starts with sk-tr-.', docs: 'https://trustedrouter.com/console/api-keys', mark: 'trustedrouter', listed: false }),
  Object.freeze({ id: 'custom', name: 'Hosted or other', blurb: 'Search or paste', url: '', keyHint: 'Leave this empty if your gateway doesn’t ask for one.', docs: null }),
]);
export const presetOf = id => PRESETS.find(preset => preset.id === id) ?? null;

export const AGENTS = Object.freeze([
  Object.freeze({ id: 'claude', driver: 'claudeAgent', name: 'Claude Code', short: 'Claude', protocol: 'messages' }),
  Object.freeze({ id: 'codex', driver: 'codex', name: 'Codex', short: 'Codex', protocol: 'responses' }),
  Object.freeze({ id: 'opencode', driver: 'opencode', name: 'OpenCode', short: 'OpenCode', protocol: 'chat' }),
  Object.freeze({ id: 'pi', driver: 'pi', name: 'Pi', short: 'Pi', protocol: 'chat' }),
  Object.freeze({ id: 'grok', driver: 'grok', name: 'Grok Build', short: 'Grok', protocol: 'responses' }),
]);
export const agentOf = id => AGENTS.find(agent => agent.id === id) ?? null;

/** Agents without a verified scoped adapter, and the sentence that says why. */
export const UNSUPPORTED_AGENTS = Object.freeze([
  Object.freeze({ id: 'cursor', name: 'Cursor', reason: 'Cursor only talks to its own service.' }),
  Object.freeze({ id: 'muse', name: 'Muse Code', reason: 'Muse Code needs a scoped settings and model-catalog adapter, which is not implemented yet.' }),
  Object.freeze({ id: 'antigravity', name: 'Antigravity', reason: 'The Antigravity runtime used by T3 Code has no verified gateway adapter.' }),
]);

/**
 * Agents a T3 Code release no longer runs through a driver a gateway can steer.
 * T3 Code replaced its Grok ACP driver, which ran the `grok` CLI, with the Grok
 * Build SDK built into its Cursor driver (upstream #46363, first shipped in
 * Nightly 0.1.14-nightly.20261201.5530 and Stable 0.1.14). It force-disables
 * every `grok` instance from then on.
 */
export const RETIRED_AGENTS = Object.freeze([
  Object.freeze({ id: 'grok', name: 'Grok Build', since: '0.1.14-nightly.20261201.5530', reason: 'This T3 Code runs Grok Build through its built-in SDK, which only talks to its own service.' }),
]);
/** Ids retired in this T3 Code version. An unknown version retires nothing. */
export const retiredAgentIds = (version, compareVersions) => {
  if (typeof version !== 'string' || !version || typeof compareVersions !== 'function') return [];
  return RETIRED_AGENTS.filter(entry => { try { return compareVersions(version, entry.since) >= 0; } catch { return false; } }).map(entry => entry.id);
};

/** Colours for a gateway's instances in T3 Code's model picker. Picked once, then kept. */
export const ACCENTS = Object.freeze(['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6']);
