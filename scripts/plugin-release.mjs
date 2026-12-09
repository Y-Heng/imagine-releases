import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = 'Y-Heng/imagine-releases';
const API = `https://api.github.com/repos/${REPO}`;
const ENVIRONMENT = 'plugin-release-approval';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PUBLIC_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const REVIEW_RECORD = '\n<!-- imagine-plugin-candidate\n';
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function spec(root, category) {
  if (category !== 'image' && category !== 'document') throw new Error('Select image or document.');
  const version = (await json(join(root, 'plugins/runtime-versions.json')))[category];
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error(`Invalid ${category} runtime version.`);
  const id = `${category}-converter`;
  return { category, id, version, tag: `${id}-v${version}`, asset: `${id}-${version}-windows-x64.demon` };
}

function command(file, args, options) {
  const result = spawnSync(file, args, { stdio: 'inherit', windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${file} failed (${result.signal ?? result.status}).`);
}

async function temporary(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try { return await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function verifyBytes(stream, expected, label) {
  const digest = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > expected.size) throw new Error(`${label} exceeds the declared byte count.`);
    digest.update(chunk);
  }
  if (size !== expected.size || digest.digest('hex') !== expected.sha256) {
    throw new Error(`${label} does not match the declared byte count and SHA-256.`);
  }
}

// Build the proposed indexes outside the checkout. The existing builder remains the manifest and tariff authority.
async function catalog(root, plugin, manifest) {
  const runtime = manifest?.runtime;
  if (manifest?.schema !== 2 || manifest.id !== plugin.id || manifest.category !== plugin.category || manifest.version !== plugin.version
    || !Number.isSafeInteger(runtime?.size) || runtime.size < 1 || runtime.size > 768 * 1024 * 1024
    || typeof runtime.sha256 !== 'string' || !DIGEST.test(runtime.sha256)
    || runtime.format !== (plugin.category === 'document' ? 'tar.xz' : undefined)) {
    throw new Error(`Invalid runtime descriptor for ${plugin.tag}.`);
  }
  const plugins = join(root, 'plugins');
  const relative = `packages/${plugin.id}/${plugin.version}.demon`;
  const descriptor = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  return temporary('imagine-index-', async (dir) => {
    await cp(join(plugins, 'packages'), join(dir, 'packages'), { recursive: true });
    await cp(join(plugins, 'build-index.mjs'), join(dir, 'build-index.mjs'));
    await cp(join(plugins, 'index.json'), join(dir, 'index.json'));
    await cp(join(plugins, 'pricing-index.json'), join(dir, 'pricing-index.json'));
    const build = (...args) => command(process.execPath, [join(dir, 'build-index.mjs'), ...args]);
    build('--check');
    const before = await readFile(join(dir, relative)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (before && !before.equals(descriptor)) throw new Error(`Published descriptor ${relative} would be overwritten.`);
    if (!before) await writeFile(join(dir, relative), descriptor, { flag: 'wx' });
    build();
    build('--check');
    const index = await readFile(join(dir, 'index.json'));
    if (!JSON.parse(index).plugins.some((entry) => entry.manifest.id === plugin.id && entry.manifest.version === plugin.version)) {
      throw new Error(`${plugin.tag} is not the newest version in the generated plugin index.`);
    }
    if (!(await readFile(join(dir, 'pricing-index.json'))).equals(await readFile(join(plugins, 'pricing-index.json')))) {
      throw new Error('A plugin release must not change the pricing index.');
    }
    return before ? [] : [[`plugins/${relative}`, descriptor], ['plugins/index.json', index]];
  });
}

export async function validateBuild(root, plugin, dir) {
  const manifest = await json(join(dir, `${plugin.id}-${plugin.version}.metadata.json`));
  await catalog(root, plugin, manifest);
  const archive = join(dir, plugin.asset);
  await verifyBytes(createReadStream(archive), manifest.runtime, 'Built plugin');
  return { archive, manifest };
}

function buildRuntime(root, plugin, dir) {
  const { GH_TOKEN, GITHUB_TOKEN, ...env } = process.env;
  // PowerShell 7 can pass incompatible module paths through Node to Windows PowerShell 5.1.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'PSMODULEPATH') delete env[name];
  }
  command('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'plugins/build-runtime.ps1',
    '-Category', plugin.category, '-OutputPath', dir], { cwd: root, env });
}

function releaseContext(env) {
  const { GITHUB_SHA: sha, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: triggeringActor, GH_TOKEN: token } = env;
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== REPO || env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
    || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_RUN_ATTEMPT !== '1' || !SHA.test(sha)
    || !/^\d+$/.test(env.GITHUB_RUN_ID) || !actor || !triggeringActor || !token) {
    throw new Error(`Release jobs require a fresh manual ${REPO}/main dispatch and its job token. Do not re-run an old dispatch.`);
  }
  return { sha, run: env.GITHUB_RUN_ID, token, actors: new Set([actor.toLowerCase(), triggeringActor.toLowerCase()]) };
}

function evidenceFrom(env) {
  const evidenceUrl = (text) => {
    const url = typeof text === 'string' && text.length <= 512 && !/[\s\p{Cc}<>`\\]/u.test(text) && URL.parse(text);
    if (!url || url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Provide two public HTTPS evidence URLs, without credentials: redistribution and desktop compatibility.');
    }
    return url.href;
  };
  if (!VERSION.test(env.COMPATIBLE_DESKTOP_VERSION)) throw new Error('Provide the stable desktop version tested with this plugin.');
  return { license: evidenceUrl(env.LICENSE_EVIDENCE_URL), compatibility: evidenceUrl(env.COMPATIBILITY_EVIDENCE_URL), desktop: env.COMPATIBLE_DESKTOP_VERSION };
}

