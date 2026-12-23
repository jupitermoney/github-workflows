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
  }
  return entries.map(entry => entry.name).sort();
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

/**
 * Decides what to publish.
 * Real version (the next x.y.z under "latest", or nothing if the latest real version holds the same files):
 * a default-branch build of its own latest commit, or any build with realVersion set.
 * Otherwise a branch version under "branch", or nothing if that version exists:
 * "<next real version>-<branch>-<commit>", or "<next real version>-commit-<commit>" for a specific commit.
 */
export function decideVersion({ versions, branch, defaultBranch, commit, hash, latestHash, realVersion = false, specificCommit = false }) {
  const next = nextRealVersion(versions);
  if (realVersion || (branch === defaultBranch && !specificCommit)) {
    const latest = realVersions(versions).pop();
    if (latest && latestHash === hash) {
      return { publish: false, version: latest, tag: 'latest', reason: `${latest} already holds these spec files` };
    }
    return { publish: true, version: next, tag: 'latest' };
  }
  const version = `${next}-${specificCommit ? 'commit' : branchSlug(branch)}-${commit.slice(0, 8)}`;
  if (versions.includes(version)) {
    return { publish: false, version, tag: 'branch', reason: `${version} is already published` };
  }
  return { publish: true, version, tag: 'branch' };
}

export const HOTFIX = 'hotfix';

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

/** The spec hash stored in the manifest of a published version. */
export function publishedHash(npm, name, version, workDir) {
  const dir = fs.mkdtempSync(path.join(workDir, 'latest-'));
  npm(['pack', `${name}@${version}`, '--pack-destination', dir]);
  const tarball = fs.readdirSync(dir).find(file => file.endsWith('.tgz'));
  execFileSync('tar', ['-xzf', path.join(dir, tarball), '-C', dir, 'package/manifest.json']);
  return JSON.parse(fs.readFileSync(path.join(dir, 'package', 'manifest.json'), 'utf8')).hash;
}

export function run(env, { log = console.log, npm: injectedNpm } = {}) {
  const required = ['PACKAGE_NAME', 'SPEC_DIR', 'DEFAULT_BRANCH', 'BRANCH', 'COMMIT', 'REPOSITORY'];
  for (const key of required) if (!env[key]) throw new Error(`${key} is not set`);
  const name = env.PACKAGE_NAME;
  const owner = env.REPOSITORY.split('/')[0];
  if (!name.startsWith(`@${owner}/`)) throw new Error(`${name} must be in the @${owner} scope`);
  const dryRun = env.DRY_RUN === 'true';
  const specificCommit = env.SPECIFIC_COMMIT === 'true';
  const realVersion = env.REAL_VERSION === 'true';
  const onDefaultBranch = env.BRANCH === env.DEFAULT_BRANCH;
  if (specificCommit && !/^[0-9a-f]{40}$/.test(env.COMMIT)) {
    throw new Error(`"${env.COMMIT}" is not a full commit id (40 characters)`);
  }
  // Real versions are counted per run group of the default branch; a run from another branch could take the same number.
  if (realVersion && !onDefaultBranch) {
    throw new Error(`A real version can only be published by a run started from ${env.DEFAULT_BRANCH}, not from ${env.BRANCH}`);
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
  const latest = realVersions(versions).pop();
  const latestHash = real && latest ? publishedHash(npm, name, latest, workDir) : undefined;
  const decision = decideVersion({
    versions,
    branch: env.BRANCH,
    defaultBranch: env.DEFAULT_BRANCH,
    commit: env.COMMIT,
    hash,
    latestHash,
    realVersion,
    specificCommit,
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
    // A hotfix also moves the "hotfix" tag, so the package page and `npm view` show which version it is.
    if (source === HOTFIX && !dryRun) npm(['dist-tag', 'add', `${name}@${decision.version}`, HOTFIX]);
    result = dryRun ? 'dry-run' : 'published';
  }

  const tags = source === HOTFIX ? `tags ${decision.tag} and ${HOTFIX}, hotfix build` : `tag ${decision.tag}`;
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
