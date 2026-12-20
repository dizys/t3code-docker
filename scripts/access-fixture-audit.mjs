#!/usr/bin/env node
// Own the disposable preview lifecycle so local and CI audits cannot leave a
// background server behind. No production endpoint or credential is used.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startConsolePreview } from './lib/console-preview.mjs';
const preview = await startConsolePreview();
try {
  // Run draft preservation in the fast fixture gate as well as image smoke,
  // so changes to Access markup fail before the native image matrix starts.
  for (const script of ['scripts/access-ui-audit.js', 'scripts/form-drafts-ui-audit.js']) {
    const audit = spawn(process.execPath, [script, preview.url, 'dev'], { cwd: new URL('..', import.meta.url), stdio: 'inherit' });
    process.exitCode = (await once(audit, 'exit'))[0] ?? 1;
    if (process.exitCode !== 0) break;
  }
} finally { await preview.close(); }
