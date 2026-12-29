import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { withI18n } from './lib/i18n.mjs';

const noop = () => {};
const context = withI18n(vm.createContext({ URL }));
Object.assign(context, {
  window: { matchMedia: () => ({ addEventListener: noop }), addEventListener: noop },
  document: {
    documentElement: { dataset: {}, toggleAttribute: noop }, body: { removeAttribute: noop },
    createElement: noop, addEventListener: noop,
  },
  T3C: { agentMarks: {}, icons: {} },
  T3StorageReview: { create: noop },
  T3StoragePreferences: { create: noop },
  T3StorageUnreadable: { create: () => ({ row: noop }) },
});
for (const file of ['routes', 'model', 'kit', 'storage']) {
  vm.runInContext(readFileSync(new URL(`../docker/setup/client/${file}.js`, import.meta.url), 'utf8'), context, { filename: file });
}
const ui = vm.runInContext('T3StorageUI', context);
const render = (overrides = {}) => {
  const storage = {
    at: Date.now(), volumeBytes: 300,
    disk: { usedBytes: 800, totalBytes: 1000, availableBytes: 200, usedPercent: 80 },
    categories: [
      { id: 'workspace', label: 'Projects', path: '/home/t3/projects', bytes: 200 },
      { id: 'npm', kind: 'cache', label: 'npm', path: '/home/t3/projects/cache', bytes: 100 },
      { id: 'other-home', label: 'Other home data', path: '/home/t3', bytes: 200 },
      { id: 'temporary', label: 'Temporary files', path: '/tmp', bytes: 2000 },
    ],
    ...overrides,
  };
  return String(ui.create({ getStatus: () => ({ storage }) }).content());
};

test('only home contributes to the disk estimate, even with nested paths and a larger separate mount', () => {
  const page = render();
  assert.match(page, /Home folder<\/dt><dd>300 B/);
  assert.match(page, /Shared or unattributed usage<\/dt><dd>≈ 500 B/);
  assert.match(page, /aria-labelledby="storage-largest"/);
  assert.match(page, /Projects<\/span>.*aria-hidden="true".*width:10%.*200 B/);
  assert.match(page, /npm<\/span>.*width:5%.*100 B/);
  assert.match(page, /Development files/);
  assert.match(page, /Folder sizes/);
});

test('missing, partial and inconsistent measurements do not imply a known remainder', () => {
  for (const overrides of [{ volumeBytes: null }, { volumeBytes: 801 }, { partial: true }, { disk: null }]) {
    assert.match(render(overrides), /Shared or unattributed usage<\/dt><dd>Unknown/);
  }
  assert.match(render({ partial: true }), /Home folder<\/dt><dd>≥ 300 B/);
  assert.match(render({ volumeBytes: 0 }), /Shared or unattributed usage<\/dt><dd>≈ 800 B/);
  assert.doesNotMatch(render({ at: null, categories: [] }), /storage-breakdown/);
});

test('bars omit unmeasured and zero sizes and retain partial labels', () => {
  const categories = [
    { id: 'tools', label: 'Tools', bytes: null },
    { id: 'temporary', label: 'Temporary files', bytes: 0 },
  ];
  assert.doesNotMatch(render({ categories }), /storage-largest/);
  categories.push({ id: 'backups', label: 'Backups', path: '/home/t3/.t3/backups', bytes: 10, incomplete: true });
  assert.match(render({ categories }), /Backups<\/span>.*width:100%.*≥ 10 B/);
});

test('the ranking keeps the four largest measurements and marks unlocalized scan gaps', () => {
  const categories = [2, 6, 1, 4, 3, 5].map((bytes) => ({ id: String(bytes), label: 'Folder ' + bytes, bytes }));
  const page = render({ categories, partial: true });
  const list = page.match(/<ul aria-labelledby="storage-largest">([\s\S]*?)<\/ul>/)[1];
  assert.deepEqual([...list.matchAll(/Folder (\d)/g)].map((match) => match[1]), ['6', '5', '4', '3']);
  assert.match(list, /≥ 6 B/);
});
