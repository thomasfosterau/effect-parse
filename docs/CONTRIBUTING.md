# Contributing

Read the [README](../README.md) first. Agents should also read [AGENTS.md](../AGENTS.md).

## Workflow

- Branch off `trunk` and open a pull request into `trunk`; never commit to `trunk` directly. Open a draft PR as soon as you start, so others can see the work.
- It is your job to get the PR green, reviewed and free of conflicts. Rebase onto `origin/trunk` rather than merging `trunk` in; PRs are squash-merged with a conventional prefix (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`).
- Found something out of scope? File an issue and carry on. Keep issue bodies evergreen: update the body with context, rationale and the proposed fix rather than appending comments.
- Dependabot keeps dependencies current. Don't update them by hand unless your change needs a newer version or the update is one Dependabot can't make (below).

## Toolchain

[Vite+](https://viteplus.dev) (`vp`) manages Node, pnpm and every tool; run things through it (`vp exec <bin>` instead of `npx`, `vp run <task>` for the tasks in `vite.config.ts`). `vp install` installs dependencies, the git hooks (pre-commit runs `vp staged`, formatting and linting staged files, then the fallow audit) and the `prepare` step that patches the native `tsc` / `oxlint` with `@effect/tsgo`.

| Command | What it does |
| --- | --- |
| `vp check` | Format + lint (Oxfmt, Oxlint with the Effect presets; type-aware) |
| `vp run check` | The type gate: the Effect-patched native `tsc` over `src`, `test`, `examples`, `bench` |
| `vp run test:unit` | The unit suite; `vp test run test/Parser.test.ts` runs one file |
| `vp run build` / `vp run check:dist` | `vp pack` to `dist/`; the dist guard (exports, `/*#__PURE__*/`, compiler isolation) |
| `vp run ci` | Everything CI runs, in order, stopping at the first failure |
| `vp run test:coverage` | The suite under Istanbul with coverage floors; writes the map `fallow audit` reads |
| `vp run check:devcontainer` | Builds the dev container and checks `vp` inside it (Docker); the Dev container workflow, which runs only when the container's inputs change |
| `vp run bench*` | Benchmarks over `dist/` (`bench`, `bench:matrix` for each kind of parser with its allocations, `bench:native`, `bench:stream`, `bench:downstream`, …); CI runs only the next two |
| `vp run bench:regressions` | Times the tracked benchmarks on your working tree and on the commit it branched from, and fails if one slowed by more than 10% ([below](#benchmark-regressions)) |
| `vp run bench:libraries` | Times this package against other parser libraries (`bench/libraries`) and prints the table in [ARCHITECTURE.md](ARCHITECTURE.md#against-other-javascript-parser-libraries); `--write` updates it there. The Library table workflow does so monthly and opens a pull request |

[Fallow](https://docs.fallow.tools) finds dead code, duplication and complexity. The pre-commit hook runs `vp run fallow:audit` after `vp staged` (it runs `test:coverage` first, since the audit reads the coverage map) and fails on findings your change introduces; pre-existing ones are baselined in `fallow-baselines/`, which you re-save only to shrink. Treat its findings as advice, not dogma; CI doesn't run it.

### Benchmark regressions

The Bench workflow runs on pull requests that touch `src/`, `bench/` or the JSON examples, and writes a table of each tracked benchmark (`bench/tracked.bench.ts`), base against head, to the job summary. It builds both commits on one runner and times them in alternating processes. A case fails when its median ratio is over 10% in two separate batches, so a single noisy run doesn't fail the job; a slowdown near 10% can pass.

- Reproduce it with `vp run bench:regressions` (`--base=<commit>`, `--threshold=<percent>`, `--pairs=<n>`), on an otherwise idle machine. It compares the working tree, uncommitted changes included.
- If the slowdown is worth it, say why in the PR, add the `bench-regression-accepted` label and re-run the job: it still reports the slowdown, and passes.
- A new hot path that these cases don't reach needs a case in `bench/tracked.bench.ts`. Keep the file under about 15 s a run: it runs at least ten times.

### Dependencies

Dependabot ([dependabot.yml](../.github/dependabot.yml)) opens `@thomasfosterau/*` updates daily and every other update weekly, on Wednesday morning Melbourne time: the named runtime sets (`effect` and the like) each in one PR, and every other development dependency in the single `toolchain` group. Security updates skip the schedule and open as soon as an advisory lands, one PR each. Vite+ selects Node.js from `.node-version` and pnpm from `packageManager`; pnpm's own switching is off (`runtimeOnFail` / `pmOnFail`), so one version of each is installed and used.

Every version lives in the `pnpm-workspace.yaml` catalog; `package.json` uses `catalog:` only. After editing the catalog, run `vp install` and commit `pnpm-lock.yaml`. Dependabot can't do these, so make them in a PR from a new branch started from its head (never push to a `dependabot/*` branch, which stops it rebasing), and it closes its own PR once yours merges:

- `vite`, `vitest` and `@vitest/coverage-istanbul` must equal what `vite-plus` pins: run `vp dlx --package=vite-plus@<v> vp migrate --no-interactive` (it re-pins `vite` and `vitest`; drop the `minimumReleaseAgeExclude` entries it adds), set `@vitest/coverage-istanbul` to the new `vitest`, and run `vp install`.
- `@effect/tsgo`, `@typescript/native` (an npm alias) and vite-plus's oxlint must be a combination the `components` table in `node_modules/@effect/tsgo/dist/effect-tsgo.cjs` supports, or `vp install` fails.
- The devcontainer image tag equals the `vite-plus` pin.
- `packageManager` pins pnpm with the SHA-512 of its `pnpm` npm tarball; Vite+ fails on a mismatch. From pnpm 12 the executable is in the `@pnpm/exe.*` platform package, which the pin does not cover: Vite+ checks that against the registry's `dist.integrity`. After changing the version, print the new pin with `vp pm view pnpm@<v> dist.integrity | cut -d- -f2 | base64 -d | od -An -v -tx1 | tr -d ' \n'` and write it as `pnpm@<v>+sha512.<hex>`.

## Coding guidelines

- Use Effect idioms throughout, and prefer Effect v4's own modules (`Option`, `Result`, `Array`, `Match`, `Schema`, …) to re-inventing them; convert existing code where practical. The exceptions are non-Effect APIs, adapted at the edge, and hot paths where a measurement shows plain code is needed (the step functions and compilers, with the measurements in `vite.config.ts`). If you find non-idiomatic code you can't fix trivially, file an issue listing the sites and the idiomatic replacement.
- Import Effect modules as namespaces (`import * as Option from "effect/Option"`), under the aliases `effect/prefer-namespace-imports` requires where it has one: `Arr` (Array), `P` (Predicate), `R` (Record), `Str` (String), `Eq` (Equal), `Bool` (Boolean). The package's own modules keep their names (`import * as Parser from "./Parser.js"`).
- Exports follow Effect's layout: one PascalCase module per file, re-exported from `src/index.ts` as a namespace (`export * as Parser from "./Parser.js"`) and importable through its own PascalCase subpath (`./Parser`). A new module adds its `exports` and `.fallowrc.json` entries.
- Public failures are `ParseError`; inside step functions the protocol is plain values and the `Fail` sentinel, for speed. Read the installed `effect` package (`node_modules/effect/dist/*.d.ts`) rather than guessing at its API.
- Step functions are hot loops: keep allocation and closures out of them, and report `vp run bench` (and the benchmark for the area) before and after changing a parser hot path or a compiler.
- Compiled and interpreted parsers must agree exactly; extend the differential suites in `test/Compiler.test.ts`, `test/Streaming.test.ts` and `test/Syntax.test.ts` with any new combinator. Their property tests (`it.prop` over the schemas in `test/generators.ts`) shrink a failure to a small input; keep a failing case they find as a fixed regression.
- `"sideEffects": false` holds only if every top-level call is marked `/*#__PURE__*/`.
- Fix lint findings rather than disabling rules; a rule is turned off only in `vite.config.ts`, scoped and with its reason.

### Comments

- A file-level comment only when it adds non-obvious context (under 50 words).
- Doc comments on exports where they help someone reading IntelliSense: what it's for, not a restatement of the signature. Public exports carry `@since` and an `@example` for functions.
- Inline comments only where the code can't explain itself: workarounds, performance, non-obvious decisions.
- Never reference GitHub issues, PRs or CI runs in code or docs; stable links to external documentation are fine.

### Tests

The shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md) applies: lints and types first, then non-trivial unit tests, then integration tests.

- Tests import from `@effect/vitest` (Vitest plus Effect's test API), never `vitest` or `vite-plus/test`; the ripgrep example, which has no Effect runtime, keeps `vite-plus/test`. A test that runs an Effect is an `it.effect` that yields it (`it.live` where it needs the real clock, `layer(...)` to provide services), never `Effect.runSync` / `runPromise` in a plain `it`. `test/<Module>.test.ts` covers a module; `test/*.types.ts` holds compile-time assertions.
- Test logic, edge cases and regressions; don't test what the type system already enforces, or trivial code.
- The examples in [guide.md](guide.md) are run by `test/guide.test.ts`; change both together.

## Before you push

Run `vp run ci` (format, lint, type gate, tests, build, dist guard, `pnpm audit`); for parity with CI, start from `rm -rf node_modules dist && vp install --frozen-lockfile`. The pre-commit hook already runs the fallow audit.

## Changesets

Every change to the package's behaviour or its emitted `.d.ts` (doc comments included, as a `patch`) needs a changeset: run `pnpm changeset` and commit the file with the change. Docs, CI and tooling changes need none. While the package is `0.x`, a breaking change is a `minor`. Never version or publish by hand: the Release workflow opens the `chore: version packages` PR, then isolates build/pack, npm OIDC publishing, and tagging in separate jobs. `vp run release:dry-run` shows what a local release would publish; see [PUBLISHING.md](PUBLISHING.md).