function github(token) {
  const auth = { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' };
  return async (url, { method = 'GET', data, archive, size, missing = false } = {}) => {
    const response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(archive ? 600_000 : 60_000),
      headers: { ...auth, Accept: 'application/vnd.github+json', ...(archive
        ? { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) }
        : data ? { 'Content-Type': 'application/json' } : {}) },
      ...(archive ? { body: createReadStream(archive), duplex: 'half' } : data ? { body: JSON.stringify(data) } : {}),
    });
    if (missing && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub ${method} ${new URL(url).pathname}: HTTP ${response.status}. ${(await response.text()).slice(0, 500)}`);
    return response.json();
  };
}

async function assertMain(api, sha) {
  if ((await api(`${API}/git/ref/heads/main`)).object?.sha !== sha) {
    throw new Error('main advanced. Start a new run from current main and review it again; the catalog was not changed.');
  }
}

export async function approvalPolicy(api, actors) {
  const endpoint = `${API}/environments/${ENVIRONMENT}`;
  const environment = await api(endpoint, { missing: true });
  const rule = environment?.protection_rules?.find(({ type }) => type === 'required_reviewers');
  if (!Number.isSafeInteger(environment?.id) || rule?.prevent_self_review !== true || !rule.reviewers?.length
    || rule.reviewers.some(({ type, reviewer }) => type !== 'User' || !reviewer?.login || !Number.isSafeInteger(reviewer.id))
    || !rule.reviewers.some(({ reviewer }) => !actors.has(reviewer.login.toLowerCase()))) {
    throw new Error(`Configure ${ENVIRONMENT} with independent individual required reviewers and Prevent self-review.`);
  }
  const branches = environment.deployment_branch_policy;
  if (branches?.custom_branch_policies !== true || branches.protected_branches !== false) {
    throw new Error(`${ENVIRONMENT} must allow only the main branch.`);
  }
  const policies = await api(`${endpoint}/deployment-branch-policies`);
  if (policies.total_count !== 1 || policies.branch_policies?.[0]?.name !== 'main' || policies.branch_policies[0].type !== 'branch') {
    throw new Error(`${ENVIRONMENT} must allow only the main branch, no tags.`);
  }
  return { id: environment.id, reviewers: new Set(rule.reviewers.map(({ reviewer }) => reviewer.id)) };
}

export async function verifyApproval(api, policy, context) {
  const approvals = await api(`${API}/actions/runs/${context.run}/approvals`);
  const isEnvironment = ({ id, name }) => id === policy.id && name === ENVIRONMENT;
  const approved = approvals.some(({ state, environments, user }) => state === 'approved'
    && environments.some(isEnvironment) && policy.reviewers.has(user?.id)
    && user.login && !context.actors.has(user.login.toLowerCase()));
  if (!approved || approvals.some(({ state, environments }) => state === 'rejected' && environments.some(isEnvironment))) {
    throw new Error('No independent approval for this workflow run, or a reviewer rejected it. Start a fresh run after rejection.');
  }
}

async function verifyDesktop(root, api, version) {
  if (!(await json(join(root, 'updates.json'))).some((entry) => entry.version === version)) {
    throw new Error(`Desktop ${version} is not in the official update history.`);
  }
  const release = await api(`${API}/releases/tags/v${version}`, { missing: true });
  if (release?.draft !== false || release.prerelease !== false) throw new Error(`Desktop v${version} must already be publicly released as stable.`);
}

async function findRelease(api, tag) {
  // The tag endpoint only promises published releases. Authenticated listing also returns drafts.
  let release;
  for (let page = 1; ; page++) {
    const releases = await api(`${API}/releases?per_page=100&page=${page}`);
    for (const candidate of releases) {
      if (candidate.tag_name !== tag) continue;
      if (release) throw new Error(`Multiple Releases use ${tag}; resolve the conflict without replacing any public asset.`);
      release = candidate;
    }
    if (releases.length < 100) return release;
  }
}

function releaseNotes(record) {
  const data = JSON.stringify(record).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return `映想 Windows x64 官方插件。可在「插件中心」在线安装，也可导入本页的 .demon。\n\n- 第三方许可、对应源码和构建材料：<${record.license}>\n- 桌面 v${record.desktop} 兼容性验证：<${record.compatibility}>\n\n${REVIEW_RECORD}${data}\n-->`;
}

async function readCandidate(root, plugin, release, evidence, context) {
  if (release?.tag_name !== plugin.tag || release.prerelease !== false || typeof release.draft !== 'boolean' || !Number.isSafeInteger(release.id)) {
    throw new Error(`Missing or unexpected Release for ${plugin.tag}.`);
  }
  const text = release.body?.split(REVIEW_RECORD)[1]?.split('\n-->')[0];
  if (!text) throw new Error(`Release ${plugin.tag} was not staged by this workflow. It will not be replaced.`);
  const record = JSON.parse(text);
  if (typeof record?.source !== 'string' || !SHA.test(record.source) || record.license !== evidence.license
    || record.compatibility !== evidence.compatibility || record.desktop !== evidence.desktop
    || (release.draft && record.source !== context.sha)) {
    throw new Error(`Release ${plugin.tag} does not match the current build or review inputs. Its attachment will not be replaced.`);
  }
  const files = await catalog(root, plugin, record.manifest);
  return { record, fingerprint: createHash('sha256').update(release.body).digest('hex'), files };
}

export async function checkTag(api, plugin, expected, { allowMissing = false } = {}) {
  const ref = await api(`${API}/git/ref/tags/${plugin.tag}`, { missing: true });
  if (ref === null ? expected !== null && !allowMissing : ref.object?.type !== 'commit' || ref.object.sha !== expected) {
    throw new Error(`Tag ${plugin.tag} conflicts with the reviewed Release. Do not overwrite the tag or attachment.`);
  }
}

export async function verifyAsset(context, plugin, release, record, fetchAsset = fetch) {
  const runtime = record.manifest.runtime;
  const [asset] = release.assets ?? [];
  if (release.assets?.length !== 1 || asset.name !== plugin.asset || asset.size !== runtime.size
    || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id)) {
    throw new Error(`${plugin.tag} does not contain exactly the expected uploaded ${plugin.asset}.`);
  }
  const label = release.draft ? 'Draft attachment' : 'Anonymous download';
  const signal = AbortSignal.timeout(600_000);
  let url = new URL(release.draft ? `${API}/releases/assets/${asset.id}` : `https://github.com/${REPO}/releases/download/${plugin.tag}/${plugin.asset}`);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password
      || !(PUBLIC_HOSTS.has(url.hostname) || (hop === 0 && release.draft && url.hostname === 'api.github.com'))) {
      throw new Error(`${label} redirected outside the allowed GitHub download hosts.`);
    }
    const headers = hop === 0 && release.draft
      ? { Authorization: `Bearer ${context.token}`, Accept: 'application/octet-stream', 'X-GitHub-Api-Version': '2022-11-28' }
      : { 'User-Agent': 'Imagine-Windows-Plugins' };
    const response = await fetchAsset(url, { headers, redirect: 'manual', signal });
    const location = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200 || !response.body) throw new Error(`${label} returned HTTP ${response.status}.`);
    const length = response.headers.get('content-length');
    if (length !== null && length !== String(runtime.size)) throw new Error(`${label} returned an unexpected Content-Length.`);
    await verifyBytes(response.body, runtime, label);
    return;
  }
  throw new Error(`${label} returned too many redirects.`);
}

