// What a command would read from stdin, so the approval card can show it. Agents
// often send the real work that way: t3-vault ssh prod -- bash <<'EOF' … EOF.
import { fstatSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const LIMIT = 1024 * 1024;
const QUIET_MS = 400;

/**
 * Reads the input that is already there, without waiting for one that stays open.
 * `attach` gives the command all of it, then whatever comes later. Returns null
 * when there is no input, such as /dev/null. A terminal is `live`: someone can still
 * type, so the command keeps it as it is and nothing is read from it here.
 */
export async function readAhead({ stream = process.stdin, fd = 0, quietMs = QUIET_MS } = {}) {
  let stat;
  try { stat = fstatSync(fd); } catch { return null; }
  if (stat.isDirectory()) return null;
  if (stat.isCharacterDevice()) return stat.rdev === statSync('/dev/null').rdev ? null : { live: true, text: '', ended: false };
  const chunks = []; let size = 0, ended = false;
  await new Promise(resolve => {
    let timer;
    const done = () => { clearTimeout(timer); stream.pause(); stream.off('data', data); stream.off('end', end); stream.off('error', end); resolve(); };
    const data = chunk => { chunks.push(Buffer.from(chunk)); size += chunk.length; if (size >= LIMIT) return done(); clearTimeout(timer); timer = setTimeout(done, quietMs); };
    const end = () => { ended = true; done(); };
    timer = setTimeout(done, quietMs);
    stream.on('data', data); stream.on('end', end); stream.on('error', end);
  });
  const head = Buffer.concat(chunks);
  return {
    text: head.toString('utf8'), digest: createHash('sha256').update(head).digest('hex'), ended,
    attach(target) {
      // A command may finish without reading everything, which isn't an error here.
      target.on('error', () => {});
      if (head.length) target.write(head);
      if (ended) target.end(); else stream.pipe(target);
    },
    /** An input that stays open must not keep t3-vault running once the command is done. */
    release() { stream.unpipe(); stream.destroy(); },
  };
}

/** What the card says about a command's input. */
export const shownInput = (input, mask) => {
  if (!input) return '';
  return `${input.text ? `\n\nInput:\n${mask(input.text)}` : ''}${input.ended ? '' : '\n\n[It can also read input that isn\'t shown here]'}`;
};
/** An input that hasn't ended can't be compared, so the command that reads it can't be either. */
export const exactWith = (exact, input) => input && !input.ended ? undefined : [...exact, input?.text ? input.digest : null];
