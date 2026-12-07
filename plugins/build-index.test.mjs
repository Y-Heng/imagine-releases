import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const tariff = (unit, rate, revision = 1) => ({ schema: 1, revision, model: 'per_unit', currency: 'points', unit, rate });
const fixed = (unit_points) => ({ source: 'fixed', unit_points });
const operator = { source: 'operator' };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'imagine-pricing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyFile(new URL('./build-index.mjs', import.meta.url), join(root, 'build-index.mjs'));
  const build = (...args) => {
    const result = spawnSync(process.execPath, ['build-index.mjs', ...args], { cwd: root, encoding: 'utf8', timeout: 5000 });
    if (result.error) throw result.error;
    return result;
  };
  const price = (id, spec) => writeFile(join(root, 'packages', id, 'pricing.json'), `${JSON.stringify(spec)}\n`);
  async function plugin(id, category = 'image', version = '1.0.0', overrides = {}) {
    const dir = join(root, 'packages', id);
    await mkdir(dir, { recursive: true });
    const routes = category === 'image'
      ? [{ engine: 'imagemagick', inputs: ['jpg'], outputs: ['png'] }]
      : [{ engine: 'libreoffice', inputs: ['docx'], outputs: ['pdf'] }];
    await writeFile(join(dir, `${version}.demon`), JSON.stringify({ schema: 1, id, version, name: id, description: 'A converter', category, routes, ...overrides }));
  }
  return { build, plugin, price, read: (name) => readFile(join(root, name), 'utf8') };
}

const passed = (result) => assert.equal(result.status, 0, result.stderr);
const failed = (result, diagnostic) => {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, diagnostic);
};

test('legacy plugins keep their install index; independent tariffs use validated plugin IDs', async (t) => {
  const { build, plugin, price, read } = await fixture(t);
  await plugin('zeta');
  await plugin('alpha');
  await plugin('alpha', 'image', '1.1.0');
  await plugin('legacy');
  passed(build());
  const installIndex = await read('index.json');
  assert.equal(JSON.parse(installIndex).plugins.find(({ manifest }) => manifest.id === 'alpha').manifest.version, '1.1.0');
  assert.deepEqual(JSON.parse(await read('pricing-index.json')), { schema: 1, plugins: {} });

  const alpha = tariff('image', fixed(2_147_483_647), 2_147_483_647);
  const zeta = tariff('file', operator);
  await price('zeta', zeta);
  await price('alpha', Object.fromEntries(Object.entries(alpha).reverse()));
  failed(build('--check'), /pricing-index\.json is stale/);
  passed(build());
  assert.equal(await read('index.json'), installIndex);
  const catalog = await read('pricing-index.json');
  assert.deepEqual(JSON.parse(catalog), { schema: 1, plugins: { alpha, zeta } });
  assert.ok(catalog.indexOf('"alpha"') < catalog.indexOf('"zeta"'));

  await price('alpha', alpha);
  passed(build('--check'));
});

test('changing a published fixed price needs a higher revision, not a new binary', async (t) => {
  const { build, plugin, price, read } = await fixture(t);
  await plugin('independent');
  await price('independent', tariff('file', fixed(19), 2));
  passed(build());
  const installIndex = await read('index.json');
  for (const revision of [1, 2]) {
    await price('independent', tariff('file', fixed(21), revision));
    failed(build(), /must increase revision/);
  }
  await price('independent', tariff('file', fixed(21), 3));
  passed(build());
  assert.equal(await read('index.json'), installIndex);
});

test('malformed tariffs and incompatible named units fail before publication', async (t) => {
  const { build, plugin, price, read } = await fixture(t);
  await plugin('third-party');
  passed(build());
  const before = await read('pricing-index.json');
  const valid = tariff('image', fixed(10));
  for (const invalid of [
    { ...valid, id: 'image-converter' },
    { ...valid, revision: 0 },
    { ...valid, revision: 2_147_483_648 },
    tariff('document', fixed(10)),
    tariff('image', { source: 'fixed' }),
    tariff('image', fixed(1.5)),
    tariff('image', fixed(2_147_483_648)),
    tariff('image', { source: 'operator', unit_points: 10 }),
  ]) {
    await price('third-party', invalid);
    failed(build(), /Invalid pricing contract: third-party\/pricing\.json/);
  }
  await price('third-party', { ...valid, revision: undefined });
  failed(build(), /Invalid pricing contract: third-party\/pricing\.json/);
  assert.equal(await read('pricing-index.json'), before);
});

test('built-in plugin IDs enforce policy, not just a matching file category', async (t) => {
  const { build, plugin, price } = await fixture(t);
  await plugin('document-converter', 'document');
  await plugin('image-converter');
  await price('document-converter', tariff('document', fixed(100)));
  await price('image-converter', tariff('image', fixed(10), 2));
  failed(build(), /Invalid pricing contract: document-converter\/pricing\.json/);
  await price('document-converter', tariff('document', operator));
  await price('image-converter', tariff('image', fixed(100), 2));
  failed(build(), /Invalid pricing contract: image-converter\/pricing\.json/);
  await price('image-converter', tariff('image', fixed(10), 2));
  passed(build());
});

test('compact image runtime declares CR2 and CR3 but not arbitrary conversions', async (t) => {
  const { build, plugin } = await fixture(t);
  const runtime = { size: 14 * 1024 * 1024, sha256: 'a'.repeat(64) };
  const routes = [{ engine: 'libraw', inputs: ['cr2', 'cr3'], outputs: ['jpg', 'png', 'tiff'] }];
  await plugin('image-converter', 'image', '1.2.0', { schema: 2, runtime, routes });
  passed(build());
  routes[0].outputs.push('gif');
  await plugin('image-converter', 'image', '1.2.1', { schema: 2, runtime, routes });
  failed(build(), /Invalid manifest or conversion routes/);
});

test('the catalog publishes compressed document metadata and rejects unsupported formats', async (t) => {
  const { build, plugin, read } = await fixture(t);
  const runtime = { size: 250 * 1024 * 1024, sha256: 'b'.repeat(64), format: 'tar.xz' };
  await plugin('document-converter', 'document', '1.1.2', { schema: 2, runtime });
  passed(build());
  assert.deepEqual(JSON.parse(await read('index.json')).plugins[0].manifest.runtime, runtime);
  for (const format of ['7z', 'zip', null]) {
    await plugin('document-converter', 'document', '1.1.3', { schema: 2, runtime: { ...runtime, format } });
    failed(build(), /Invalid manifest or conversion routes/);
  }
});
