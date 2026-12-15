import { appendFile, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { distributionIndex, releaseForVersion } from "../docker/runtime/distribution.mjs";
import { distributionTag } from "../docker/runtime/distribution-spec.mjs";
import { unpackRelease } from "../docker/runtime/releases.mjs";
import { exactVersion } from "../docker/runtime/state.mjs";

const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
const version = process.argv[3] ?? /^ARG T3_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
if (!exactVersion(version)) throw new Error("Invalid bundled runtime version");

const action = process.argv[2];
if (action === "plan" || action === "archive") {
  // A changed patch fingerprint needs the normal source build on both architectures.
  const index = await distributionIndex(distributionTag(version), { allowMissing: true });
  if (index && index.version !== version) throw new Error("Unexpected runtime version");
  await appendFile(process.env.GITHUB_OUTPUT, `reuse=${Boolean(index)}\nversion=${version}\n`);
  if (action === "archive" && index) {
    const release = await releaseForVersion(version);
    await mkdir("native-output");
    await unpackRelease("native-output", release);
    const file = release.root + ".tar.gz";
    await rename("native-output/download.tgz", "native-output/" + file);
    await writeFile("native-output/SHA256SUMS", release.integrity.slice(7) + "  " + file + "\n");
  }
} else if (action === "stage") {
  await mkdir("native-bundled");
  const runtime = await unpackRelease("native-bundled", await releaseForVersion(version));
  await mkdir("native-context/out", { recursive: true });
  await chmod(runtime, 0o755);
  await rename(runtime, "native-context/out/runtime");
} else {
  throw new Error("Expected plan, archive or stage");
}