async function stage(root, plugin, evidence, context, api, env, build) {
  let release = await findRelease(api, plugin.tag);
  if (!release) {
    await checkTag(api, plugin, null);
    release = await temporary('imagine-runtime-', async (dir) => {
      await build(root, plugin, dir);
      const { archive, manifest } = await validateBuild(root, plugin, dir);
      await assertMain(api, context.sha);
      const draft = await api(`${API}/releases`, { method: 'POST', data: {
        tag_name: plugin.tag, target_commitish: context.sha, name: `${manifest.name} v${plugin.version}`,
        draft: true, prerelease: false, make_latest: 'false', body: releaseNotes({ manifest, source: context.sha, ...evidence }),
      } });
      if (draft.draft !== true || draft.prerelease !== false || draft.tag_name !== plugin.tag || !Number.isSafeInteger(draft.id)) {
        throw new Error(`GitHub did not create the expected unpublished draft for ${plugin.tag}.`);
      }
      // GitHub may defer creating the tag until publication. In that case the draft must pin the reviewed SHA.
      await checkTag(api, plugin, context.sha, { allowMissing: draft.target_commitish === context.sha });
      const upload = `https://uploads.github.com/repos/${REPO}/releases/${draft.id}/assets?name=${plugin.asset}`;
      await api(upload, { method: 'POST', archive, size: manifest.runtime.size });
      return api(`${API}/releases/${draft.id}`);
    });
  }
  const { record, fingerprint } = await readCandidate(root, plugin, release, evidence, context);
  await checkTag(api, plugin, record.source, { allowMissing: release.draft && release.target_commitish === record.source });
  await verifyAsset(context, plugin, release, record);
  const state = release.draft ? 'Unpublished draft' : 'Already public; catalog recovery only';
  const summary = `## ${plugin.tag}\n\n${state}: ${record.manifest.runtime.size} bytes, SHA-256 \`${record.manifest.runtime.sha256}\`. [Open Releases](https://github.com/${REPO}/releases).\n\n` +
    `- [Redistribution review and source/build materials](<${record.license}>)\n` +
    `- [Compatibility tests for stable desktop v${record.desktop}](<${record.compatibility}>)\n\n` +
    `A configured independent reviewer must approve this exact workflow run after checking redistribution rights, corresponding source/build materials, and desktop compatibility.`;
  await appendFile(env.GITHUB_STEP_SUMMARY, summary);
  await appendFile(env.GITHUB_OUTPUT, `release_id=${release.id}\nrecord_sha256=${fingerprint}\n`);
  console.log(`${state}: ${plugin.tag}; SHA-256 ${record.manifest.runtime.sha256}`);
}

