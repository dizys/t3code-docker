// The console's pages, in one table.
//
// The shell (page.mjs, on the server) draws the sidebar and the phone's tab
// bar from it; app.js routes, titles and heads each page with it; the view
// model offers it in the command palette; the shortcuts are its keys. A page
// is added, renamed or moved here and nowhere else.
//
// Like model.js this is a classic script with no DOM: the server and the tests
// run it under Node, and the page inlines it before model.js. Its text is in
// the page's language (client/i18n.js), and the server builds one table per
// language it draws.
const T3Routes = (() => {
  'use strict';

  // Each page: its route (the address's #hash), its title, the icon beside it
  // in the sidebar, the second key of its G shortcut (G A for Agents), the
  // sidebar group it sits in, a one-line summary for its header, and the guide
  // in docs/ that explains it.
  const PAGES = [
    { route: 'overview', title: t('Overview'), icon: 'layout-dashboard', key: 'o', group: 'home',
      summary: t('Setup progress, and anything on this server that needs you.'), doc: 'setup-page.md',
      palette: { meta: t('Setup · progress, and anything that needs you') } },
    { route: 'access', title: t('Access'), icon: 'smartphone', key: 'd', group: 'home',
      summary: t('Pair devices, and choose how they reach this server.'), doc: 'remote-access.md',
      palette: { id: 'pair', title: t('Pair a device'), meta: t('Setup · Access'), terms: ['devices', 'pairing'] } },
    { route: 'agents', title: t('Agents'), icon: 'bot', key: 'a', group: 'agents',
      summary: t('Install, sign in and update your coding agents.'), doc: 'agents.md',
      palette: { meta: t('Setup · sign in, install and update') } },
    { route: 'instructions', title: t('Instructions & skills'), icon: 'book-open', key: 'i', group: 'agents',
      summary: t('Instructions, skills and complete plugin packages for your agents.'), doc: 'context-management.md',
      palette: { id: 'context', meta: t('Setup · global AGENTS.md and skills'), terms: ['agents.md global instructions', 'context', 'skills'] } },
    { route: 'mcp', title: t('MCP servers'), icon: 'plug', key: 'm', group: 'agents',
      summary: t('Servers your agents can start or connect to.'), doc: 'mcp-servers.md',
      palette: { meta: t('Setup · shared definitions and provider configuration'), terms: ['mcp tools servers'] } },
    { route: 'gateways', title: t('Gateways'), icon: 'waypoints', key: 'w', group: 'agents',
      summary: t('Route agents through your own AI gateway. Your direct sign-ins stay as they are.'), doc: 'gateways.md',
      palette: { meta: t('Setup · custom endpoints for Claude Code, Codex, OpenCode, Pi and Grok'), terms: ['ai gateway', 'proxy', 'router', 'custom endpoint', 'base url', 'cliproxyapi', 'litellm', 'openrouter', 'trustedrouter'] } },
    { route: 'vault', title: t('Vault'), icon: 'key-round', key: 'c', group: 'agents',
      summary: t('Credentials your agents use by name. Agents can add them from chat too. Secrets stay out of chats and skills.'), doc: 'vault.md', palette: { meta: t('Setup · credentials agents use by name'), terms: ['credentials', 'ssh', 'ssh key', 'api key', 'token', 'password', 'secret', 'database', 'aws', 'kubeconfig'] } },
    { route: 'files', title: t('Files'), icon: 'folder', key: 'f', group: 'tools',
      summary: t('Your projects, your home folder and what fills the disk.'), doc: 'files.md',
      palette: { meta: t('Setup · projects, the home folder and disk use'), terms: ['upload download', 'workspace'] } },

    { route: 'toolchains', title: t('Toolchains'), icon: 'wrench', key: 't', group: 'tools',
      summary: t('Languages and tools on every agent’s path, at exact versions.'), doc: 'toolchains.md',
      palette: { meta: t('Setup · Go, Rust, Bun, Deno, uv and any mise tool') } },
    { route: 'sourcecontrol', title: t('Source control'), icon: 'git-pull-request', key: 's', group: 'tools',
      summary: t('The CLIs T3 Code uses to open pull requests.'), doc: 'source-control.md',
      palette: { meta: t('Setup · sign in to GitHub, GitLab, Forgejo, Gitea and Azure DevOps'), terms: ['codeberg', 'gh glab fj tea az'] } },
    { route: 'ports', title: t('Ports'), icon: 'ethernet-port', key: 'p', group: 'tools',
      summary: t('Give a dev server running here a public HTTPS address.'), doc: 'ports.md',
      palette: { meta: t('Setup · publish a dev server') } },
    { route: 'services', title: t('Plugins'), icon: 'puzzle', key: 'b', group: 'system',
      summary: t('Manage optional services and your own background commands.'), doc: 'services.md',
      palette: { meta: t('Setup · services, custom commands, SSH and network connectors'), terms: ['services', 'plugins', 'daemon', 'sshd', 'tailscale', 'cloudflared', 'mise services'] } },
    { route: 'updates', title: t('Updates'), icon: 'circle-arrow-up', key: 'u', group: 'system',
      summary: t('Keep T3 Code, agents and tools current.'), doc: 't3code-updates.md',
      palette: { meta: t('Setup · T3 Code, agents and tools, automatic updates'), terms: ['upgrade'] } },
    { route: 'storage', title: t('Storage'), icon: 'hard-drive', key: 'v', group: 'system',
      summary: t('Disk space, and the caches and old versions you can clear.'), doc: 'storage.md',
      palette: { meta: t('Setup · disk space, caches and old versions'), terms: ['disk', 'cache'] } },
    { route: 'server', title: t('Server'), icon: 'server', key: 'e', group: 'system',
      summary: t('T3 Code, this container and the setup console itself.'), doc: 'configuration.md',
      palette: { meta: t('Setup · T3 Code, this container and Setup itself'), terms: ['environment', 'configuration'] } },
  ];

  // Searchable subpages keep their parent navigation row and exact hash.
  const DESTINATIONS = [
    { id: 'connections', route: 'access', hash: 'access/connections', title: t('Connections'), icon: 'waypoints', meta: t('Setup · networks and service connections'), terms: ['vpn', 'tunnel', 'tailscale', 'cloudflare'] },
    { id: 'ssh', route: 'access', hash: 'access/ssh', title: t('SSH access'), icon: 'terminal', meta: t('Setup · key-only terminal and editor access'), terms: ['remote ssh', 'sshd', 'authorized keys'] },
    { id: 'service-new', route: 'services', hash: 'services/new', title: t('Add a custom service'), icon: 'server-cog', meta: t('Setup · foreground command or installed mise tool'), terms: ['background', 'daemon'] },
    { id: 'plugins', route: 'instructions', hash: 'instructions/plugins', title: t('Plugins'), icon: 'puzzle', meta: t('Setup · complete agent packages, tools and hooks'), terms: ['plugins marketplace install'] },
    { id: 'skills', route: 'instructions', hash: 'instructions/skills', title: t('Skills'), icon: 'book-open', meta: t('Setup · skill library and agent availability'), terms: ['skill library'] },
    { id: 'skill-updates', route: 'instructions', hash: 'instructions/skills/updates', title: t('Skill updates'), icon: 'circle-arrow-up', meta: t('Setup · review updates to installed skills'), terms: ['skills updates source'] },
    { id: 'files-projects', route: 'files', hash: 'files/projects', title: t('Projects'), icon: 'folder', meta: t('Setup · files in your workspace'), terms: ['project files workspace'] },
    { id: 'files-home', route: 'files', hash: 'files/home', title: t('Home folder'), icon: 'folder', meta: t('Setup · browse your home folder'), terms: ['home files'] },
    { id: 'files-trash', route: 'files', hash: 'files/trash', title: t('Trash'), icon: 'trash-2', meta: t('Setup · restore or remove deleted files'), terms: ['trash deleted files restore'] },
  ];

  // Native hosts get their search metadata from this registry too.
  const PALETTE_SETUP = { id: 'setup', route: null, title: t('Open setup'), meta: t('Agents, skills, toolchains, source control, ports, devices and updates on this server'), terms: ['setup console'], icon: 'server-cog' };

  // Sidebar groups, in order; a group without a label draws no heading. The
  // first holds the pages everyone starts from.
  const GROUPS = [
    { id: 'home', label: null },
    { id: 'agents', label: t('Agents') },
    { id: 'tools', label: t('Tools') },
    { id: 'system', label: t('System') },
  ];

  // The phone's tab bar. Every other page lives under More, which lists them
  // in the sidebar's groups.
  const TABS = [
    { route: 'overview', title: t('Overview'), icon: 'layout-dashboard' },
    { route: 'access', title: t('Access'), icon: 'smartphone' },
    { route: 'agents', title: t('Agents'), icon: 'bot' },
    { route: 'ports', title: t('Ports'), icon: 'ethernet-port' },
    { route: 'more', title: t('More'), icon: 'ellipsis' },
  ];
  const MORE = { route: 'more', title: t('More'), icon: 'ellipsis', key: null, group: null, summary: t('Everything else on this server.'), doc: null };

  // Addresses a page had before it moved, so an old bookmark or a link from an
  // older T3 Code still lands where it meant to.
  const ALIASES = { devices: 'access', context: 'instructions', environment: 'server' };

  const BY_ROUTE = new Map([...PAGES, MORE].map((page) => [page.route, page]));
  const page = (route) => BY_ROUTE.get(route) || null;
  /** The page an address names, through its aliases; null when it names none. */
  const resolve = (name) => (BY_ROUTE.has(name) ? name : ALIASES[name] || null);
  /** The tab that holds a page on a phone. */
  const destination = name => resolve(name) || (typeof name === 'string' && /^services\/[a-z][a-z0-9-]{0,47}$/.test(name) ? name : null) || DESTINATIONS.find(item => item.hash === name)?.hash || (typeof name === 'string' && /^gateways\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64 ? name : null) || (typeof name === 'string' && /^vault\/(?:new(?:\/[a-z]+(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?)?|[a-z0-9]+(?:-[a-z0-9]+)*)$/.test(name) && name.split('/').at(-1).length <= 64 ? name : null);
  const tabOf = (route) => (TABS.some((tab) => tab.route === route) ? route : 'more');
  /** Pages in their sidebar groups, each group with its label. */
  const grouped = () => GROUPS.map((group) => ({ ...group, pages: PAGES.filter((p) => p.group === group.id) }));

  /** Search metadata for native hosts; a page opts out only with palette: false. */
  const paletteEntries = () => [
    { ...PALETTE_SETUP, terms: [...PALETTE_SETUP.terms] },
    ...PAGES.filter((p) => p.palette !== false).map((p) => {
      const metadata = p.palette || {};
      const summary = p.summary.replace(/\.$/, '');
      return {
        id: metadata.id || p.route, route: p.route, title: metadata.title || p.title,
        // English lowercases the summary after the dot; other languages keep their own casing.
        meta: metadata.meta || t('Setup · {summary}', { summary: T3I18n.locale === 'en' ? summary.charAt(0).toLowerCase() + summary.slice(1) : summary }),
        terms: [...(metadata.terms || [])], icon: p.icon,
      };
    }),
    ...DESTINATIONS.map(item => ({ ...item, terms: [...item.terms] })),
  ];

  /**
   * A guide's address on GitHub, at the release this image was built from so
   * it describes what is running; a branch build or an unknown one reads main.
   */
  const REPO = 'https://github.com/dizys/t3code-docker/blob/';
  const docUrl = (doc, imageVersion) => {
    const release = /^v?(\d+\.\d+\.\d+)$/.exec(String(imageVersion || '').trim());
    return REPO + (release ? 'v' + release[1] : 'main') + '/docs/' + doc;
  };

  return { PAGES, GROUPS, TABS, ALIASES, PALETTE_SETUP, DESTINATIONS, destination, paletteEntries, page, resolve, tabOf, grouped, docUrl };
})();
