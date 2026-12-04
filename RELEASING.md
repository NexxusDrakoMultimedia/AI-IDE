# Releasing

Releases are tagged versions with a [Semantic Versioning](https://semver.org/spec/v2.0.0.html) number and a [CHANGELOG.md](CHANGELOG.md) entry in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. Pushing a tag publishes the Linux and Windows executables as a GitHub release.

## What the version number means

Other people rely on three things, so those are the "public API":

1. **The command line**: `cli.js` options and environment variables.
2. **The data folder**: saved chats, settings and repository settings must keep loading after an upgrade.
3. **Safety behaviour**: what is protected, what needs approval, and what an unattended turn may do.

| Bump | When | Examples |
| --- | --- | --- |
| **MAJOR** | A change that breaks the above | Removing or renaming an option; a data format older versions' data can't be loaded into; a safety default made weaker |
| **MINOR** | New features that don't break the above | A new panel, setting or option that defaults to the old behaviour |
| **PATCH** | Fixes only | A bug fix, a copy or styling change, a security fix |

While the version is `0.x`, anything may change between minors.

## Cutting a release

1. Make sure CI on `main` is green.
2. In [CHANGELOG.md](CHANGELOG.md), rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, tidy the entries under Added, Changed, Deprecated, Removed, Fixed and Security, add a fresh empty `## [Unreleased]` above it, and update the links at the bottom.
3. Set `"version"` in `package.json` and `package-lock.json` to `X.Y.Z`.
4. Merge that to `main`, then tag the merge commit and push the tag:

   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

Pushing the tag runs CI: it tests, builds and tests both executables, then publishes a GitHub release with that version's changelog section as its notes (`scripts/release-notes.js`). It refuses a tag that is not a version, does not match `package.json`, or has no dated changelog section. A version with a suffix such as `-rc.1` is published as a pre-release. Re-running the tag's workflow replaces the release's files and notes.

## Dependencies

The project has no npm dependencies. The executables contain this project's code and Node itself (MIT and other permissive licences; see Node's `LICENSE`).
