import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkTag, runRelease, validateBuild, verifyApproval, verifyAsset } from './plugin-release.mjs';

const bytes = Buffer.from('offline plugin candidate');
const digest = (data) => createHash('sha256').update(data).digest('hex');

async function fixture(t, category = 'image') {
  const root = await mkdtemp(join(tmpdir(), 'plug-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plugins = join(root, 'plugins');
  const version = '1.2.0';
  const id = `${category}-converter`;
  const plugin = { category, id, version, tag: `${id}-v${version}`, asset: `${id}-${version}-windows-x64.demon` };
  const runtime = (kind) => ({ size: bytes.length, sha256: digest(bytes), ...(kind === 'document' ? { format: 'tar.xz' } : {}) });
  const base = (kind) => ({
    schema: 1, id: `${kind}-converter`, version: '1.0.0', name: `${kind} converter`, description: 'Converts sample files', category: kind,
    routes: [kind === 'image' ? { engine: 'imagemagick', inputs: ['jpg'], outputs: ['png'] }
      : { engine: 'libreoffice', inputs: ['docx'], outputs: ['pdf'] }],
  });
  const release = (kind) => ({ ...base(kind), schema: 2, version, runtime: runtime(kind) });
  const other = release(category === 'image' ? 'document' : 'image');
  for (const kind of ['image', 'document']) {
    const folder = join(plugins, 'packages', `${kind}-converter`);
    await mkdir(folder, { recursive: true });
    const rate = kind === 'image' ? { source: 'fixed', unit_points: 10 } : { source: 'operator' };
    await writeFile(join(folder, 'pricing.json'), JSON.stringify({ schema: 1, revision: 1, model: 'per_unit', currency: 'points', unit: kind, rate }));
    // Simulate a prior publication in the other category, independent of the real catalog.
    const baseline = kind === other.category ? other : base(kind);
    await writeFile(join(folder, `${baseline.version}.demon`), JSON.stringify(baseline));
  }
  await writeFile(join(plugins, 'runtime-versions.json'), JSON.stringify({ image: version, document: version }));
  const builder = join(plugins, 'build-index.mjs');
  await copyFile(new URL('../plugins/build-index.mjs', import.meta.url), builder);
  execFileSync(process.execPath, [builder]);
  const manifest = release(category);
  const output = join(root, 'candidate');
  await mkdir(output);
  await writeFile(join(output, plugin.asset), bytes);
  await writeFile(join(output, `${id}-${version}.metadata.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, plugins, output, plugin, manifest, other };
}

for (const category of ['image', 'document']) {
  test(`${category} candidate passes integrity, descriptor and isolated-index checks`, async (t) => {
    const { root, plugins, output, plugin, manifest } = await fixture(t, category);
    const indexBefore = await readFile(join(plugins, 'index.json'));
    const pricingBefore = await readFile(join(plugins, 'pricing-index.json'));
    const result = await validateBuild(root, plugin, output);
    assert.deepEqual(result.manifest, manifest);
    assert.equal(result.archive, join(output, plugin.asset));
    assert.deepEqual(await readFile(join(plugins, 'index.json')), indexBefore);
    assert.deepEqual(await readFile(join(plugins, 'pricing-index.json')), pricingBefore);
  });
}

test('a corrupted candidate is rejected without updating public index files', async (t) => {
  const { root, plugins, output, plugin, manifest } = await fixture(t);
  const indexBefore = await readFile(join(plugins, 'index.json'));
  manifest.runtime.sha256 = '0'.repeat(64);
  await writeFile(join(output, `${plugin.id}-${plugin.version}.metadata.json`), JSON.stringify(manifest));
  await assert.rejects(validateBuild(root, plugin, output), /does not match the declared byte count and SHA-256/);
  assert.deepEqual(await readFile(join(plugins, 'index.json')), indexBefore);
});

test('tag guard accepts only the reviewed direct commit and explicitly allowed absence', async () => {
  const plugin = { tag: 'image-converter-v1.2.0' };
  const expected = 'a'.repeat(40);
  const resolve = (object) => async () => ({ object });
  await checkTag(resolve({ type: 'commit', sha: expected }), plugin, expected);
  await assert.rejects(checkTag(resolve({ type: 'commit', sha: 'b'.repeat(40) }), plugin, expected), /conflicts with the reviewed Release/);
  await assert.rejects(checkTag(resolve({ type: 'tag', sha: expected }), plugin, expected), /conflicts with the reviewed Release/);
  await checkTag(async () => null, plugin, expected, { allowMissing: true });
  await assert.rejects(checkTag(async () => null, plugin, expected), /conflicts with the reviewed Release/);
  await assert.rejects(checkTag(resolve({ type: 'commit', sha: expected }), plugin, null), /conflicts with the reviewed Release/);
});

test('approval requires a separately configured reviewer on this run and environment', async () => {
  const policy = { id: 7, reviewers: new Set([42]) };
  const context = { run: '1234', actors: new Set(['publisher']) };
  const environments = [{ id: 7, name: 'plugin-release-approval' }];
  const decision = (user, state = 'approved') => ({ state, environments, user });
  const apiFor = (approvals) => async (url) => {
    assert.equal(url, 'https://api.github.com/repos/Y-Heng/imagine-releases/actions/runs/1234/approvals');
    return approvals;
  };
  await verifyApproval(apiFor([decision({ id: 42, login: 'independent' })]), policy, context);
  for (const approvals of [
    [],
    [decision({ id: 1, login: 'publisher' })],
    [decision({ id: 42, login: 'Publisher' })],
    [decision({ id: 99, login: 'unconfigured' })],
    [decision({ id: 42, login: 'independent' }, 'rejected')],
    [decision({ id: 42, login: 'independent' }, 'rejected'), decision({ id: 42, login: 'independent' })],
    [{ ...decision({ id: 42, login: 'independent' }), environments: [{ id: 8, name: 'other' }] }],
  ]) {
    await assert.rejects(verifyApproval(apiFor(approvals), policy, context), /No independent approval/);
  }
});

test('anonymous asset response must match declared bytes and stay on GitHub hosts', async () => {
  const plugin = { id: 'image-converter', version: '1.2.0', tag: 'image-converter-v1.2.0', asset: 'image-converter-1.2.0-windows-x64.demon' };
  const runtime = { size: bytes.length, sha256: digest(bytes) };
  const release = { draft: false, assets: [{ id: 1, name: plugin.asset, size: bytes.length, state: 'uploaded' }] };
  const record = { manifest: { runtime } };
  const response = (body) => async (url, options) => {
    assert.equal(url.href, `https://github.com/Y-Heng/imagine-releases/releases/download/${plugin.tag}/${plugin.asset}`);
    assert.equal(options.headers.Authorization, undefined);
    return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  };
  const changed = Buffer.alloc(bytes.length, 0);
  await assert.rejects(verifyAsset({}, plugin, release, record, response(changed)), /does not match the declared byte count and SHA-256/);
  await assert.rejects(verifyAsset({}, plugin, { ...release, assets: [{ ...release.assets[0], size: bytes.length + 1 }] }, record, response(bytes)), /exactly the expected uploaded/);
  await assert.rejects(verifyAsset({}, plugin, release, record, async () => new Response(null, {
    status: 302, headers: { location: 'https://example.org/payload' },
  })), /outside the allowed GitHub download hosts/);
});

async function stagedRelease(t, category) {
  const { root, output, plugin, manifest, other } = await fixture(t, category);
  const repo = 'Y-Heng/imagine-releases';
  const api = `https://api.github.com/repos/${repo}`;
  const sha = 'a'.repeat(40);
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_ACTOR: 'publisher', GITHUB_TRIGGERING_ACTOR: 'publisher', GH_TOKEN: 'mock-token',
    GITHUB_STEP_SUMMARY: join(root, 'summary'), GITHUB_OUTPUT: join(root, 'outputs'),
    LICENSE_EVIDENCE_URL: 'https://example.org/license', COMPATIBILITY_EVIDENCE_URL: 'https://example.org/compatibility',
    COMPATIBLE_DESKTOP_VERSION: '1.7.2',
  };
  const environment = { id: 7, name: 'plugin-release-approval' };
  const reviewer = { id: 42, login: 'independent' };
  const endpoint = `${api}/environments/${environment.name}`;
  const downloadUrl = `https://github.com/${repo}/releases/download/${plugin.tag}/${plugin.asset}`;
  const state = { approved: true, publicBytes: bytes, commits: [] };
  await writeFile(join(root, 'updates.json'), JSON.stringify([{ version: env.COMPATIBLE_DESKTOP_VERSION }]));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    switch (`${options.method ?? 'GET'} ${url}`) {
      case `GET ${api}/git/ref/heads/main`: return Response.json({ object: { sha } });
      case `GET ${endpoint}`: return Response.json({
        ...environment,
        protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User', reviewer }] }],
        deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
      });
      case `GET ${endpoint}/deployment-branch-policies`:
        return Response.json({ total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] });
      case `GET ${api}/releases/tags/v1.7.2`: return Response.json({ draft: false, prerelease: false });
      case `GET ${api}/releases?per_page=100&page=1`: return Response.json([]);
      case `GET ${api}/git/ref/tags/${plugin.tag}`:
        return state.release?.draft === false ? Response.json({ object: { type: 'commit', sha } }) : new Response(null, { status: 404 });
      case `POST ${api}/releases`:
        state.release = { ...JSON.parse(options.body), id: 12, assets: [] };
        return Response.json(state.release, { status: 201 });
      case `POST https://uploads.github.com/repos/${repo}/releases/12/assets?name=${plugin.asset}`: {
        const chunks = [];
        for await (const chunk of options.body) chunks.push(chunk);
        state.draftBytes = Buffer.concat(chunks);
        state.release.assets.push({ id: 3, name: plugin.asset, size: state.draftBytes.length, state: 'uploaded' });
        return Response.json(state.release.assets[0], { status: 201 });
      }
      case `GET ${api}/releases/12`: return Response.json(state.release);
      case `GET ${api}/releases/assets/3`:
        assert.equal(options.headers.Authorization, 'Bearer mock-token');
        return new Response(state.draftBytes);
      case `GET ${api}/actions/runs/1234/approvals`:
        return Response.json(state.approved ? [{ state: 'approved', user: reviewer, environments: [environment] }] : []);
      case `PATCH ${api}/releases/12`:
        Object.assign(state.release, JSON.parse(options.body));
        return Response.json(state.release);
      case `GET ${downloadUrl}`:
        assert.equal(state.release.draft, false);
        assert.equal(options.headers.Authorization, undefined);
        return new Response(state.publicBytes);
      case 'POST https://api.github.com/graphql':
        state.commits.push(JSON.parse(options.body).variables.input);
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40) } } } });
      default: throw new Error(`Unexpected test request: ${options.method ?? 'GET'} ${url}`);
    }
  });
  await runRelease('stage', plugin.category, { root, env, build: (_root, _plugin, dir) => cp(output, dir, { recursive: true }) });
  assert.equal(state.release.draft, true);
  assert.deepEqual(state.commits, []);
  const outputs = Object.fromEntries((await readFile(env.GITHUB_OUTPUT, 'utf8')).trim().split('\n').map((line) => line.split('=')));
  const publish = (overrides) => runRelease('publish', plugin.category, { root, env: {
    ...env, STAGED_RELEASE_ID: outputs.release_id, STAGED_RECORD_SHA256: outputs.record_sha256, ...overrides,
  } });
  return { state, publish, plugin, manifest, other, sha };
}

