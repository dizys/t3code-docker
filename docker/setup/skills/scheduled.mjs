import { createHash } from "node:crypto";
import { autoInstallable, autoUpdateCandidate, originKey } from "./update-review.mjs";

// A saved check may resume only for the same installation and source revision.
const binding = ({ key, origin }) => createHash("sha256")
  .update(JSON.stringify([key, originKey(origin)])).digest("hex");

const reason = error => ["conflict", "unsupported", "unavailable", "missing", "too_large", "invalid"].includes(error?.code)
  ? error.code : "failed";

export async function checkSkills({ service, persist, now = Date.now }) {
  await persist({ lastSkillsAttemptAt: now() });
  let entries, results;
  const incomplete = [];
  try {
    entries = (await service.listTracked(provider => incomplete.push(provider))).filter(row => row.origin.autoUpdate);
    results = entries.length ? (await service.checkUpdates(entries.map(({ provider, id }) => ({ provider, id })))).results : [];
  } catch {
    await persist({ lastResult: "Skill check failed. Check the Skills library." });
    return;
  }
  const skillChecks = entries.map((entry, index) => {
    const result = results?.[index];
    const update = result?.ok && result.provider === entry.provider && result.id === entry.id ? result.update : null;
    const status = ["current", "available"].includes(update?.status) ? update.status : "error";
    return { binding: binding(entry), provider: entry.provider, name: entry.origin.name, checkedAt: now(), status,
      ...(status === "error" ? { reason: update ? "source" : reason(result) } : {}),
      ...(status === "available" && entry.origin.reviewFirst ? { reason: "review-required" } : {}) };
  });
  const failed = skillChecks.filter(row => row.status === "error").length;
  await persist({ skillChecks, skillInventoryErrors: incomplete,
    ...(failed || incomplete.length
      ? { lastResult: `Skill check incomplete. ${failed} source checks failed and ${incomplete.length} inventories were unavailable.` }
      : { lastSkillsCheckAt: now() }) });
}

export async function installSkills({ service, state, persist, ready, recordEvent, now = Date.now }) {
  const checks = new Map((state.skillChecks ?? []).map(row => [row.binding, row]));
  let installed = 0, failed = 0, changed = false;
  for (const entry of await service.listTracked()) {
    const key = binding(entry), saved = checks.get(key);
    const update = entry.update ?? saved;
    if (!autoUpdateCandidate({ origin: entry.origin, update })) continue;
    if (!await ready()) break;
    const result = { binding: key, provider: entry.provider, name: entry.origin.name, checkedAt: update.checkedAt, status: "available", attemptedAt: now() };
    let preview;
    try {
      preview = await service.previewUpdate(entry.provider, entry.id, entry);
      if (!autoInstallable(preview)) {
        if (preview.localChanges) result.reason = "local-edits";
        else if (preview.canUpdate === false) result.status = "current";
        else result.reason = "preview-failed";
      } else {
        if (!await ready()) break;
        const response = await service.installUpdate(preview.previewId, preview.planId, true);
        if (response.results?.[0]?.status !== "installed") result.reason = "install-failed";
        else {
          result.status = "installed";
          installed++;
          recordEvent("auto.skills", `Auto-updated skill ${entry.origin.name}`);
        }
      }
    } catch (error) {
      result.reason = (preview ? "install-" : "preview-") + reason(error);
    } finally {
      if (preview?.previewId) await service.discardImport(preview.previewId).catch(() => {});
    }
    if (result.reason && result.reason !== "local-edits") failed++;
    if (saved?.reason === result.reason && saved?.status === result.status && saved.attemptedAt) continue;
    checks.set(key, result);
    changed = true;
  }
  if (changed) await persist({ skillChecks: [...checks.values()],
    ...(installed ? { lastSkillsRunAt: now() } : {}),
    ...(installed || failed ? { lastResult: `Installed ${installed} skill updates. ${failed} failed.` } : {}) });
}