async function publish(root, plugin, evidence, context, api, env, policy) {
  if (!/^\d+$/.test(env.STAGED_RELEASE_ID) || !DIGEST.test(env.STAGED_RECORD_SHA256)) throw new Error('Missing verified staging outputs.');
  const release = await api(`${API}/releases/${env.STAGED_RELEASE_ID}`);
  const { record, fingerprint, files } = await readCandidate(root, plugin, release, evidence, context);
  if (fingerprint !== env.STAGED_RECORD_SHA256) throw new Error('The candidate record changed after staging.');
  await verifyApproval(api, policy, context);
  await verifyAsset(context, plugin, release, record);
  if (release.draft) {
    await assertMain(api, context.sha);
    await checkTag(api, plugin, record.source, { allowMissing: release.target_commitish === record.source });
    const published = await api(`${API}/releases/${release.id}`, { method: 'PATCH', data: {
      draft: false, make_latest: 'false', target_commitish: record.source,
    } });
    if (published.draft !== false || published.prerelease !== false || published.tag_name !== plugin.tag || published.id !== release.id) {
      throw new Error(`GitHub did not publish the expected stable Release for ${plugin.tag}.`);
    }
    if (published.body !== release.body) throw new Error('Release notes changed during publication. The catalog was not updated.');
    await checkTag(api, plugin, record.source);
    await verifyAsset(context, plugin, published, record);
  } else {
    await checkTag(api, plugin, record.source);
  }
  console.log(`Verified ${plugin.tag} at the anonymous desktop download URL.`);
  if (!files.length) return;

  const result = await api('https://api.github.com/graphql', { method: 'POST', data: {
    query: 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
    variables: { input: {
      branch: { repositoryNameWithOwner: REPO, branchName: 'main' }, expectedHeadOid: context.sha,
      message: { headline: `chore(plugins): release ${plugin.tag}` },
      fileChanges: { additions: files.map(([path, bytes]) => ({ path, contents: bytes.toString('base64') })) },
    } },
  } });
  const oid = result.data?.createCommitOnBranch?.commit?.oid;
  if (result.errors?.length || !oid) {
    throw new Error(`Catalog commit failed; the verified Release was left untouched. ${result.errors?.map(({ message }) => message).join('; ') ?? 'No commit returned.'}`);
  }
  console.log(`Plugin descriptor and install index committed together to main: ${oid}`);
}

