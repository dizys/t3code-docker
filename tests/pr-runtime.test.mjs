import assert from "node:assert/strict";
import test from "node:test";
import { plan } from "../scripts/pr-runtime.mjs";
import { distributionTag } from "../docker/runtime/distribution-spec.mjs";

test("early PR images use the exact bundled index while a missing nightly builds", async () => {
  const version = "0.1.17", nightly = "0.1.18-nightly.20261221.6587";
  const resolve = async () => ({ version: nightly });
  const indexes = new Map([
    [distributionTag(version), { version, digest: "pin" }],
    [distributionTag(nightly), { version: nightly, digest: "next" }],
  ]);
  const options = { resolve, lookup: async tag => indexes.get(tag) };
  assert.deepEqual(await plan(version, options), { version, nightly, pinnedDigest: "pin", nightlyDigest: "next" });
  indexes.delete(distributionTag(nightly));
  assert.deepEqual(await plan(version, options), { version, nightly, pinnedDigest: "pin" });
  indexes.set(distributionTag(version), { version: nightly });
  assert.equal(await plan(version, { ...options, resolve: () => assert.fail() }), undefined);
  indexes.clear();
  assert.equal(await plan(version, options), undefined);
});
