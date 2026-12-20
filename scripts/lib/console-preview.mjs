import { fork } from 'node:child_process';
import { once } from 'node:events';

export async function startConsolePreview() {
  const child = fork(new URL('../console-preview.mjs', import.meta.url), ['--port', '0'], {
    cwd: new URL('../..', import.meta.url),
    execArgv: [],
  });
  const exited = once(child, 'exit');
  const startup = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const [url] = await Promise.race([
    once(child, 'message'),
    exited.then(([code, signal]) => { throw new Error(`Console preview exited before listening (${signal ?? code})`); }),
  ]).finally(() => clearTimeout(startup));
  return {
    url,
    async close() {
      if (child.connected) child.disconnect();
      const [code, signal] = await exited;
      if (code !== 0) throw new Error(`Console preview failed (${signal ?? code})`);
    },
  };
}
