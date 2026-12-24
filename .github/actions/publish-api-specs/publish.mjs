// Publishes a folder of OpenAPI spec files as a versioned npm package on GitHub Packages.
// Plain Node 18+, no dependencies. See README.md in this folder for the version rules.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REGISTRY = 'https://npm.pkg.github.com';
const SPEC_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(yaml|yml|json)$/;
const REAL_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const RESERVED = new Set(['package.json', 'manifest.json']);

/** Lists the spec files of a folder, sorted. Throws if the folder holds anything else. */
export function listSpecFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length === 0) throw new Error(`No spec files in ${dir}`);
  for (const entry of entries) {
    if (!entry.isFile() || !SPEC_FILE.test(entry.name) || RESERVED.has(entry.name)) {
      throw new Error(`${entry.name} is not a spec file. ${dir} may hold only .yaml, .yml or .json files.`);
    }
    if (fs.statSync(path.join(dir, entry.name)).size === 0) throw new Error(`${entry.name} is empty`);
    assertOpenApi(dir, entry.name);
  }
  return entries.map(entry => entry.name).sort();
}

/**
 * Throws unless the file is an OpenAPI document, so an error page or a broken download is never published.
 * JSON must parse; YAML is only checked for a top-level "openapi" or "swagger" key (there is no YAML parser here).
 */
export function assertOpenApi(dir, name) {
  const text = fs.readFileSync(path.join(dir, name), 'utf8');
  const invalid = why => new Error(`${name} is not an OpenAPI document: ${why}`);
  const noVersionKey = 'it has no top-level "openapi" or "swagger"';
  if (name.endsWith('.json') || text.trimStart().startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw invalid(`it does not parse as JSON (${error.message})`);
    }
    if (!parsed || typeof parsed !== 'object' || !(parsed.openapi || parsed.swagger)) throw invalid(noVersionKey);
    return;
  }
  if (!/^["']?(openapi|swagger)["']?\s*:/m.test(text)) throw invalid(noVersionKey);
}

/** One hash over every file name and its bytes, so a rename or an edit both change it. */
export function hashSpecFiles(dir, files) {
  const hash = createHash('sha256');
  for (const name of files) {
    const fileHash = createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
    hash.update(`${name}\n${fileHash}\n`);
  }
  return hash.digest('hex');
}

/** Real versions (x.y.z only) from a list of published versions, lowest first. */
export function realVersions(versions) {
  return versions
    .map(version => REAL_VERSION.exec(version))
    .filter(Boolean)
    .map(match => match.slice(1).map(Number))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
    .map(parts => parts.join('.'));
}

const MAX_PATCH = 99;
const MAX_MINOR = 99;

/**
 * 1.0.0 for a new package, otherwise one step after the highest real version.
 * The last and the middle number each run 0 to 99: 1.0.99 -> 1.1.0, 1.99.99 -> 2.0.0.
 */
export function nextRealVersion(versions) {
  const latest = realVersions(versions).pop();
  if (!latest) return '1.0.0';
  const [major, minor, patch] = latest.split('.').map(Number);
  if (patch < MAX_PATCH) return `${major}.${minor}.${patch + 1}`;
  if (minor < MAX_MINOR) return `${major}.${minor + 1}.0`;
  return `${major + 1}.0.0`;
}

/** A branch name made safe for a version: letters, digits and hyphens, at most 40 characters. */
export function branchSlug(branch) {
  const slug = branch.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  if (!slug) throw new Error(`Cannot make a version name from branch "${branch}"`);
  return slug;
}

export const HOTFIX = 'hotfix';

/**
 * Decides what to publish.
 *
 * Real version (the next x.y.z): a default-branch build of its own latest commit, under "latest", or a build with
 * realVersion set. A real version for one specific commit is a hotfix and goes under "hotfix", so "latest" always
 * names a default-branch build. `previous` is the newest real version from the same source ({ version, hash, commit }):
 * nothing is published when it holds the same files, or when a default-branch build is older than it (a re-run).
 *
 * Otherwise a branch version under "branch", or nothing if that branch commit is already published:
 * "<next real version>-<branch>-<commit>", or "<next real version>-commit-<commit>" for a specific commit.
 * A pull request never counts as a default-branch build, whatever its branch is called.
 */
export function decideVersion({
  versions,
  branch,
  defaultBranch,
  commit,
  hash,
  previous,
  realVersion = false,
  specificCommit = false,
  pullRequest = false,
  isAncestor = () => true,
}) {
  const next = nextRealVersion(versions);
  const onDefaultBranch = branch === defaultBranch && !pullRequest;
  if (realVersion || (onDefaultBranch && !specificCommit)) {
    const hotfix = realVersion && specificCommit;
    const tag = hotfix ? HOTFIX : 'latest';
    if (previous && previous.hash === hash) {
      return { publish: false, version: previous.version, tag, reason: `${previous.version} already holds these spec files` };
    }
    if (!hotfix && previous?.commit && previous.commit !== commit && !isAncestor(previous.commit, commit)) {
      const reason = `${previous.version} was built from ${previous.commit.slice(0, 8)}, which is not part of ${commit.slice(0, 8)}. This is a run for an older commit.`;
      return { publish: false, version: previous.version, tag, reason };
    }
    return { publish: true, version: next, tag };
  }
  const suffix = `${specificCommit ? 'commit' : branchSlug(branch)}-${commit.slice(0, 8)}`;
  // The number in front changes when a real version lands in between, so match on the branch and commit part.
  const existing = versions.find(version => /^\d+\.\d+\.\d+-(.+)$/.exec(version)?.[1] === suffix);
  if (existing) {
    return { publish: false, version: existing, tag: 'branch', reason: `${existing} is already published` };
  }
  return { publish: true, version: `${next}-${suffix}`, tag: 'branch' };
}

/**
 * Where a build comes from, recorded in manifest.json:
 * "hotfix" (a real version for one specific commit), "default-branch", "commit" or "branch".
 */
export function buildSource({ real, realVersion, specificCommit }) {
  if (realVersion && specificCommit) return HOTFIX;
  if (real) return 'default-branch';
  return specificCommit ? 'commit' : 'branch';
}

/** Writes the package folder: the spec files, package.json, manifest.json and a README. */
export function buildPackage({ outDir, specDir, files, name, version, repository, branch, commit, hash, source }) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const file of files) fs.copyFileSync(path.join(specDir, file), path.join(outDir, file));
  const packageJson = {
    name,
    version,
    description: `OpenAPI spec files published from ${repository}`,
    repository: { type: 'git', url: `git+https://github.com/${repository}.git` },
    publishConfig: { registry: REGISTRY },
    files: [...files, 'manifest.json'],
  };
  const manifest = { name, version, repository, source, branch, commit, hash, files };
  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(outDir, 'README.md'),
    `# ${name}\n\nOpenAPI spec files from ${repository}, commit ${commit}${branch ? ` on branch ${branch}` : ''}.\n${
      source === HOTFIX ? '\n**Hotfix build:** published as a real version from one specific commit, not from the default branch.\n' : ''
    }\nFiles: ${files.join(', ')}\n`,
  );
}

