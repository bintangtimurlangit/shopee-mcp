# Releases and versioning

The npm package follows [Semantic Versioning 2.0](https://semver.org/). The version lives in `package.json`.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) (`feat:`, `fix:`, `docs:`, `chore:`). A `fix` is a patch, a `feat` is a minor release, and a breaking change is a major release.

## Version format

`MAJOR.MINOR.PATCH`, for example `0.4.0` or `1.2.3`.

- **MAJOR.** Breaking changes: a removed or renamed tool, or an incompatible setting or behaviour.
- **MINOR.** New features that keep working with old setups: new tools, new optional settings.
- **PATCH.** Bug fixes that do not change the public contract.

Before 1.0.0, a minor release can also carry a breaking change. The changelog lists it under its own heading.

## npm dist-tags

| Tag      | Use                                                                              |
| -------- | -------------------------------------------------------------------------------- |
| `latest` | The default install: `npm install @bintangtimurlangit/shopee-mcp`.               |
| `beta`   | Optional prereleases, published with `npm publish --tag beta` as `X.Y.Z-beta.N`. |

The package is scoped, so `package.json` sets `"publishConfig": { "access": "public" }`.

## Publishing

The [`release` workflow](../.github/workflows/release.yml) publishes when you push a `vX.Y.Z` tag. It checks that the tag matches the `package.json` version, runs lint, format check, typecheck and build, and then runs `npm publish`. If that version is already on npm, it skips the publish. Last, it creates a GitHub release with generated notes.

The workflow publishes through npm Trusted Publishing (OIDC). There is no npm token to store or rotate. To set it up once, open the package on npmjs.com, go to Settings, and add this repository and `release.yml` as a Trusted Publisher. Until that is done, the publish step fails and the build still runs.

To cut a release:

1. Bump `version` in `package.json` and in the root package entry of `package-lock.json`.
2. Bump both `version` fields in `server.json`.
3. In `CHANGELOG.md`, move the `[Unreleased]` items into a new `[X.Y.Z] - YYYY-MM-DD` section and add its compare link.
4. Commit with a Conventional Commit, for example `chore(release): v0.4.0`.
5. Tag the commit and push both:

   ```bash
   git tag v0.4.0
   git push origin main v0.4.0
   ```

6. Watch the workflow publish to npm and open the GitHub release.

The workflow does not publish `server.json` to the MCP Registry. That is a separate, manual step.

## Git tags

Tag stable releases `vX.Y.Z` and prereleases `vX.Y.Z-beta.N`.
