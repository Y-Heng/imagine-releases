import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const packages = new URL('./packages/', import.meta.url);
const idPattern = /^[a-z\d]+(?:-[a-z\d]+)*$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const reservedId = /^(con|prn|aux|nul|com\d|lpt\d)$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fields = (obj, keys) => obj && typeof obj === 'object' && Object.keys(obj).length === keys.length && keys.every((key) => Object.hasOwn(obj, key));
const text = (value, max) => typeof value === 'string' && value.trim() && [...value].length <= max && !/[\p{Cc}\p{Cs}]/u.test(value);
const formats = (value) => Array.isArray(value) && value.length >= 1 && value.length <= 20 && new Set(value).size === value.length
  && value.every((ext) => typeof ext === 'string' && /^[a-z0-9]{1,8}$/.test(ext));
const groups = [['doc', 'docx', 'odt', 'rtf', 'txt'], ['xls', 'xlsx', 'ods', 'csv'], ['ppt', 'pptx', 'odp']];
const images = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff', 'gif', 'ico'];
function supported(category, engine, input, output) {
  if (category === 'document') {
    if (engine === 'libreoffice') return groups.some((group) => group.includes(input) && (group.includes(output) || output === 'pdf'));
    return engine === 'pdf2docx' && input === 'pdf' && output === 'docx';
  }
  if (engine === 'imagemagick') return images.includes(input) && images.includes(output);
  return ['rawtherapee', 'libraw'].includes(engine) && ['cr2', 'cr3'].includes(input) && ['jpg', 'png', 'tiff'].includes(output);
}

function validate(manifest, id, version) {
  const fieldsV1 = ['schema', 'id', 'version', 'name', 'description', 'category', 'routes'];
  const runtime = manifest?.schema === 2;
  if (!fields(manifest, runtime ? [...fieldsV1, 'runtime'] : fieldsV1)
    || (!runtime && manifest.schema !== 1) || manifest.id !== id || manifest.version !== version
    || !text(manifest.name, 48) || !text(manifest.description, 240) || !['document', 'image'].includes(manifest.category)
    || !Array.isArray(manifest.routes) || !manifest.routes.length || manifest.routes.length > 16) return false;
  const asset = manifest.runtime;
  if (runtime && (!(fields(asset, ['size', 'sha256'])
    || (fields(asset, ['size', 'sha256', 'format']) && asset.format === 'tar.xz'))
    || manifest.id !== `${manifest.category}-converter`
    || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > 768 * 1024 * 1024
    || typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256))) return false;
  const pairs = new Set();
  for (const route of manifest.routes) {
    if (!fields(route, ['engine', 'inputs', 'outputs']) || !formats(route.inputs) || !formats(route.outputs)) return false;
    for (const input of route.inputs) {
      if (!route.outputs.some((output) => output !== input)) return false;
      for (const output of route.outputs) {
        if (input === output) continue;
        const pair = `${input}:${output}`;
        if (pairs.has(pair) || !supported(manifest.category, route.engine, input, output)) return false;
        pairs.add(pair);
      }
    }
  }
  return true;
}

async function readPricing(folder, id, categories) {
  const path = `${id}/pricing.json`;
  const payload = await readFile(new URL('pricing.json', folder));
  if (payload.length > 2 * 1024 || payload.includes(13)) throw new Error(`Use LF and keep pricing within 2 KiB: ${path}`);
  let spec;
  try { spec = JSON.parse(decoder.decode(payload)); }
  catch (error) { throw new Error(`Invalid UTF-8 JSON: ${path}`, { cause: error }); }

  if (!fields(spec, ['schema', 'revision', 'model', 'currency', 'unit', 'rate'])) throw new Error(`Invalid pricing contract: ${path}`);
  const { schema, revision, model, currency, unit, rate } = spec;
  const positiveInt32 = (value) => Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
  const fixed = rate?.source === 'fixed';
  if (schema !== 1 || !positiveInt32(revision) || model !== 'per_unit' || currency !== 'points'
    || !['image', 'document', 'file'].includes(unit)
    || (unit !== 'file' && (categories.size !== 1 || !categories.has(unit)))
    || (fixed ? !fields(rate, ['source', 'unit_points']) || !positiveInt32(rate.unit_points)
      : !fields(rate, ['source']) || rate.source !== 'operator')
    || (id === 'image-converter' && (unit !== 'image' || !fixed || rate.unit_points !== 100))
    || (id === 'document-converter' && (unit !== 'document' || fixed))) {
    throw new Error(`Invalid pricing contract: ${path}`);
  }
  return { schema, revision, model, currency, unit, rate: fixed ? { source: 'fixed', unit_points: rate.unit_points } : { source: 'operator' } };
}

