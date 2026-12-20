# Publishing

`@thomasfosterau/effect-parse` is released with [Changesets](https://github.com/changesets/changesets) and published to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`.

## Flow

1. Each change that needs one carries a changeset (see [CONTRIBUTING.md](CONTRIBUTING.md#changesets)).
2. On `trunk`, the [Release workflow](../.github/workflows/release.yml) opens or updates the `chore: version packages` PR (the `changeset:version` task; `"format": false` in `.changeset/config.json` because Changesets would otherwise run an `oxfmt` shim that fails outside an editor).
3. Merging that PR runs three isolated jobs:
   - **Build** (`contents: read`, no `id-token`) installs with `--ignore-scripts` and no cache, runs the existing build/dist checks, and uses `changesets/action/pack` to emit tarballs plus `publish-plan.json` with SHA-256 integrity metadata. It publishes nothing unless the commit is the merge of the `chore: version packages` PR.
   - **Publish** (the protected `release` environment, `contents: read` and `id-token: write`) installs nothing, downloads the artifact into a fresh temporary directory, verifies every tarball and its package name/version, then publishes those exact tarballs with `vp pm publish --ignore-scripts`.
   - **Tag** (`contents: write`, no `id-token`) runs only after publishing succeeds and pushes the Changesets tags and GitHub releases.

`vp run release:dry-run` runs the dist guard and shows what `vp pm publish` would publish, without publishing or tagging.

The `publish` job holds `id-token: write`, so it checks out only `package.json`, `pnpm-workspace.yaml` and the artifact verification script (to resolve the pinned Vite+ and pnpm), installs no dependencies and restores no cache; all dependency code runs in `build`. Don't pass `--provenance`: pnpm adds provenance itself under trusted publishing from a public repository.

## One-time setup (owner)

- **Settings → Actions → General**: allow GitHub Actions to create and approve pull requests.
- **Settings → Environments → `release`**: deployments limited to `trunk`; the owner as a required reviewer.
- **npmjs.com → package → Settings → Trusted publishing**: GitHub Actions, `thomasfosterau/effect-parse`, workflow `release.yml`, environment `release`; require 2FA and disallow tokens.
- **Rulesets on `trunk`**: require pull requests and the `ci (node lts)` and `ci (node latest)` checks.

A trusted publisher can only be attached to a package that exists. A publish by hand (a first version, or recovery) runs from a clean `trunk` as the owner: `vp install --frozen-lockfile`, `vp run release:dry-run`, then `vp run release` (`vp pm publish -r`, which skips a version npm already has, then `changeset git-tag`), then `git push origin --tags`.