export async function runRelease(mode, category, { root = ROOT, env = process.env, build = buildRuntime, output } = {}) {
  const plugin = await spec(root, category);
  if (mode === 'build' || mode === 'validate') {
    const validate = async (dir) => {
      const { manifest } = await validateBuild(root, plugin, dir);
      console.log(`Validated ${plugin.tag}: ${manifest.runtime.size} bytes, SHA-256 ${manifest.runtime.sha256}. No upload.`);
    };
    if (mode === 'validate') return validate(resolve(output ?? join(root, 'plugins/dist')));
    return temporary('imagine-runtime-', async (dir) => { await build(root, plugin, dir); await validate(dir); });
  }
  if (mode !== 'stage' && mode !== 'publish') throw new Error('Usage: node scripts/plugin-release.mjs <build|validate|stage|publish> <image|document> [build-output]');
  const context = releaseContext(env);
  const evidence = evidenceFrom(env);
  const api = github(context.token);
  await assertMain(api, context.sha);
  const policy = await approvalPolicy(api, context.actors);
  await verifyDesktop(root, api, evidence.desktop);
  if (mode === 'stage') await stage(root, plugin, evidence, context, api, env, build);
  else await publish(root, plugin, evidence, context, api, env, policy);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, category, output] = process.argv.slice(2);
  runRelease(mode, category, { output }).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
