// Setup → Updates installs T3 Code in this container, and the supervisor refuses
// the native service update. T3 still tells clients a launcher-managed server
// can update itself, so the desktop app offers an update that always fails.
// Clients already explain a managed policy that turns updates off, so the
// server reports one: built in when the machine has no policy, and merged into
// an administrator's policy otherwise.
export const files = ["apps/server/src/policy/ManagedPolicy.ts"];

export const ORGANIZATION = "T3 Code Docker";
export const SUPPORT_URL = "https://github.com/dizys/t3code-docker/blob/main/docs/t3code-updates.md";

const make = "const make = Effect.gen(function* () {\n";
const systemPolicy = "          fromDocument(found?.source ?? managedPolicyPath(platform), found?.document),\n";
const helper = `// t3code-docker: Setup → Updates installs T3 Code in this container.
const containerUpdatesPolicy = {
  schemaVersion: 1,
  organization: ${JSON.stringify(ORGANIZATION)},
  supportUrl: ${JSON.stringify(SUPPORT_URL)},
  limits: { updates: { mode: "off" } },
};
const decodeContainerUpdatesPolicy = Schema.decodeUnknownOption(ManagedPolicyDocument);
// Never stop the server over this: a schema that rejects it keeps the old behavior.
const withContainerUpdates = (
  document: ManagedPolicyDocument | undefined,
): ManagedPolicyDocument | undefined =>
  document === undefined
    ? Option.getOrUndefined(decodeContainerUpdatesPolicy(containerUpdatesPolicy))
    : {
        ...document,
        limits: {
          ...document.limits,
          updates: { ...document.limits?.updates, mode: "off" as const },
        },
      };

`;

export function patchContainerUpdates(source) {
  const next = { ...source };
  const file = files[0];
  const change = (before, after) => {
    if (typeof next[file] !== "string" || next[file].split(before).length !== 2) {
      throw new Error(`The container-updates patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);
    }
    next[file] = next[file].replace(before, after);
  };
  // The helper uses these names as values, so a type-only or renamed import does not count.
  for (const name of ["ManagedPolicyDocument", "Option", "Schema"]) {
    if (!new RegExp(`^import (?:\\* as ${name} from|\\{[^}]*(?<!type )(?<!as )\\b${name}\\b(?!\\s+as\\b)[^}]*\\} from)`, "m").test(next[file] ?? "")) {
      throw new Error(`The container-updates patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);
    }
  }
  change(make, helper + make);
  change(systemPolicy, systemPolicy.replace("found?.document)", "withContainerUpdates(found?.document))"));
  return next;
}
