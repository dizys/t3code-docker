// The user worker must run without capabilities and with no_new_privs set.
// init.mjs starts it through `setpriv --no-new-privs`. Kernels before 4.10
// (for example Synology DSM 7 on 4.4) apply no_new_privs but do not print the
// NoNewPrivs line in /proc/self/status, so only require the line when the
// kernel reports it. The capability checks always apply.
export const userPrivilegesDropped = status =>
  (!/^NoNewPrivs:/m.test(status) || /^NoNewPrivs:\s+1$/m.test(status)) &&
  /^CapEff:\s+0+$/m.test(status) &&
  /^CapPrm:\s+0+$/m.test(status);
