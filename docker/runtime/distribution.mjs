import { existsSync } from "node:fs";
import { archiveStem, releaseText } from "./releases.mjs";
import { CHANNELS, channelOf, exactVersion, validPatchRevision } from "./state.mjs";
import { PATCH_REVISION, ARTIFACT_TYPE, ARCHIVE_TYPE, distributionTag, channelTag, compatibleChannelTag, manifestUrl, distributionBlob } from "./distribution-spec.mjs";
import { ARCHIVE_LIMIT, DOCUMENT_LIMIT, digestOfText as digestOf, isSha256Digest as digest } from "./release-bounds.mjs";
import { registryRequest } from "./registry.mjs";

const localVersion = new URL("../harness/version.mjs", import.meta.url);
const { compareVersions } = await import(existsSync(localVersion) ? localVersion : "file:///opt/t3-harness/version.mjs");

const INDEX = "application/vnd.oci.image.index.v1+json", MANIFEST = "application/vnd.oci.image.manifest.v1+json";

export function validateDistributionIndex(index, expectedPatch = PATCH_REVISION) {
  const revision = index?.annotations?.["io.t3code.runtime.patch"];
  if (index?.schemaVersion !== 2 || index.mediaType !== INDEX || index.artifactType !== ARTIFACT_TYPE || !exactVersion(index.annotations?.["io.t3code.runtime.version"]) || !Array.isArray(index.manifests)) throw new Error("The native runtime index has invalid integration metadata.");
  if (!validPatchRevision(revision) || (expectedPatch !== null && revision !== expectedPatch)) throw new Error("The native runtime index has an invalid or unexpected integration patch revision.");
  const architectures = new Set();
  for (const entry of index.manifests) {
    const architecture = entry?.platform?.architecture;
    if (entry?.platform?.os !== "linux" || !["amd64", "arm64"].includes(architecture) || architectures.has(architecture) || !digest(entry.digest) || entry.mediaType !== MANIFEST || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > DOCUMENT_LIMIT) throw new Error("The native runtime index must contain exactly one tested build for each supported architecture.");
    architectures.add(architecture);
  }
  if (architectures.size !== 2) throw new Error("The native runtime index is missing a tested architecture.");
  return index;
}

export async function distributionIndex(reference, { fetcher = fetch, expectedPatch = PATCH_REVISION, allowMissing = false } = {}) {
  const response = await registryRequest(manifestUrl(reference), { fetcher, headers: { accept: INDEX } });
  if (!response.ok) {
    await response.body?.cancel();
    if (allowMissing && response.status === 404) return null;
    throw new Error(`Could not fetch the container-maintained T3 runtime (HTTP ${response.status}). Check again later or update the Docker image; the running version was kept.`);
  }
  const text = await releaseText(response, DOCUMENT_LIMIT), index = validateDistributionIndex(JSON.parse(text), expectedPatch);
  const supplied = response.headers.get("docker-content-digest");
  if (supplied && supplied !== digestOf(text)) throw new Error("The native runtime index failed its integrity check.");
  return { index, digest: digestOf(text), version: index.annotations["io.t3code.runtime.version"] };
}

export async function fromIndex(root, { fetcher, arch }) {
  const { version, index } = root, stem = archiveStem(version, arch), targetArch = arch === "x64" ? "amd64" : "arm64";
  const patchRevision = index.annotations["io.t3code.runtime.patch"];
  const platforms = index.manifests.filter((entry) => entry.platform?.os === "linux" && entry.platform?.architecture === targetArch);
  if (platforms.length !== 1 || !digest(platforms[0].digest) || platforms[0].mediaType !== MANIFEST) throw new Error("The native runtime index must contain exactly one tested build for this architecture.");
  const response = await registryRequest(manifestUrl(platforms[0].digest), { fetcher, headers: { accept: MANIFEST } });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`The native runtime manifest is unavailable (HTTP ${response.status}).`); }
  const text = await releaseText(response, DOCUMENT_LIMIT);
  if (digestOf(text) !== platforms[0].digest || Buffer.byteLength(text) !== platforms[0].size) throw new Error("The native runtime manifest failed its integrity check.");
  const manifest = JSON.parse(text);
  if (manifest.schemaVersion !== 2 || manifest.mediaType !== MANIFEST || manifest.artifactType !== ARTIFACT_TYPE || manifest.annotations?.["io.t3code.runtime.patch"] !== patchRevision || manifest.annotations?.["io.t3code.runtime.version"] !== version || manifest.layers?.length !== 1) throw new Error("The native runtime manifest has invalid integration metadata.");
  const layer = manifest.layers[0];
  if (layer.mediaType !== ARCHIVE_TYPE || !digest(layer.digest) || !Number.isSafeInteger(layer.size) || layer.size <= 0 || layer.size > ARCHIVE_LIMIT) throw new Error("The native runtime archive descriptor is invalid.");
  return { version, name: "t3-runtime", root: stem, url: distributionBlob(layer.digest), integrity: layer.digest.replace("sha256:", "sha256-"), size: layer.size, patchRevision, distributionDigest: root.digest, manifestDigest: platforms[0].digest };
}

export async function releaseForVersion(version, { fetcher = fetch, arch = process.arch } = {}) {
  archiveStem(version, arch);
  const root = await distributionIndex(distributionTag(version), { fetcher });
  if (root.version !== version) throw new Error("The native runtime tag points at a different upstream version.");
  return fromIndex(root, { fetcher, arch });
}

export async function packageRelease(channel, { fetcher = fetch, arch = process.arch } = {}) {
  if (!CHANNELS.includes(channel)) throw new Error("Choose Stable or Nightly.");
  archiveStem("0.0.0", arch);
  const compatible = await distributionIndex(compatibleChannelTag(channel), { fetcher, expectedPatch: null, allowMissing: true });
  const local = await distributionIndex(channelTag(channel), { fetcher, allowMissing: Boolean(compatible) });
  const useCompatible = compatible && (!local || compareVersions(compatible.version, local.version) > 0);
  const root = useCompatible ? compatible : local;
  if (channelOf(root.version) !== channel) throw new Error("The native runtime channel points at a different release channel.");
  return { ...await fromIndex(root, { fetcher, arch }), ...(useCompatible ? { compatibleFeed: true } : {}) };
}
