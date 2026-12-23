# publish-api-specs

Publishes a folder of OpenAPI spec files as a versioned private npm package on GitHub Packages. The calling workflow produces the spec files; this action only decides the version and publishes.

## Version rules

| Build | Version | npm tag |
| --- | --- | --- |
| Default branch | Next real version: `1.0.0`, `1.0.1`, ... `1.0.99`, `1.1.0`, ... `1.99.99`, `2.0.0` | `latest` |
| Specific commit (`commit` input) | `<next real version>-commit-<first 8 of commit>`, for example `1.0.5-commit-608463f1` | `branch` |
| `real-version: true` | Next real version, whatever was built. For a hotfix commit that must get a real number. | `latest`, and `hotfix` when `commit` is also given |
| Any other branch | `<next real version>-<branch>-<first 8 of commit>`, for example `1.0.5-feat-autopay-4b0db80a` | `branch` |

- Real versions start at `1.0.0`. The last number runs 0 to 99, then the middle number goes up by one; the middle number also runs 0 to 99, then the first number goes up by one. That is 10,000 real versions per first number.
- The version depends on the branch, not on which workflow ran. A manual run on the default branch gives a real version.
- On the default branch nothing is published when the latest real version already holds the same files.
- The same branch commit is never published twice.
- Each package has its own counter.
- `real-version: true` only works in a run started from the default branch, so all real versions share one concurrency group and cannot take the same number. Use it from a manual run only.

## How to tell a hotfix version

A real version published for one specific commit (`commit` plus `real-version: true`) is a hotfix build. It is marked in three places:

- `manifest.json` has `"source": "hotfix"` (other builds have `default-branch`, `branch` or `commit`), with `branch: null` and the commit.
- The npm tag `hotfix` points to the newest hotfix version: `npm view <package> dist-tags`.
- The package README and the job summary say "hotfix build".

The version number itself stays a plain `x.y.z`; a suffix would make it a pre-release, not a real version.

## What is in a package

The spec files as given, plus `manifest.json` (repository, source, branch, commit, files and a hash of the files; branch is `null` for a specific commit) and a README.

## Usage

```yaml
permissions:
  contents: read
  packages: write

concurrency:
  group: publish-api-specs-${{ github.ref }}
  cancel-in-progress: false

steps:
  # ... produce the spec files into "$RUNNER_TEMP/api-specs" ...
  - uses: jupitermoney/github-workflows/.github/actions/publish-api-specs@main
    with:
      package-name: "@jupitermoney/my-service-api-specs"
      spec-dir: ${{ runner.temp }}/api-specs
      dry-run: ${{ github.event_name == 'pull_request' }}
      token: ${{ secrets.CI_GITHUB_TOKEN || github.token }}
```

| Input | Meaning |
| --- | --- |
| `package-name` | Package name. Must be in the scope of the repository owner. |
| `spec-dir` | Folder that holds only `.yaml`, `.yml` or `.json` spec files. Anything else fails the step. |
| `default-branch` | Defaults to the repository's default branch. |
| `commit` | Full id of the commit the spec files were built from, when the workflow checked out something other than the run's own commit. Recorded in `manifest.json`. |
| `real-version` | `true` publishes the next real version whatever was built. |
| `dry-run` | `true` builds the package and prints the version without publishing. |
| `token` | A token that can read and write the package. Defaults to the workflow token, which needs `packages: write`. Pass `secrets.CI_GITHUB_TOKEN || github.token` to use the shared CI token first. |

Outputs: `result` (`published`, `skipped` or `dry-run`), `version`, `tag`, `source` (`default-branch`, `branch`, `commit` or `hotfix`).

Keep the concurrency group, so two runs on one branch cannot take the same version number.

## Tests

```bash
node --test .github/actions/publish-api-specs/publish.test.mjs
```
