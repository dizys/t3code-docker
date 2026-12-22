const T3ServiceModel = (() => {
  'use strict';
  const STATES = {
    running: [tc('status', 'Running'), 'ok'], ready: [t('Locally ready'), 'ok'], starting: [tc('status', 'Starting'), 'info'], restarting: [tc('status', 'Restarting'), 'info'], uninstalled: [tc('status', 'Uninstalled'), 'muted'],
    unhealthy: [tc('status', 'Unhealthy'), 'warn'], failed: [tc('status', 'Failed'), 'danger'], exited: [tc('status', 'Exited'), 'muted'], stopped: [t('Stopped for now'), 'muted'], disabled: [tc('status', 'Disabled'), 'muted'],
    'tool-unavailable': [t('Tool unavailable'), 'warn'], unavailable: [t('Status unavailable'), 'warn'], unknown: [t('Not checked'), 'muted'],
  };
  const state = row => {
    const value = row?.observation?.state || 'unknown', network = row?.observation?.networking;
    let pair = value === 'uninstalled' && !row.removal?.softwareRemoved ? [t('Software cached'), 'muted'] : STATES[value] || STATES.unknown;
    if (!row?.observation?.lastKnown) {
      if (['error', 'blocked'].includes(network?.state)) pair = [t('Networking needs attention'), 'warn'];
      else if (row?.config?.networkMode === 'kernel' && ['running', 'ready'].includes(value)) pair = ({ ready: network?.dns === 'ready' ? [t('Network ready'), 'ok'] : [t('Connected · IP access'), 'info'], 'needs-login': [t('Sign-in needed'), 'warn'], 'needs-approval': [t('Approval needed'), 'warn'], connecting: [tc('status', 'Connecting'), 'info'] })[network?.state] || [t('Networking not checked'), 'muted'];
    }
    return { value, label: pair[0], tone: pair[1], busy: ['starting', 'restarting'].includes(value) || network?.state === 'connecting' };
  };
  const attention = row => ['unhealthy', 'failed', 'tool-unavailable', 'unavailable'].includes(state(row).value) || ['error', 'blocked', 'needs-login', 'needs-approval'].includes(row?.observation?.networking?.state);
  const networking = row => {
    const observed = row.observation?.networking;
    if (row.id !== 'tailscale' || row.domain !== 'system') return null;
    if (row.observation?.lastKnown) return { label: t('Networking status unavailable'), message: t('Refresh Services before relying on last-known networking state.') };
    if ((row.config.networkMode || 'userspace') === 'userspace' && observed?.state !== 'error') return { label: t('Published routes only'), message: observed?.message || t('Ordinary programs use deployment networking.') };
    const labels = { ready: observed?.dns === 'ready' ? t('Full networking · MagicDNS verified') : t('Full networking · MagicDNS off'), 'needs-login': t('Full networking · Sign-in needed'), 'needs-approval': t('Full networking · Approval needed'), connecting: t('Full networking · Connecting'), inactive: t('Full networking · Stopped'), blocked: t('Full networking · Deployment change needed'), error: t('Networking needs attention') };
    return { label: labels[observed?.state] || t('Full networking · Not checked'), message: observed?.message || t('Networking readiness has not been checked yet.') };
  };
  // Only full networking can offer an exit node; published-routes mode has no row.
  const exitNode = row => {
    if (row.id !== 'tailscale' || row.domain !== 'system' || row.config?.networkMode !== 'kernel') return null;
    if (row.config.exitNode !== true) return { state: 'off', label: t('Off') };
    const observed = row.observation?.lastKnown ? null : row.observation?.networking?.exitNode;
    return ({ offered: { state: 'offered', label: t('Offered to your tailnet') }, 'needs-approval': { state: 'needs-approval', label: t('Approve it in the Tailscale admin console') }, blocked: { state: 'blocked', label: t('Not offered: IPv4 forwarding is off') } })[observed?.state] || { state: 'unknown', label: t('Not checked') };
  };
  const command = row => !row.config.mode ? row.config.name || row.id : row.config.mode === 'script' ? t('{shell} · shell script', { shell: row.config.shell }) : [row.config.executable, ...(row.config.argv || [])].map(value => /^[\w./:@+-]+$/.test(value) ? value : JSON.stringify(value)).join(' ');
  const matches = (row, query) => [row.config.name, row.id, command(row), ...(row.config.tools || []).map(item => item.tool + '@' + item.version)].join(' ').toLowerCase().includes(query.toLowerCase());
  const terminal = operation => ['succeeded', 'failed', 'rolled-back', 'cancelled'].includes(operation?.state);
  const operationLabel = operation => ({ committed: t('Queued'), 'network-control': t('Updating connector'), 'waiting-for-connector': t('Waiting for connector'), preflight: t('Checking prerequisites'), stage: t('Downloading and verifying'), configure: t('Saving configuration'), activate: t('Starting and checking'), restore: t('Restoring previous configuration'), stopping: t('Stopping'), 'removing-software': t('Removing software'), succeeded: t('Completed'), failed: t('Needs attention'), 'rolled-back': t('Previous configuration restored') })[operation?.phase] || t('Working');
  const key = row => row.domain + ':' + row.id;
  const LIFECYCLE = {
    start: { label: tc('button', 'Start'), icon: 'play' }, restart: { label: tc('button', 'Restart'), icon: 'rotate-cw' }, stop: { label: t('Stop for now'), icon: 'pause' },
    disable: { label: t('Disable at startup'), icon: 'power' }, enable: { label: tc('button', 'Enable'), icon: 'power' }, install: { label: t('Install again…'), icon: 'download' },
  };
  const lifecycleActions = (row, operations = []) => {
    const observed = row.observation;
    if (!observed || observed.lastKnown || ['unknown', 'unavailable'].includes(observed.state) || operations.some(op => op.domain === row.domain && op.target === row.id && !terminal(op))) return [];
    let actions;
    if (row.uninstalled) actions = ['install'];
    else if (!row.enabled) actions = ['enable'];
    else if (['stopped', 'exited', 'failed', 'tool-unavailable'].includes(observed.state) && !observed.process?.up) actions = ['start', 'disable'];
    else if (['starting', 'restarting'].includes(observed.state)) actions = ['stop', 'disable'];
    else actions = ['restart', 'stop', 'disable'];
    return actions.map(action => ({ action, ...LIFECYCLE[action] }));
  };
  const authenticationActions = (row, operations = []) => {
    if (row.domain !== 'system' || row.id !== 'tailscale' || !row.enabled || !row.artifact || row.uninstalled || row.observation?.lastKnown || !['running', 'ready'].includes(row.observation?.state)) return [];
    const connection = row.observation.connection;
    const starting = operations.some(operation => operation.domain === row.domain && operation.target === row.id && operation.action === 'sign-in' && !terminal(operation));
    if (connection?.state === 'NeedsLogin') return [connection.signInPending === true || starting ? 'continue-sign-in' : 'sign-in'];
    if (connection?.state === 'NeedsMachineAuth') return ['check-approval', 'sign-out'];
    return ['Running', 'Stopped'].includes(connection?.state) ? ['sign-out'] : [];
  };
  return { STATES, state, attention, networking, exitNode, matches, command, terminal, operationLabel, key, authenticationActions, lifecycleActions };
})();
