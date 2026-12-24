# publish-api-specs

Publishes a folder of OpenAPI spec files as a versioned private npm package on GitHub Packages. The calling workflow produces the spec files; this action only decides the version and publishes.

## Version rules

| Build | Version | npm tag |
| --- | --- | --- |
| Default branch | Next real version: `1.0.0`, `1.0.1`, ... `1.0.99`, `1.1.0`, ... `1.99.99`, `2.0.0` | `latest` |
| Specific commit (`commit` input) | `<next real version>-commit-<first 8 of commit>`, for example `1.0.5-commit-608463f1` | `branch` |
| `real-version: true` | Next real version, whatever was built. | `latest` |
| `real-version: true` with `commit` (a hotfix) | Next real version, for a hotfix commit that must get a real number. | `hotfix` |
| Any other branch | `<next real version>-<branch>-<first 8 of commit>`, for example `1.0.5-feat-autopay-4b0db80a` | `branch` |

- Real versions start at `1.0.0`. The last number runs 0 to 99, then the middle number goes up by one; the middle number also runs 0 to 99, then the first number goes up by one. That is 10,000 real versions per first number.
- The version depends on the branch, not on which workflow ran. A manual run on the default branch gives a real version.
- **A version number says nothing about compatibility.** It is a counter: `1.0.4` can remove what `1.0.3` had, and `1.1.0` or `2.0.0` only mean the counter rolled over. Consumers must pin an exact version, never a range such as `^1.0.0`.
- `latest` always names a default-branch build. A hotfix gets the next number but moves only the `hotfix` tag.
- A real version is compared with the newest real version from the same line (default branch, or hotfix). Nothing is published when that one already holds the same files, so a hotfix in between does not make an unchanged default branch publish again.
- A default-branch run for a commit older than the last default-branch version publishes nothing. This is what a re-run of an old workflow run is. The commit order is read from the GitHub API with the given token, and the run fails if that cannot be read.
- A pull request never gets a real version, whatever its branch is called.
- The same branch commit is never published twice, also when a real version was published in between.
- All branch versions share the one `branch` tag, so it only names the last one published. Install a branch version by its exact version.
- Each package has its own counter.
- `real-version: true` only works in a run started from the default branch, so all real versions share one concurrency group and cannot take the same number. Use it from a manual run only.

## How to tell a hotfix version

A real version published for one specific commit (`commit` plus `real-version: true`) is a hotfix build. It is marked in three places:

- `manifest.json` has `"source": "hotfix"` (other builds have `default-branch`, `branch` or `commit`), with `branch: null` and the commit.
- The npm tag `hotfix` points to the newest hotfix version, and `latest` is not moved: `npm view <package> dist-tags`.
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
| `spec-dir` | Folder that holds only `.yaml`, `.yml` or `.json` spec files. Anything else fails the step, and so does a file that is not an OpenAPI document: JSON must parse, and every file needs a top-level `openapi` or `swagger` key. YAML is not parsed beyond that. |
| `default-branch` | Defaults to the repository's default branch. |
| `commit` | Full id of the commit the spec files were built from, when the workflow checked out something other than the run's own commit. Recorded in `manifest.json`. |
| `real-version` | `true` publishes the next real version whatever was built. |
| `dry-run` | `true` builds the package and prints the version without publishing. |
| `token` | A token that can read and write the package and read the repository's commits. Defaults to the workflow token, which needs `packages: write` and `contents: read`. Pass `secrets.CI_GITHUB_TOKEN || github.token` to use the shared CI token first. |

Outputs: `result` (`published`, `skipped` or `dry-run`), `version`, `tag` (`latest`, `hotfix` or `branch`), `source` (`default-branch`, `branch`, `commit` or `hotfix`).

Keep the concurrency group, so two runs on one branch cannot take the same version number. GitHub keeps only one waiting run per group: a manual run that is still waiting is cancelled when another run joins the same group, so check that a manual hotfix run actually started.

Pin this action to a commit id in the calling workflow, since the step holds a token that can publish.

## Tests

```bash
node --test .github/actions/publish-api-specs/publish.test.mjs
```
