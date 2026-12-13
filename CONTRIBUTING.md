# Contributing to dicEx

Development, quality, and release workflows for the `dic_ex` package. End users
only need the [README](./README.md); this file is for people working on the
package itself.

## Development setup

```bash
mix deps.get          # or: mix setup (alias)
mix compile
```

`mix.lock` is intentionally **not committed** — libraries don't ship lockfiles
(see `.gitignore`). Don't stage it in commits.

## Quality gates

Run all four before opening a PR or cutting a release:

```bash
mix format --check-formatted
mix credo
mix test
mix dialyzer      # type checks the @spec'd API (first run builds a PLT)
```

CI (`.github/workflows/ci.yml`) runs the same on every push and pull request:
formatting + credo on a single version, the test suite on an Elixir/OTP matrix,
and dialyzer.

Tests are deterministic by design: `async: true` everywhere, and randomness is
threaded as `{DicEx.RNG.Deterministic, [outcomes]}` or pinned with `seed:` — no
shared/global state.

The test matrix also runs `elixir scripts/check_core.exs` outside Mix. This
compiles and exercises the core with no Phoenix or Jason modules on the code
path, protecting the optional-dependency contract. The deterministic input
corpus covers 5,000 malformed/generated expressions without a fuzzing dependency.

## Performance checks

Run the dependency-free benchmark harness after changing evaluation, custom
face lookup or exact probabilities:

```bash
MIX_ENV=prod mix run bench/benchmark.exs
```

The harness reports the median of seven warmed samples, with each sample in a
fresh process, plus BEAM reductions. It covers compiled pools, long expressions,
weighted-face lookup, exact keep/drop odds and streaming reductions. Timings are
informational and are deliberately not asserted in CI.

Local before/after measurements for this optimization pass (Elixir 1.20 / OTP
29, same-machine comparisons, microseconds per operation):

| Workload | Before | After |
| --- | ---: | ---: |
| Evaluator: 100d6, pre-parsed AST and seeded RNG | 18.6 | 6.0 |
| Evaluator: 2,000 constant terms | 1,976 | 52 |
| Custom die: 1,000 faces, 100 draws | 322 | 152 |
| Exact distribution: 6d6kh3 | 44,720 | 20 |

These are workload-specific measurements, not throughput guarantees. The
checked-in harness exercises public APIs, so its times include validation and
seed setup rather than just the lower-level evaluator. Exact statistics are
cross-checked against an independent brute-force oracle for small pools.

The renderer allocation test repeats 12,000 d6 face repaints: source canvas
creation falls from 12,000 to six with the bounded cache. This measures
allocations with an instrumented canvas context, not real-browser frame rate.

## Working on the frontend assets

The 3D dice (Three.js + Rapier) live in `assets/src/` and ship as a prebuilt
`priv/static/dic_ex.min.js` (~2.7 MB) inside the Hex package. Rebuild it after
editing `assets/src/`:

```bash
mix dic_ex.build                 # alias: mix build  →  one-shot minified build
node assets/build.mjs --watch    # or: pnpm --dir assets watch  →  fast rebuilds on change
```

Gotchas:

- **Rendering checks:** Install Chromium with
  `pnpm --dir assets exec playwright install chromium`, then run
  `mix dic_ex.test_assets` for lifecycle, geometry, Rapier, WebGL and Canvas2D.
  CI runs `pnpm --dir assets test` and `pnpm --dir assets test:browser`
  as separate steps. A local Chrome can be
  selected with `DIC_EX_CHROME=/path/to/chrome`.
- **Visual review:** `pnpm --dir assets test:visual` writes both manual cups,
  their settled pools, a mixed pool and an atlas of every face for
  d4/d6/d8/d10/d12/d20 to `/tmp/dic_ex_browser`.
  Override the output directory with `DIC_EX_SCREENSHOTS`. Screenshots come from
  Chromium with real WebGL and software rendering; the fixtures exercise the
  actual hook/Three.js/Rapier code, not a full host LiveView application.

- **The bundle is a committed artifact.** `priv/static/dic_ex.min.js` is *not*
  gitignored and is listed in `mix.exs` `package: files:`. Always rebuild and
  commit it; a stale bundle ships a stale UI.
- **The build only emits the JS.** `priv/static/dic_ex.css` is hand-authored and
  is never touched by esbuild — edit it directly.