const compareVersions = (a, b) => {
  const left = a.split('.').map(BigInt);
  const right = b.split('.').map(BigInt);
  const index = left.findIndex((part, i) => part !== right[i]);
  return index === -1 ? 0 : (left[index] < right[index] ? -1 : 1);
};
const plugins = [];
const pricing = [];
for (const dir of (await readdir(packages, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
  if (!dir.isDirectory() || !idPattern.test(dir.name) || dir.name.length > 48 || reservedId.test(dir.name)) {
    throw new Error(`Invalid plugin directory: ${dir.name}`);
  }
  const folder = new URL(`${dir.name}/`, packages);
  let newest;
  let hasPricing = false;
  const categories = new Set();
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const filename = entry.name;
    if (filename === 'pricing.json') {
      if (!entry.isFile()) throw new Error(`Expected a pricing file: ${dir.name}/${filename}`);
      hasPricing = true;
      continue;
    }
    const version = filename.slice(0, -6);
    if (!filename.endsWith('.demon') || !versionPattern.test(version) || version.split('.').some((part) => BigInt(part) > 18446744073709551615n)) {
      throw new Error(`Invalid package version: ${dir.name}/${filename}`);
    }
    const payload = await readFile(new URL(filename, folder));
    if (payload.length > 24 * 1024 || payload.includes(13)) throw new Error(`Use LF and keep the package below 24 KiB: ${dir.name}/${filename}`);
    let manifest;
    try { manifest = JSON.parse(decoder.decode(payload)); }
    catch (error) { throw new Error(`Invalid UTF-8 JSON: ${dir.name}/${filename}`, { cause: error }); }
    if (!validate(manifest, dir.name, version)) throw new Error(`Invalid manifest or conversion routes: ${dir.name}/${filename}`);
    categories.add(manifest.category);
    if (!newest || compareVersions(version, newest.manifest.version) > 0) {
      newest = { manifest, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
    }
  }
  if (!newest) throw new Error(`No package in ${dir.name}`);
  plugins.push(newest);
  if (hasPricing) pricing.push([dir.name, await readPricing(folder, dir.name, categories)]);
}
const index = `${JSON.stringify({ schema: 1, plugins }, null, 2)}\n`;
if (plugins.length > 128 || Buffer.byteLength(index) > 512 * 1024) throw new Error('Plugin index exceeds the host limit');

// Write keys explicitly in ASCII order, including IDs made up of digits.
const tariffs = pricing.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, spec]) =>
  `    ${JSON.stringify(id)}: ${JSON.stringify(spec, null, 2).replaceAll('\n', '\n    ')}`);
const pricingIndex = `{
  "schema": 1,
  "plugins": ${tariffs.length ? `{\n${tariffs.join(',\n')}\n  }` : '{}'}
}
`;

// The existing reviewed index is the baseline for a normal publication. No tariff change may reuse its revision.
const previousIndex = await readFile(new URL('./pricing-index.json', import.meta.url), 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error;
});
if (previousIndex !== undefined) {
  const previous = JSON.parse(previousIndex).plugins;
  for (const [id, spec] of pricing) {
    if (Object.hasOwn(previous, id) && !isDeepStrictEqual(previous[id], spec) && spec.revision <= previous[id].revision) {
      throw new Error(`Changed pricing must increase revision: ${id}/pricing.json`);
    }
  }
}

const check = process.argv.includes('--check');
for (const [filename, content] of [['index.json', index], ['pricing-index.json', pricingIndex]]) {
  const path = new URL(filename, import.meta.url);
  const existing = await readFile(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing?.equals(Buffer.from(content))) continue;
  if (check) throw new Error(`${filename} is stale: run node build-index.mjs`);
  await writeFile(path, content);
}
