const moduleUrl = new URL(process.env.T3_SKILLS_MODULE || "../docker/setup/skills.mjs", import.meta.url);
const { createSkillsService } = await import(moduleUrl);
const { inspectOpenCodeSkills } = await import(new URL("./skills/native.mjs", moduleUrl));

// Browser audits share the runner with these probes. Bound each CLI call separately.
async function inspectOpenCode(input) {
  const start = Date.now();
  try { return await inspectOpenCodeSkills({ ...input, timeoutMs: 30000 }); }
  catch (error) {
    console.error("OpenCode inventory failed after %dms (%s)", Date.now() - start, error.name);
    throw error;
  }
}

export function createSmokeSkillsService(options) {
  return createSkillsService({ ...options, inspectOpenCode });
}