for (const category of ['image', 'document']) {
  test(`approved ${category} candidate preserves the other published plugin and does not become Latest`, async (t) => {
    const { state, publish, plugin, manifest, other, sha } = await stagedRelease(t, category);
    await publish();
    assert.equal(state.release.draft, false);
    assert.equal(state.release.make_latest, 'false');
    assert.equal(state.commits.length, 1);
    const [commit] = state.commits;
    assert.equal(commit.expectedHeadOid, sha);
    const files = new Map(commit.fileChanges.additions.map(({ path, contents }) => [path, JSON.parse(Buffer.from(contents, 'base64'))]));
    assert.deepEqual([...files.keys()], [`plugins/packages/${plugin.id}/${plugin.version}.demon`, 'plugins/index.json']);
    assert.deepEqual(files.get(`plugins/packages/${plugin.id}/${plugin.version}.demon`), manifest);
    const index = files.get('plugins/index.json').plugins;
    assert.deepEqual(index.find((entry) => entry.manifest.id === plugin.id).manifest, manifest);
    assert.deepEqual(index.find((entry) => entry.manifest.id === other.id).manifest, other);
  });
}

test('re-run, changed record and missing approval cannot publish; bad anonymous bytes cannot update the catalog', async (t) => {
  const { state, publish } = await stagedRelease(t);
  await assert.rejects(publish({ GITHUB_RUN_ATTEMPT: '2' }), /fresh manual/);
  await assert.rejects(publish({ STAGED_RECORD_SHA256: '0'.repeat(64) }), /candidate record changed/);
  state.approved = false;
  await assert.rejects(publish(), /No independent approval/);
  assert.equal(state.release.draft, true);
  state.approved = true;
  state.publicBytes = Buffer.alloc(bytes.length);
  await assert.rejects(publish(), /Anonymous download does not match the declared byte count and SHA-256/);
  assert.deepEqual(state.commits, []);
});