- **`assets/js/` is vestigial and empty.** Real sources are `assets/src/`; the
  esbuild entry point is `assets/src/index.js` (sets `window.DicExHooks`).
- **~2.7 MB is expected** for `dic_ex.min.js`: Rapier's WASM is inlined as
  base64 so consumers serve a single file. 2D-only apps use
  `dic_ex_2d.min.js` (entry `assets/src/index_2d.js`, about 23 KiB).
- **Package manager fallback is pnpm → bun → npm** (the build task auto-installs
  on first run). The project standard is **pnpm** (`assets/pnpm-lock.yaml`).

## Releases

A release is: version bump → changelog → quality gates → tag → Hex publish. The
version lives in three places that must agree — `mix.exs` (`@version`, line 4),
`CHANGELOG.md` (latest dated heading), and the git tag (`v<version>`).

1. **Bump `mix.exs`** — the `@version` module attribute only.
2. **Update `CHANGELOG.md`** (Keep a Changelog): promote the current
   `## [Unreleased]` block into a dated section
   (`## [x.y.z] - YYYY-MM-DD`, ISO date) and add a fresh empty
   `## [Unreleased]` above it. Keep only subsection headers that have entries.
3. **Verify consistency:**
   ```bash
   grep -m1 '@version' mix.exs
   grep -m1 '^## \[' CHANGELOG.md
   git tag --list 'v*'
   ```
4. **Quality gates** (see above) must pass.
5. **Rebuild assets** if `assets/src/` changed (see above), and commit the new
   `priv/static/dic_ex.min.js` / `dic_ex_2d.min.js` into the release (CI fails
   if they're stale).
6. **Commit and push.** Commit style is lowercase imperative:
   ```bash
   git add mix.exs CHANGELOG.md
   git commit -m "release: vx.y.z"
   git push
   ```
   Check the file list with `mix hex.build` (the tarball is gitignored).
7. **Publish a GitHub release** with tag `v<version>` (the tag must be
   `v<version>` because `mix.exs` sets `source_ref: "v#{@version}"`):
   ```bash
   gh release create vx.y.z --title "vx.y.z" --notes-file <(changelog section)
   ```
   `.github/workflows/publish.yml` then checks that the tag, `mix.exs` and
   `CHANGELOG.md` agree, runs the quality gates and runs `mix hex.publish`
   (package + docs). It needs the `HEX_API_KEY` repository secret:
   ```bash
   mix hex.user key generate --key-name github-actions --permission api:write
   ```
   Then `mix hex.info dic_ex` to confirm. To rehearse without publishing, run
   the workflow manually (`gh workflow run publish.yml`): it runs the same
   gates plus `mix hex.build` and `mix docs`, and uploads nothing.

Release gotchas:

- **A Hex version, once published, is immutable** — Hex rejects re-publishing the
  same `<package>-<version>` (after the first hour). Verify the version and
  tarball contents with `mix hex.build` before publishing the GitHub release.
  If the workflow fails before publishing, fix it and re-run the job; don't
  reuse a tag that already reached Hex.
- **Tag format is `v<version>`**, not bare `0.2.0`. A bare/missing tag breaks
  ex_doc source links.
- **Pre-1.0 SemVer:** while at `0.x`, breaking changes are allowed in a MINOR
  bump. After 1.0, follow strict SemVer.
- **Optional deps stay optional.** `phoenix_live_view` / `phoenix_html` /
  `jason` are `optional: true`; don't make them hard deps. The web component is
  conditionally compiled (`Code.ensure_loaded?`), so the core compiles with no
  web deps.
- **`MIX_ENV` doesn't matter for library publishing** — there's no `mix release`
  here.

## Conventions

- **Namespaces:** `DicEx` (core) and `DicExWeb` (optional web layer); mix tasks
  under `Mix.Tasks.DicEx.*`. One module per file.
- **Internal modules** carry `@moduledoc false`; public modules document `iex>`
  examples (doctest-ready) and `@spec`s.
- **RNG is a behaviour** (`DicEx.RNG`) threaded explicitly through evaluation for
  reproducibility — never call `:rand` ad hoc inside the pipeline.
- **Commits:** lowercase imperative summary (`docs: ...`, `release: ...`).
