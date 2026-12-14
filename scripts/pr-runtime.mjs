import { appendFile, chmod, mkdir, readFile, rename } from "node:fs/promises";
import { distributionIndex, releaseForVersion } from "../docker/runtime/distribution.mjs";
import { distributionTag } from "../docker/runtime/distribution-spec.mjs";
import { unpackRelease } from "../docker/runtime/releases.mjs";
import { exactVersion } from "../docker/runtime/state.mjs";

const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
const version = /^ARG T3_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
if (!exactVersion(version)) throw new Error("Invalid bundled runtime version");

if (process.argv[2] === "plan") {
  // A changed patch fingerprint needs the normal source build on both architectures.
  const index = await distributionIndex(distributionTag(version), { allowMissing: true });
  if (index && index.version !== version) throw new Error("Unexpected runtime version");
  await appendFile(process.env.GITHUB_OUTPUT, `reuse=${Boolean(index)}\nversion=${version}\n`);
} else if (process.argv[2] === "stage") {
  await mkdir("native-bundled");
  const runtime = await unpackRelease("native-bundled", await releaseForVersion(version));
  await mkdir("native-context/out", { recursive: true });
  await chmod(runtime, 0o755);
  await rename(runtime, "native-context/out/runtime");
} else {
  throw new Error("Expected plan or stage");
}
