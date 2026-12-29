import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { distributionIndex, releaseForVersion } from "../docker/runtime/distribution.mjs";
import { distributionTag } from "../docker/runtime/distribution-spec.mjs";
import { packageRelease, unpackRelease } from "../docker/runtime/releases.mjs";
import { exactVersion } from "../docker/runtime/state.mjs";

export async function plan(version, { lookup = distributionIndex, resolve = packageRelease } = {}) {
  if (!exactVersion(version)) throw new Error("Invalid bundled pin");
  const pinned = await lookup(distributionTag(version), { allowMissing: true });
  if (pinned?.version !== version) return;
  const { version: nightly } = await resolve("nightly");
  if (!exactVersion(nightly) || !nightly.includes("-nightly.")) return;
  const next = await lookup(distributionTag(nightly), { allowMissing: true });
  // Only smoke tests need the nightly archive, after the image is built.
  if (next?.version !== nightly) return { version, nightly, pinnedDigest: pinned.digest };
  return { version, nightly, pinnedDigest: pinned.digest, nightlyDigest: next.digest };
}

async function stage(action, version, digest) {
  const release = await releaseForVersion(version);
  if (release.distributionDigest !== digest) throw new Error("Published runtime index changed");
  const dir = action === "archive" ? "native-output" : "native-bundled";
  await mkdir(dir);
  try {
    const runtime = await unpackRelease(dir, release);
    if (action === "archive") {
      const file = release.root + ".tar.gz";
      await rename(dir + "/download.tgz", dir + "/" + file);
      await writeFile(dir + "/SHA256SUMS", release.integrity.slice(7) + "  " + file + "\n");
    } else {
      await chmod(runtime, 0o755);
      await mkdir("native-context/out", { recursive: true });
      await rename(runtime, "native-context/out/runtime");
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, version, digest] = process.argv;
  let output;
  try {
    if (action === "plan") {
      const dockerfile = await readFile("Dockerfile", "utf8");
      output = await plan(/^ARG T3_VERSION=(\S+)$/m.exec(dockerfile)?.[1]);
    } else if (action === "stage" || action === "archive") {
      await stage(action, version, digest);
      output = { reuse: true };
    } else throw new Error("Expected plan, stage or archive");
  } catch (error) {
    console.warn("Using the normal native artifact path:", error.message);
  }
  if (output) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(output).map(([k, v]) => `${k}=${v}\n`).join(""));
}