function npmRunner(userConfig) {
  return (args, options = {}) =>
    execFileSync('npm', [...args, '--userconfig', userConfig, '--registry', REGISTRY], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
}

/** Published versions of the package. An unknown package has none. */
export function publishedVersions(npm, name) {
  try {
    const parsed = JSON.parse(npm(['view', name, 'versions', '--json']));
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (error) {
    const output = `${error.stdout || ''}${error.stderr || ''}`;
    if (/E404|404 Not Found/.test(output)) return [];
    throw new Error(`Could not read the versions of ${name}: ${output.trim() || error.message}`);
  }
}

/** The manifest of a published version. */
export function publishedManifest(npm, name, version, workDir) {
  const dir = fs.mkdtempSync(path.join(workDir, 'published-'));
  npm(['pack', `${name}@${version}`, '--pack-destination', dir]);
  const tarball = fs.readdirSync(dir).find(file => file.endsWith('.tgz'));
  execFileSync('tar', ['-xzf', path.join(dir, tarball), '-C', dir, 'package/manifest.json']);
  return JSON.parse(fs.readFileSync(path.join(dir, 'package', 'manifest.json'), 'utf8'));
}

/** Source of a published real version. Before "source" was recorded, a real version with no branch was a hotfix. */
export function manifestSource(manifest) {
  return manifest.source || (manifest.branch ? 'default-branch' : HOTFIX);
}

const LOOKBACK = 20;

/**
 * The newest real version published from the given source, as { version, hash, commit }.
 * Default-branch and hotfix builds are compared only with their own line, so a hotfix in between
 * does not make an unchanged default branch publish again, and the other way round.
 */
export function previousOfSource(npm, name, versions, source, workDir) {
  for (const version of realVersions(versions).reverse().slice(0, LOOKBACK)) {
    const manifest = publishedManifest(npm, name, version, workDir);
    if (manifestSource(manifest) === source) return { version, hash: manifest.hash, commit: manifest.commit };
  }
  return undefined;
}

const COMPARE_SCRIPT = `
const response = await fetch(process.env.COMPARE_URL, {
  headers: { authorization: 'Bearer ' + process.env.COMPARE_TOKEN, accept: 'application/vnd.github+json' },
});
if (!response.ok) {
  console.error('HTTP ' + response.status);
  process.exit(1);
}
console.log((await response.json()).status);
`;

/**
 * Returns isAncestor(base, head): true when base is head or one of its ancestors.
 * Asked from the GitHub API, since the checkout of a workflow is usually shallow. The token needs "contents: read".
 */
export function githubIsAncestor(env) {
  return (base, head) => {
    const url = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.REPOSITORY}/compare/${base}...${head}?per_page=1`;
    try {
      const status = execFileSync(process.execPath, ['--input-type=module', '-e', COMPARE_SCRIPT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, COMPARE_URL: url, COMPARE_TOKEN: env.NODE_AUTH_TOKEN || '' },
      }).trim();
      return status === 'ahead' || status === 'identical';
    } catch (error) {
      const output = `${error.stderr || ''}`.trim() || error.message;
      throw new Error(`Could not check that ${base.slice(0, 8)} is part of ${head.slice(0, 8)} (${output}). Nothing was published.`);
    }
  };
}

export function run(env, { log = console.log, npm: injectedNpm, isAncestor = githubIsAncestor(env) } = {}) {
  const required = ['PACKAGE_NAME', 'SPEC_DIR', 'DEFAULT_BRANCH', 'BRANCH', 'COMMIT', 'REPOSITORY'];
  for (const key of required) if (!env[key]) throw new Error(`${key} is not set`);
  const name = env.PACKAGE_NAME;
  const owner = env.REPOSITORY.split('/')[0];
  if (!name.startsWith(`@${owner}/`)) throw new Error(`${name} must be in the @${owner} scope`);
  const dryRun = env.DRY_RUN === 'true';
  const specificCommit = env.SPECIFIC_COMMIT === 'true';
  const realVersion = env.REAL_VERSION === 'true';
  // A pull request is never a default-branch build, even from a branch (or fork branch) with the same name.
  const pullRequest = (env.EVENT_NAME || '').startsWith('pull_request');
  const onDefaultBranch = env.BRANCH === env.DEFAULT_BRANCH && !pullRequest;
  if (specificCommit && !/^[0-9a-f]{40}$/.test(env.COMMIT)) {
    throw new Error(`"${env.COMMIT}" is not a full commit id (40 characters)`);
  }
  // Real versions are counted per run group of the default branch; a run from another branch could take the same number.
  if (realVersion && !onDefaultBranch) {
    throw new Error(
      `A real version can only be published by a run started from ${env.DEFAULT_BRANCH}, not from ${pullRequest ? 'a pull request' : env.BRANCH}`,
    );
  }
  const real = realVersion || (onDefaultBranch && !specificCommit);
  const source = buildSource({ real, realVersion, specificCommit });

  const workDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'api-specs-'));
  const userConfig = path.join(workDir, '.npmrc');
  // The token is read from the environment by npm; it is never written to disk.
  fs.writeFileSync(userConfig, `//npm.pkg.github.com/:_authToken=\${NODE_AUTH_TOKEN}\n@${owner}:registry=${REGISTRY}\n`);
  const npm = injectedNpm || npmRunner(userConfig);

  const files = listSpecFiles(env.SPEC_DIR);
  const hash = hashSpecFiles(env.SPEC_DIR, files);
  const versions = publishedVersions(npm, name);
  if (versions.length === 0) log(`No published version of ${name} found: it is a new package, or the token cannot read it.`);
  const previous = real ? previousOfSource(npm, name, versions, source, workDir) : undefined;
  const decision = decideVersion({
    versions,
    branch: env.BRANCH,
    defaultBranch: env.DEFAULT_BRANCH,
    commit: env.COMMIT,
    hash,
    previous,
    realVersion,
    specificCommit,
    pullRequest,
    isAncestor,
  });

  let result = 'skipped';
  if (decision.publish) {
    const outDir = path.join(workDir, 'package');
    buildPackage({
      outDir,
      specDir: env.SPEC_DIR,
      files,
      name,
      version: decision.version,
      repository: env.REPOSITORY,
      // A specific commit is not tied to the branch the run was started from.
      branch: specificCommit ? null : env.BRANCH,
      commit: env.COMMIT,
      hash,
      source,
    });
    npm(['publish', '--tag', decision.tag, ...(dryRun ? ['--dry-run'] : [])], { cwd: outDir });
    result = dryRun ? 'dry-run' : 'published';
  }

  const tags = source === HOTFIX ? `tag ${decision.tag}, hotfix build` : `tag ${decision.tag}`;
  const line =
    result === 'published'
      ? `Published ${name}@${decision.version} (${tags})`
      : result === 'dry-run'
        ? `Dry run: would publish ${name}@${decision.version} (${tags})`
        : `Nothing published: ${decision.reason}`;
  log(line);
  log(`Files: ${files.join(', ')}`);
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `result=${result}\nversion=${decision.version}\ntag=${decision.tag}\nsource=${source}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### API specs package\n\n${line}\n\nFiles: ${files.join(', ')}\n`);
  }
  return { result, ...decision, source, files, hash };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    run(process.env);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
