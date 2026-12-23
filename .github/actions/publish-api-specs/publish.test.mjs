import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  branchSlug,
  buildPackage,
  decideVersion,
  hashSpecFiles,
  listSpecFiles,
  nextRealVersion,
  buildSource,
  publishedVersions,
  realVersions,
  run,
} from './publish.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'publish-api-specs-test-'));

function specDir(files = { 'sms.yaml': 'openapi: 3.0.1\n' }) {
  const dir = tmp();
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

/** A stand-in for npm: answers "view" and "pack" from a fake registry and records "publish". */
function fakeNpm(registry = {}) {
  const calls = [];
  const npm = (args, options = {}) => {
    calls.push({ args, cwd: options.cwd });
    if (args[0] === 'view') {
      const versions = Object.keys(registry);
      if (versions.length === 0) {
        const error = new Error('npm view failed');
        error.stdout = '{"error":{"code":"E404"}}';
        throw error;
      }
      return JSON.stringify(versions.length === 1 ? versions[0] : versions);
    }
    if (args[0] === 'pack') {
      const version = args[1].split('@').pop();
      const destination = args[args.indexOf('--pack-destination') + 1];
      const source = tmp();
      fs.mkdirSync(path.join(source, 'package'));
      fs.writeFileSync(path.join(source, 'package', 'manifest.json'), JSON.stringify({ hash: registry[version] }));
      execFileSync('tar', ['-czf', path.join(destination, 'pkg.tgz'), '-C', source, 'package']);
      return '';
    }
    if (args[0] === 'publish') {
      const packageJson = JSON.parse(fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8'));
      registry[packageJson.version] = JSON.parse(fs.readFileSync(path.join(options.cwd, 'manifest.json'), 'utf8')).hash;
      return '';
    }
    if (args[0] === 'dist-tag') return '';
    throw new Error(`unexpected npm ${args[0]}`);
  };
  return { npm, calls, registry };
}

const env = (dir, extra = {}) => ({
  PACKAGE_NAME: '@jupitermoney/sms-api-specs',
  SPEC_DIR: dir,
  DEFAULT_BRANCH: 'master',
  BRANCH: 'master',
  COMMIT: '4b0db80a11112222333344445555666677778888',
  REPOSITORY: 'jupitermoney/ds-jm-sms-parser',
  RUNNER_TEMP: tmp(),
  ...extra,
});
const quiet = { log: () => {} };

test('real versions ignore branch versions and sort by number', () => {
  assert.deepEqual(realVersions(['1.0.10', '1.0.2', '1.0.11-feat-x-4b0db80a', '1.0.9']), ['1.0.2', '1.0.9', '1.0.10']);
});

test('the first version is 1.0.0 and later ones raise the last number', () => {
  assert.equal(nextRealVersion([]), '1.0.0');
  assert.equal(nextRealVersion(['1.0.0']), '1.0.1');
  assert.equal(nextRealVersion(['1.0.9', '1.0.10', '1.0.11-feat-x-4b0db80a']), '1.0.11');
  assert.equal(nextRealVersion(['1.4.2', '2.0.0']), '2.0.1');
});

test('the last and the middle number each roll over after 99', () => {
  assert.equal(nextRealVersion(['1.0.98']), '1.0.99');
  assert.equal(nextRealVersion(['1.0.99']), '1.1.0');
  assert.equal(nextRealVersion(['1.1.0']), '1.1.1');
  assert.equal(nextRealVersion(['1.9.99']), '1.10.0');
  assert.equal(nextRealVersion(['1.98.99']), '1.99.0');
  assert.equal(nextRealVersion(['1.99.98']), '1.99.99');
  assert.equal(nextRealVersion(['1.99.99']), '2.0.0');
  assert.equal(nextRealVersion(['1.9.99', '1.10.0']), '1.10.1');
  assert.equal(nextRealVersion(['1.0.99', '1.0.100-feat-x-4b0db80a']), '1.1.0');
});

test('a branch build after 1.0.99 is named from 1.1.0', () => {
  const decision = decideVersion({ versions: ['1.0.99'], branch: 'feat/autopay', defaultBranch: 'main', commit: '4b0db80a1111', hash: 'a' });
  assert.equal(decision.version, '1.1.0-feat-autopay-4b0db80a');
});

test('a branch name becomes a safe version part', () => {
  assert.equal(branchSlug('feat/autopay'), 'feat-autopay');
  assert.equal(branchSlug('feature/FP-763_spec.token'), 'feature-FP-763-spec-token');
  assert.equal(branchSlug(`feat/${'a'.repeat(60)}`).length, 40);
  assert.throws(() => branchSlug('///'));
});

test('the default branch gets the next real version under latest', () => {
  const decision = decideVersion({ versions: ['1.0.0'], branch: 'main', defaultBranch: 'main', commit: 'abcdef0123', hash: 'b', latestHash: 'a' });
  assert.deepEqual(decision, { publish: true, version: '1.0.1', tag: 'latest' });
});

test('the default branch publishes nothing when the latest real version holds the same files', () => {
  const decision = decideVersion({ versions: ['1.0.0', '1.0.1'], branch: 'main', defaultBranch: 'main', commit: 'abcdef0123', hash: 'a', latestHash: 'a' });
  assert.equal(decision.publish, false);
  assert.equal(decision.version, '1.0.1');
});

test('another branch gets a version named after the branch and commit, never latest', () => {
  const decision = decideVersion({ versions: ['1.0.0'], branch: 'feat/autopay', defaultBranch: 'main', commit: '4b0db80a1111', hash: 'a' });
  assert.deepEqual(decision, { publish: true, version: '1.0.1-feat-autopay-4b0db80a', tag: 'branch' });
});

test('a commit that is all digits with a leading zero still gives a valid version', () => {
  const { version } = decideVersion({ versions: [], branch: 'feat/x', defaultBranch: 'main', commit: '01234567aaaa', hash: 'a' });
  assert.match(version, /^\d+\.\d+\.\d+-[0-9A-Za-z-]+$/);
});

test('the same branch commit is not published twice', () => {
  const decision = decideVersion({ versions: ['1.0.0', '1.0.1-feat-autopay-4b0db80a'], branch: 'feat/autopay', defaultBranch: 'main', commit: '4b0db80a1111', hash: 'a' });
  assert.equal(decision.publish, false);
});

test('a specific commit gets a commit version, even in a run started from the default branch', () => {
  const decision = decideVersion({ versions: ['1.0.2'], branch: 'master', defaultBranch: 'master', commit: '608463f1aaaa', hash: 'a', specificCommit: true });
  assert.deepEqual(decision, { publish: true, version: '1.0.3-commit-608463f1', tag: 'branch' });
});

test('a specific commit with real version set gets the next real version under latest', () => {
  const decision = decideVersion({ versions: ['1.0.2'], branch: 'master', defaultBranch: 'master', commit: '608463f1aaaa', hash: 'b', latestHash: 'a', specificCommit: true, realVersion: true });
  assert.deepEqual(decision, { publish: true, version: '1.0.3', tag: 'latest' });
});

test('a manual real version for a hotfix commit: published once, manifest names the commit and no branch', () => {
  const fake = fakeNpm({ '1.0.2': 'other' });
  const hotfix = { COMMIT: '608463f1aaaabbbbccccddddeeeeffff00001111', SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true' };
  const runEnv = env(specDir(), hotfix);
  const first = run(runEnv, { ...quiet, npm: fake.npm });
  assert.equal(first.version, '1.0.3');
  assert.equal(first.tag, 'latest');
  const publish = fake.calls.find(call => call.args[0] === 'publish');
  const manifest = JSON.parse(fs.readFileSync(path.join(publish.cwd, 'manifest.json'), 'utf8'));
  assert.equal(manifest.commit, hotfix.COMMIT);
  assert.equal(manifest.branch, null);
  assert.equal(manifest.source, 'hotfix');
  assert.equal(first.source, 'hotfix');
  assert.match(fs.readFileSync(path.join(publish.cwd, 'README.md'), 'utf8'), /Hotfix build/);
  assert.deepEqual(
    fake.calls.filter(call => call.args[0] === 'dist-tag').map(call => call.args),
    [['dist-tag', 'add', '@jupitermoney/sms-api-specs@1.0.3', 'hotfix']],
  );
  const second = run({ ...runEnv, RUNNER_TEMP: tmp() }, { ...quiet, npm: fake.npm });
  assert.equal(second.result, 'skipped');
  assert.deepEqual(Object.keys(fake.registry), ['1.0.2', '1.0.3']);
});

test('a real version is refused from another branch, and a specific commit must be a full id', () => {
  assert.throws(() => run(env(specDir(), { BRANCH: 'feat/x', REAL_VERSION: 'true' }), { ...quiet, npm: fakeNpm().npm }), /only be published by a run started from master/);
  assert.throws(() => run(env(specDir(), { COMMIT: '608463f1', SPECIFIC_COMMIT: 'true' }), { ...quiet, npm: fakeNpm().npm }), /not a full commit id/);
});

test('the source of a build is hotfix only for a real version of a specific commit', () => {
  assert.equal(buildSource({ real: true, realVersion: true, specificCommit: true }), 'hotfix');
  assert.equal(buildSource({ real: true, realVersion: true, specificCommit: false }), 'default-branch');
  assert.equal(buildSource({ real: true, realVersion: false, specificCommit: false }), 'default-branch');
  assert.equal(buildSource({ real: false, realVersion: false, specificCommit: true }), 'commit');
  assert.equal(buildSource({ real: false, realVersion: false, specificCommit: false }), 'branch');
});

test('a hotfix dry run moves no tag', () => {
  const fake = fakeNpm({ '1.0.2': 'other' });
  const result = run(
    env(specDir(), { COMMIT: '608463f1aaaabbbbccccddddeeeeffff00001111', SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true', DRY_RUN: 'true' }),
    { ...quiet, npm: fake.npm },
  );
  assert.equal(result.source, 'hotfix');
  assert.equal(fake.calls.some(call => call.args[0] === 'dist-tag'), false);
});

test('only spec files are accepted', () => {
  assert.deepEqual(listSpecFiles(specDir({ 'b.yaml': 'x', 'a.json': '{}' })), ['a.json', 'b.yaml']);
  assert.throws(() => listSpecFiles(specDir({ 'notes.txt': 'x' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ 'package.json': '{}' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ '.env': 'x' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ 'empty.yaml': '' })), /empty/);
  assert.throws(() => listSpecFiles(tmp()), /No spec files/);
});

test('the hash changes with content and with a rename', () => {
  const a = specDir({ 'sms.yaml': 'one' });
  const b = specDir({ 'sms.yaml': 'two' });
  const c = specDir({ 'other.yaml': 'one' });
  const hash = dir => hashSpecFiles(dir, listSpecFiles(dir));
  assert.equal(hash(a), hash(specDir({ 'sms.yaml': 'one' })));
  assert.notEqual(hash(a), hash(b));
  assert.notEqual(hash(a), hash(c));
});

test('an unknown package has no versions, and other registry errors are not hidden', () => {
  assert.deepEqual(publishedVersions(fakeNpm().npm, '@jupitermoney/x'), []);
  const failing = () => {
    const error = new Error('boom');
    error.stderr = 'npm error code E401';
    throw error;
  };
  assert.throws(() => publishedVersions(failing, '@jupitermoney/x'), /E401/);
});

test('first run on the default branch publishes 1.0.0 with only the spec files and a manifest', () => {
  const { npm, calls } = fakeNpm();
  const result = run(env(specDir()), { npm, ...quiet });
  assert.equal(result.result, 'published');
  assert.equal(result.version, '1.0.0');
  const publish = calls.find(call => call.args[0] === 'publish');
  assert.deepEqual(publish.args, ['publish', '--tag', 'latest']);
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: publish.cwd, encoding: 'utf8' }));
  assert.deepEqual(packed[0].files.map(file => file.path).sort(), ['README.md', 'manifest.json', 'package.json', 'sms.yaml']);
  const manifest = JSON.parse(fs.readFileSync(path.join(publish.cwd, 'manifest.json'), 'utf8'));
  assert.equal(manifest.commit, '4b0db80a11112222333344445555666677778888');
  assert.equal(manifest.source, 'default-branch');
  assert.equal(calls.some(call => call.args[0] === 'dist-tag'), false);
  assert.deepEqual(manifest.files, ['sms.yaml']);
});

test('a second run with the same files publishes nothing, and a changed file publishes 1.0.1', () => {
  const fake = fakeNpm();
  run(env(specDir()), { npm: fake.npm, ...quiet });
  const again = run(env(specDir()), { npm: fake.npm, ...quiet });
  assert.equal(again.result, 'skipped');
  assert.equal(fake.calls.filter(call => call.args[0] === 'publish').length, 1);
  const changed = run(env(specDir({ 'sms.yaml': 'openapi: 3.0.3\n' })), { npm: fake.npm, ...quiet });
  assert.equal(changed.version, '1.0.1');
  assert.deepEqual(Object.keys(fake.registry), ['1.0.0', '1.0.1']);
});

test('a manual run on the default branch after a branch build still gives a real version', () => {
  const fake = fakeNpm();
  run(env(specDir(), { BRANCH: 'feature/x' }), { npm: fake.npm, ...quiet });
  const main = run(env(specDir()), { npm: fake.npm, ...quiet });
  assert.equal(main.version, '1.0.0');
  assert.equal(main.tag, 'latest');
});

test('a dry run builds the package but passes --dry-run to npm', () => {
  const { npm, calls } = fakeNpm();
  const result = run(env(specDir(), { DRY_RUN: 'true', BRANCH: 'feature/FP-763' }), { npm, ...quiet });
  assert.equal(result.result, 'dry-run');
  assert.equal(result.version, '1.0.0-feature-FP-763-4b0db80a');
  assert.deepEqual(calls.find(call => call.args[0] === 'publish').args, ['publish', '--tag', 'branch', '--dry-run']);
});

test('outputs and the job summary are written', () => {
  const output = path.join(tmp(), 'out');
  const summary = path.join(tmp(), 'summary');
  run(env(specDir(), { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }), { npm: fakeNpm().npm, ...quiet });
  assert.equal(fs.readFileSync(output, 'utf8'), 'result=published\nversion=1.0.0\ntag=latest\nsource=default-branch\n');
  assert.match(fs.readFileSync(summary, 'utf8'), /Published @jupitermoney\/sms-api-specs@1\.0\.0/);
});

test('a package outside the repository owner scope and missing settings are refused', () => {
  assert.throws(() => run(env(specDir(), { PACKAGE_NAME: '@someone/x' }), { npm: fakeNpm().npm, ...quiet }), /@jupitermoney scope/);
  assert.throws(() => run(env(specDir(), { COMMIT: '' }), { npm: fakeNpm().npm, ...quiet }), /COMMIT is not set/);
});

test('the token is never written to the npm config file', () => {
  const runnerTemp = tmp();
  run(env(specDir(), { RUNNER_TEMP: runnerTemp, NODE_AUTH_TOKEN: 'secret-value' }), { npm: fakeNpm().npm, ...quiet });
  const npmrc = fs.readFileSync(path.join(runnerTemp, fs.readdirSync(runnerTemp)[0], '.npmrc'), 'utf8');
  assert.ok(!npmrc.includes('secret-value'));
});
