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
  manifestSource,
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

/**
 * A stand-in for npm: answers "view" and "pack" from a fake registry and records "publish".
 * A registry value is the manifest of that version; a plain string is short for a default-branch build with that hash.
 */
function fakeNpm(registry = {}) {
  const calls = [];
  const manifestOf = version =>
    typeof registry[version] === 'string' ? { hash: registry[version], source: 'default-branch', branch: 'master' } : registry[version];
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
      fs.writeFileSync(path.join(source, 'package', 'manifest.json'), JSON.stringify(manifestOf(version)));
      execFileSync('tar', ['-czf', path.join(destination, 'pkg.tgz'), '-C', source, 'package']);
      return '';
    }
    if (args[0] === 'publish') {
      const packageJson = JSON.parse(fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8'));
      if (!args.includes('--dry-run')) registry[packageJson.version] = JSON.parse(fs.readFileSync(path.join(options.cwd, 'manifest.json'), 'utf8'));
      return '';
    }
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
// Runs never ask GitHub in tests: every commit counts as newer unless a test says otherwise.
const quiet = { log: () => {}, isAncestor: () => true };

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
  const decision = decideVersion({ versions: ['1.0.0'], branch: 'main', defaultBranch: 'main', commit: 'abcdef0123', hash: 'b', previous: { version: '1.0.0', hash: 'a' } });
  assert.deepEqual(decision, { publish: true, version: '1.0.1', tag: 'latest' });
});

