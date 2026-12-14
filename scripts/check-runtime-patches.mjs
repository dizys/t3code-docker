import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { patchCheckout } from "./build-t3-runtime.mjs";
import { files, optionalFiles, createdFiles } from "../docker/runtime/patches/index.mjs";
import { latestReleaseVersion } from "../docker/runtime/releases.mjs";
import { exactVersion } from "../docker/runtime/state.mjs";

const versions = [process.argv[2], process.argv[3] || await latestReleaseVersion("nightly")];
if (!versions.every(exactVersion)) throw new Error("Invalid patch verification versions");
const dirs = [...new Set([...files, ...optionalFiles, ...createdFiles].map(file => path.dirname(file)))];
for (const version of versions) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "t3-patch-"));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "inherit" });
  try {
    git("clone", "--depth=1", "--filter=blob:none", "--no-checkout", "--branch", "v" + version, "https://github.com/pingdotgg/t3code.git", ".");
    git("sparse-checkout", "set", "--cone", ...dirs);
    git("checkout", "--detach", "v" + version);
    await patchCheckout(cwd);
    console.log("Patched upstream", version);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