test('the default branch publishes nothing when the latest real version holds the same files', () => {
  const decision = decideVersion({ versions: ['1.0.0', '1.0.1'], branch: 'main', defaultBranch: 'main', commit: 'abcdef0123', hash: 'a', previous: { version: '1.0.1', hash: 'a' } });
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

test('a specific commit with real version set gets the next real version under hotfix, never latest', () => {
  const decision = decideVersion({ versions: ['1.0.2'], branch: 'master', defaultBranch: 'master', commit: '608463f1aaaa', hash: 'b', specificCommit: true, realVersion: true });
  assert.deepEqual(decision, { publish: true, version: '1.0.3', tag: 'hotfix' });
});

test('a manual real version for a hotfix commit: published once, manifest names the commit and no branch', () => {
  const fake = fakeNpm({ '1.0.2': 'other' });
  const hotfix = { COMMIT: '608463f1aaaabbbbccccddddeeeeffff00001111', SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true' };
  const runEnv = env(specDir(), hotfix);
  const first = run(runEnv, { ...quiet, npm: fake.npm });
  assert.equal(first.version, '1.0.3');
  assert.equal(first.tag, 'hotfix');
  const publish = fake.calls.find(call => call.args[0] === 'publish');
  assert.deepEqual(publish.args, ['publish', '--tag', 'hotfix']);
  const manifest = JSON.parse(fs.readFileSync(path.join(publish.cwd, 'manifest.json'), 'utf8'));
  assert.equal(manifest.commit, hotfix.COMMIT);
  assert.equal(manifest.branch, null);
  assert.equal(manifest.source, 'hotfix');
  assert.equal(first.source, 'hotfix');
  assert.match(fs.readFileSync(path.join(publish.cwd, 'README.md'), 'utf8'), /Hotfix build/);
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

test('a hotfix dry run publishes nothing', () => {
  const fake = fakeNpm({ '1.0.2': 'other' });
  const result = run(
    env(specDir(), { COMMIT: '608463f1aaaabbbbccccddddeeeeffff00001111', SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true', DRY_RUN: 'true' }),
    { ...quiet, npm: fake.npm },
  );
  assert.equal(result.source, 'hotfix');
  assert.deepEqual(fake.calls.find(call => call.args[0] === 'publish').args, ['publish', '--tag', 'hotfix', '--dry-run']);
  assert.deepEqual(Object.keys(fake.registry), ['1.0.2']);
});

test('only spec files are accepted', () => {
  assert.deepEqual(listSpecFiles(specDir({ 'b.yaml': 'openapi: 3.0.1\n', 'a.json': '{"openapi":"3.0.1"}' })), ['a.json', 'b.yaml']);
  assert.throws(() => listSpecFiles(specDir({ 'notes.txt': 'x' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ 'package.json': '{}' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ '.env': 'x' })), /not a spec file/);
  assert.throws(() => listSpecFiles(specDir({ 'empty.yaml': '' })), /empty/);
  assert.throws(() => listSpecFiles(tmp()), /No spec files/);
});

test('a file that is not an OpenAPI document is refused', () => {
  const refused = files => assert.throws(() => listSpecFiles(specDir(files)), /is not an OpenAPI document/);
  refused({ 'a.yaml': '<html>403 ERROR</html>' });
  refused({ 'a.yaml': 'info:\n  openapi: nested, not top-level\n' });
  refused({ 'a.json': '{"openapi":"3.0.1","paths":{' });
  refused({ 'a.json': '{"paths":{}}' });
  refused({ 'a.json': '[]' });
  refused({ 'a.yaml': '{"paths":{}}' });
  assert.deepEqual(
    listSpecFiles(specDir({ 'a.yaml': '# comment\ninfo: {}\nopenapi: 3.0.1\n', 'b.yml': '"swagger": "2.0"\n', 'c.yaml': '{"openapi":"3.0.1"}', 'd.json': '{"swagger":"2.0"}' })),
    ['a.yaml', 'b.yml', 'c.yaml', 'd.json'],
  );
});

test('an unchanged default branch publishes nothing after a hotfix in between', () => {
  const fake = fakeNpm();
  run(env(specDir(), { COMMIT: 'a'.repeat(40) }), { ...quiet, npm: fake.npm });
  const hotfix = run(
    env(specDir({ 'sms.yaml': 'openapi: 3.0.0\n' }), { COMMIT: 'b'.repeat(40), SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true' }),
    { ...quiet, npm: fake.npm },
  );
  assert.equal(hotfix.version, '1.0.1');
  const again = run(env(specDir(), { COMMIT: 'c'.repeat(40) }), { ...quiet, npm: fake.npm });
  assert.equal(again.result, 'skipped');
  assert.match(again.reason, /1\.0\.0 already holds these spec files/);
  const changed = run(env(specDir({ 'sms.yaml': 'openapi: 3.1.0\n' }), { COMMIT: 'c'.repeat(40) }), { ...quiet, npm: fake.npm });
  assert.equal(changed.version, '1.0.2');
  assert.equal(changed.tag, 'latest');
  assert.deepEqual(Object.keys(fake.registry), ['1.0.0', '1.0.1', '1.0.2']);
});

test('a hotfix is compared with the last hotfix, not with the default branch', () => {
  const fake = fakeNpm({ '1.0.0': 'other' });
  const hotfixEnv = { COMMIT: 'b'.repeat(40), SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true' };
  assert.equal(run(env(specDir(), hotfixEnv), { ...quiet, npm: fake.npm }).version, '1.0.1');
  run(env(specDir({ 'sms.yaml': 'openapi: 3.1.0\n' })), { ...quiet, npm: fake.npm });
  const again = run(env(specDir(), hotfixEnv), { ...quiet, npm: fake.npm });
  assert.equal(again.result, 'skipped');
  assert.match(again.reason, /1\.0\.1 already holds/);
});

test('a real version published before the source was recorded counts as a hotfix when it has no branch', () => {
  assert.equal(manifestSource({ branch: null, commit: 'x' }), 'hotfix');
  assert.equal(manifestSource({ branch: 'master' }), 'default-branch');
  assert.equal(manifestSource({ branch: null, source: 'default-branch' }), 'default-branch');
  // gateway-api-specs 1.0.0 is such a version: the first master build must still publish.
  const fake = fakeNpm({ '1.0.0': { hash: 'prod', branch: null, commit: '6'.repeat(40) } });
  const result = run(env(specDir()), { ...quiet, npm: fake.npm });
  assert.equal(result.version, '1.0.1');
  assert.equal(result.tag, 'latest');
});

test('a run for a commit older than the last default-branch version publishes nothing', () => {
  const newer = 'b'.repeat(40);
  const older = 'a'.repeat(40);
  const fake = fakeNpm({ '1.0.6': { hash: 'B', source: 'default-branch', branch: 'master', commit: newer } });
  const asked = [];
  const isAncestor = (base, head) => {
    asked.push([base, head]);
    return false;
  };
  const rerun = run(env(specDir(), { COMMIT: older }), { log: () => {}, npm: fake.npm, isAncestor });
  assert.equal(rerun.result, 'skipped');
  assert.match(rerun.reason, /run for an older commit/);
  assert.deepEqual(asked, [[newer, older]]);
  assert.deepEqual(Object.keys(fake.registry), ['1.0.6']);
  const forward = run(env(specDir(), { COMMIT: older }), { log: () => {}, npm: fake.npm, isAncestor: () => true });
  assert.equal(forward.version, '1.0.7');
});

test('the commit order is not asked for a hotfix, a branch build or the same commit', () => {
  const never = () => {
    throw new Error('asked');
  };
  const commit = 'b'.repeat(40);
  const registry = () => fakeNpm({ '1.0.6': { hash: 'B', source: 'default-branch', branch: 'master', commit } });
  run(env(specDir(), { COMMIT: 'a'.repeat(40), SPECIFIC_COMMIT: 'true', REAL_VERSION: 'true' }), { log: () => {}, npm: registry().npm, isAncestor: never });
  run(env(specDir(), { BRANCH: 'feat/x' }), { log: () => {}, npm: registry().npm, isAncestor: never });
  assert.equal(run(env(specDir(), { COMMIT: commit }), { log: () => {}, npm: registry().npm, isAncestor: never }).version, '1.0.7');
});

test('a branch commit is not published again after a real version moved the number', () => {
  const versions = ['1.0.0', '1.0.1-feat-autopay-4b0db80a', '1.0.1'];
  const decision = decideVersion({ versions, branch: 'feat/autopay', defaultBranch: 'main', commit: '4b0db80a1111', hash: 'a' });
  assert.deepEqual(decision, { publish: false, version: '1.0.1-feat-autopay-4b0db80a', tag: 'branch', reason: '1.0.1-feat-autopay-4b0db80a is already published' });
  // Another branch that ends the same way is a different build.
  const other = decideVersion({ versions: ['1.0.0', '1.0.1-my-feat-autopay-4b0db80a'], branch: 'feat/autopay', defaultBranch: 'main', commit: '4b0db80a1111', hash: 'a' });
  assert.equal(other.publish, true);
});

test('a pull request is never a default-branch build, whatever its branch is called', () => {
  const fake = fakeNpm({ '1.0.0': 'other' });
  const result = run(env(specDir(), { EVENT_NAME: 'pull_request' }), { ...quiet, npm: fake.npm });
  assert.equal(result.version, '1.0.1-master-4b0db80a');
  assert.equal(result.tag, 'branch');
  assert.equal(result.source, 'branch');
  assert.throws(
    () => run(env(specDir(), { EVENT_NAME: 'pull_request', REAL_VERSION: 'true' }), { ...quiet, npm: fakeNpm().npm }),
    /not from a pull request/,
  );
});

test('a package with no readable version says so', () => {
  const lines = [];
  run(env(specDir(), { DRY_RUN: 'true' }), { ...quiet, log: line => lines.push(line), npm: fakeNpm().npm });
  assert.match(lines[0], /new package, or the token cannot read it/);
});

test('the hash changes with content and with a rename', () => {
  const a = specDir({ 'sms.yaml': 'openapi: 3.0.1\n' });
  const b = specDir({ 'sms.yaml': 'openapi: 3.0.2\n' });
  const c = specDir({ 'other.yaml': 'openapi: 3.0.1\n' });
  const hash = dir => hashSpecFiles(dir, listSpecFiles(dir));
  assert.equal(hash(a), hash(specDir({ 'sms.yaml': 'openapi: 3.0.1\n' })));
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
