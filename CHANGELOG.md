# Changelog

All notable changes to `tilmiqai`. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [SemVer](https://semver.org/); before 1.0, a minor version may break.

## [Unreleased]

### Security

- **The GitHub Action installs the QAI of its ref, not npm's latest.** `version`
  defaulted to `latest`: `gseyra1/QAI@v0.5.0` ran whatever npm published on the
  day of the run, and a release reached every pipeline at once. Without
  `version`, the action now installs the version in the `package.json` next to
  its `action.yml`, so a release tag or a commit decides the QAI that runs. An
  explicit `version`, `latest` included, still wins, and `package` still
  overrides it; the warning about an ignored `version` fires only when it was
  set. If the action cannot read its own version, it fails before npm runs.
  When the version a ref declares is not on npm yet (`main`, between a version
  bump and its release), the action says so instead of npm's bare `ETARGET`,
  and the documented examples name a release tag rather than `@main`. Older
  refs keep their behaviour: tags up to `v0.5.0` install `latest`, and a ref
  that declares 0.5.0 installs that release with its dependency ranges. The
  guarantee starts with this release.
- **Runtime dependencies are pinned exactly**: `playwright` 1.66.0 and `yaml`
  2.9.1, instead of `^1.64.1` and `^2.9.0`, and every package below them pins
  its own. A version of QAI installs one dependency tree, the one its tests ran
  on; a test fails if an update would let any of it float. A project that uses
  another Playwright keeps its own, and npm nests QAI's under `tilmiqai`:
  `npx playwright install chromium` then fetches the project's browser build,
  not the one QAI launches. Install QAI's with `qai install-browser`, which the
  README now uses.

### Added

- **`qai install-browser`** installs the Chromium of the Playwright QAI runs,
  resolved from QAI's own package as its import is, whatever Playwright the
  project puts at the top of `node_modules`. Further arguments go to
  `playwright install`, such as `--with-deps`.
- **A check that does not use a capture of an earlier step, which its
  expectation names, is reported**: `{{x}}` in neither its value, nor its
  target's name, nor any `within` name. The warning names what the check compares
  (its literal, or "no value, only" the check), the capture, its value and the
  step that read it. A capture that read the cart badge made "the total equals
  {{prix}}" false, and the model copied 129 from the screen. Never refused, and
  never sent to the model: refusing left `textContains "{{prix}}"`, green at every
  price. A capture read at the same step is never reported. Known limits: a check
  that does use a short, wrong capture by containment ("0" inside "129,00 €") is
  not reported, as in 0.5.0; a check that cannot use the capture (a count, "twice
  {{prix}}") is reported, so `--strict` stops on it.
- **A capture located by position only is asked about once**: an `nth` at some
  level of its `from`, and no non-blank name in it or any `within`. The model is
  shown what it read, where, and its own tree, never the full tree; secrets
  masked. Asked last: the whole-text question goes out first, exactly as in
  0.5.0, and a capture that still reads a whole text is not asked. The answer is
  adopted only if it passes every check again (on both trees with the built-in
  drivers), has no `nth`, has a non-blank name, holds in no name a digit, a value
  read at this step or a part of a known secret, reads another element than the
  proposed capture, gives the same warnings, reads no whole text, and leaves every
  other capture of the step with the same form and value; only the asked captures
  are taken from it. Otherwise the capture stays as proposed, with a note that
  `--strict` ignores: the question never adds a warning, never removes one, never
  refuses a step. At most two model calls per step, outside the attempts, asked
  even on the last one, counted by `--max-cost`; with the whole-text question, at
  most four model calls beyond a step's attempts. Every driver, with no extra
  screen read. Known limits: a positional capture the model confirms, or one that
  reads a whole text, stays; an answer that names another element by data with no
  digit and no whole value read at this step (a fragment of a title another
  capture read included) is adopted, and finds nothing once that data changes.

### Fixed

- **With the built-in drivers, captures and assertions are verified on the tree
  replay reads, too.** They were judged on the pruned tree the model is shown
  only, so a target with no name, unique while resolving, was ambiguous on replay
  next to an unnamed icon: green, then red, on identical data. A capture must now
  find the same element on both trees. An assertion must hold on both and read
  the same elements: the first match for `textEquals`, `numberEquals` and
  `stateIs`, every element read otherwise; `absent` and `countAtLeast` only have
  to hold. Nothing the pruned tree alone refused is accepted, and the tree sent
  to the model does not change. Third-party drivers are resolved as in 0.5.0.

### Changed

- A refusal caused by the full tree alone gets one fixed message, which quotes
  nothing from that tree: replay would read another element, so name it by a
  stable part of its name or within a named container rather than with `nth`.
- With the built-in drivers, "already true before the gesture" also counts a
  check true on the full tree, and the self-comparison warning is computed on
  both trees.
- The built-in drivers are read once per look, the pruned tree being derived
  from the full one. With them, a verification-only step no longer reads the
  screen before it.

## [0.5.0] - 2026-11-04

### Added

- **A capture can read a value inside a sentence.** `after` and `before` keep
  what stands between two literals: "Order CMD-1042 is confirmed" reads
  `CMD-1042`. A missing bound fails the capture rather than returning the whole
  sentence. Resolution format v4, stamped only on files that use them; 0.4.x
  refuses those files, everything else stays readable.
- **`qai resolve --strict`.** A warning writes nothing and exits 1. What QAI
  rewrote and checked again is now a `note`, not a warning, and does not stop it.
  A flag only: `strict` in `qai.config.json` speaks of repairs at replay.

### Changed

- **An action target whose name holds a number is reported** ("Panier 1" is gone
  when the cart changes).
- **A capture reading a whole text of two words or more is asked about once**, with
  its description: the prompt alone never produced a bound (0 of 3 runs). At most
  two extra model calls per step, and it cannot make a step worse: only the bounds
  are taken from the answer, and they must pass every check again.
- **A capture frozen in a target name, or in a `from`, is rewritten to `{{name}}`**,
  as it already was in a value. It was green at resolving and red on replay (3 of
  3 runs).
- A literal value is now rewritten even when the target already uses the capture.
- Two captures of equal value are asked about instead of being picked by phrase
  order. A number's length is measured on the number, not on the captured text.
- When a question asked before acting gets a refused answer, the questioned
  proposal is kept at once: the turns left go to repairing the checks.

### Fixed

- **A target name emptied by an empty capture fails the check**, instead of
  matching every node. A red journey turned into an unconditional green.
- An assertion or a capture whose target is named by the capture it uses is no
  longer reported as "located by the very value": the name follows the value.
- A check comparing a capture with the element it was just read from is reported:
  it cannot fail.

## [0.4.2] - 2026-11-04

### Security

- **Known secrets are masked before reaching the model provider.** Generation and
  repair sent the screen tree, the current address and capture values in clear:
  only rejections were masked. An `{{env.NAME}}` value typed into a non-password
  field, redisplayed by the application, or carried by the address reached the
  provider as is, on every later step. Everything sent to a provider now passes
  through `SecretRegistry` at one single point. If you ran `qai resolve` or
  `qai run --heal` with a third-party provider on such a value, treat that value
  as exposed and rotate it. What masking still misses is listed in
  [docs/model.md](docs/model.md#what-reaches-the-provider-and-what-redaction-misses):
  a value the application reformats, or splits across several elements.
- **Secrets are known earlier and for longer.** Generation and replay register
  the variables an intent or an expectation names before the first screen; replay
  also registers every `{{env.NAME}}` of the resolution. Within one command, what
  a journey learned stays masked in the next ones.
- **A secret is recognised once encoded.** `p@ss` in `?q=p%40ss`, in the current
  address or a network URL, was not masked, in reports either. The text is now
  also searched as it reads decoded: up to three URL encodings, and JSON escapes.
- **A value read from a secret is masked.** `extract: number` turned `00738291`
  into `738291`, which no longer matched.
- **A secret is masked whole.** A secret containing or overlapping another left
  its end in clear. `Bearer {{env.X}}` registered only the whole string: `X` on
  its own was missed.
- Generation warns when a value is too short to be masked, as replay already did.
  `a b` counts as two characters: an address can show it as `ab`.

### Changed

- **Masked values read `[secret]`, not `***`**, in reports and for the model. An
  application displays `Card **** 4242`: the mask could not be told from real
  text.
- **A proposal copying `[secret]` is refused.** The model now sees the mask, and
  could type it or store it in an address. A step that must `navigate` to an
  address holding a secret can no longer be resolved that way: it used to store
  the secret itself in the versioned file.
- `generateResolution` and `runScenario` take an optional `knownSecrets`, to share
  what was learned across journeys.
- `HealRequest` has a required `redact` function. A custom `Healer` must pass what
  it sends to a third party through it: `snapshot` stays unmasked.
- Playwright 1.64.1, development dependencies and CI actions updated.

## [0.4.1] - 2026-10-17

First npm release since 0.3.0: it ships 0.4.0 and 0.3.1, never published on
their own — read both.

### Added

- **Generation sends back, once, an assertion already true before the
  gesture.** On a step with an intent, each assertion is also evaluated on the
  screen the step started from. True there, it proves nothing about the step
  (measured: a `navigate` reload with an assertion true anyway). It goes back to
  the model before acting when possible, so the gestures can still be fixed,
  otherwise after. Resent unchanged (a deliberate invariant), or still true
  before, it is accepted with a warning. One extra turn per assertion at most;
  before acting only if a turn is left to repair the checks after it; never on
  the last attempt, nor on a verification-only step, nor for
  `noFailedRequests` / `noConsoleErrors`. It is asked as a question, not a
  rejection, and never fails a step: if the answer is refused and no turn
  repairs it, the questioned proposal is kept, with the warning.
- **Generation no longer freezes a capture as a literal.** When the
  expectation names `{{name}}` and the check does not use it: a value equal to
  the capture's current value is rewritten to `{{name}}` (warning); a value
  containing it is refused with the exact rewrite; a value that is only part of
  it is reported. Under 3 characters, equality is asked once as a question
  (`1` may be another number) and never rewritten, containment only reported.
  Containment needs word boundaries; equality is tried on every named capture
  before containment, longest value first.
- **Action input `package`**: install any npm spec (a local `.tgz`) instead of
  `tilmiqai@<version>`. The selftest now builds the branch and runs the Action
  on that tarball, so a pull request tests its own code; a separate workflow
  still tests the published `latest`.
- **iOS first-session checklist** in `docs/driver.md`: what to check, and send
  back, on the first real device or simulator run.

Measured with DeepSeek: the question catches what it should and raised no
false alarm, but a model can insist on a check that proves nothing — then only
the warning remains. Read the `warning:` lines of `qai resolve`.

### Changed

- The library example's last step (`s5`) is now verification-only: it no
  longer invents a gesture to state what the screen already shows. The demo
  library shows the loan reference in its own node (a capture reads a whole
  node; a value inside a sentence cannot be isolated), so `s5` now checks
  `{{reference}}` instead of a frozen `EMP-4418`. Resolution regenerated with
  DeepSeek, format v3.

### Fixed

- The first checks turn after the actions now tells the model why the captures
  and assertions proposed with the gestures were rejected. It used to ask again
  without the reason. A verification-only step, which proposed nothing yet,
  gets no such list.

## [0.4.0] - 2026-10-02

Tagged, never published to npm: ships with 0.4.1.

Resolution format v3 (portable URL checks, verification-only steps), an
**experimental** iOS driver, and generation that refuses more of what proves
nothing.

Upgrading from 0.3.0, the last version on npm: read [0.3.1](#031---2026-09-29)
too — it was never published, and its changes reach npm with this release.

### Added

- **iOS driver (experimental).** `IosDriver` drives an iOS app through Appium +
  XCUITest over W3C WebDriver. **Never run on a device or simulator**: it is
  tested against a fake Appium server that checks every HTTP call. Expect rough
  edges, and please report device results.
  - CLI: `--platform ios --app <bundle-id|path.app/.ipa> [--device <udid|name>] [--appium-url <url>] [--platform-version <v>] [--capabilities <json>]`.
    Same keys in `qai.config.json`: `platform`, `app`, `device`, `appiumUrl`,
    `platformVersion`, `capabilities`.
  - `--capabilities` / `capabilities` pass extra session capabilities (WDA
    signing, `appium:noReset`, `appium:newCommandTimeout`). The flag is merged
    over the config, key by key. Keys QAI sets itself (`platformName`,
    `automationName`, `app`, `bundleId`, `udid`, `deviceName`,
    `platformVersion`, prefixed or not, also inside `appium:options`) are
    refused.
  - Resolutions are written to `.qai/resolutions/<id>.ios.json`, next to the
    web ones.
  - Prerequisites (not dependencies): macOS + Xcode, Appium 2/3, XCUITest
    driver ≥ 4.17.
  - Limits: one journey at a time (`workers` forced to 1); `--headed` refused;
    `hover`, `upload` and `expectDialog` refused; network and console not
    observed, so `noFailedRequests`/`noConsoleErrors` fail and active
    `watchdogs` are refused; StateProvider `cookies`/`storage` refused,
    `entry` opens as a deep link.
  - The generation prompt follows the platform: deep links, location
    `"<bundle id>/<navigation bar title>"`, `swipe` offered.
- **Verification-only steps.** A step may omit `do` when it has
  `expect`/`capture`. Its resolution has `"actions": []`, and it replays with
  no gesture.
- **Portable URL checks.** A generated `urlEquals` on the app's own origin is
  stored relative (`"/login"`, `"orders?id=3"`, `"."`) and resolved against
  `--base-url` at replay. A path-absolute value (`"/"`, `"/orders"`) is
  rewritten by the same rule as `navigate`.
- **Mixed suites.** A journey with no step for the platform being run is
  skipped by `resolve`/`check`/`run`, with a line on stderr. A selection left
  empty fails.
- **Generation warns** (never refuses) when an assertion's target is located by
  the value it asserts (`textEquals "1"` on `{ role: text, name: "1" }`), or a
  capture by the value it reads. Refusing pushed a real model toward worse
  checks.
- **Generation refuses, and sends back to the model:**
  - a `urlContains` holding an absolute app URL, or one that cannot fail
    (`""`, `/`, the host, a value contained in the base);
  - a `fallback.testId`/`accessibilityId` that is not the identifier of the
    element the primary locator found (repairs too);
  - any key outside the resolution schema, at every level, with the key named;
  - a `value` on `visible`/`absent` (never compared) and `countAtLeast 0`
    (true on any screen).
- `qai --version`.
- GitHub Action: `provider` input, passed to `--provider`.
- A module given to `--states`/`--provider` that fails to load as ESM gets a
  hint: use `.mts`/`.mjs` or `"type": "module"`; `.ts`/`.mts` needs
  Node ≥ 22.18.
- Exports: `IosDriver`, `IosDriverError`, `IosDriverOptions`,
  `IosDriverErrorCode`, `runsOn`, `OBSERVATION_VERSION`.
- `CHANGELOG.md`.

### Changed

- A missing check value is named (`textContains needs a "value"`) instead of
  reported as `"undefined" not found`.
- iOS: a navigation bar no longer gets a test id (its identifier is the screen
  title). `Backspace`/`Delete` send `\u0008\u007F`, WebDriverAgent's own
  delete sequence.
- Report wording off the web: the fallback warning no longer says "will not
  survive the mobile port", and the summary no longer blames a `warn`
  watchdog when the suite has no web entry.
- `npm run measure` (repo only) prints in English.
- Examples: `library-loan` moved to `examples/library/` (it targets the library
  demo, `npm run demo -- --app library`), so `run examples/` passes against
  the shop. `cart-confirmation` says "the cart holds at least one item", which
  is what its `countAtLeast 1` checks.
- CI runs the tests on Node 22 and 24.

### Fixed

- When `resolve` ran out of attempts in the checks phase, the last refusal was
  missing from the report.

### BREAKING CHANGES

- **Resolution format v3.** `RESOLUTION_VERSION` 2 → 3. A file is stamped v3
  only when it needs it (a relative `urlEquals` or empty `actions`), otherwise
  v2. **QAI ≤ 0.3.x refuses v3 files** ("resolution is v3, this QAI reads up to
  v2"). v2 files keep working, and v2 no longer triggers the stale-resolution
  warning.
- **Scenario loader: unknown keys are refused**, at the top level, in `given`
  and in steps, with a near-miss hint (`unknown key "Do" — did you mean
  "do"?`). Ignored, a misspelled `do` next to an `expect` turned the step into a
  verification-only step and dropped its gesture. Also refused at load:
  `do: ""` or `do:` with no value, `per_platform: {}`, an empty `per_platform`
  entry, a `per_platform` key other than `web`, `mobile`, `ios`, `android`.
- **`runScenario({ …, baseUrl })`.** New `RunInput.baseUrl`. Without it, a
  relative `urlEquals` is compared raw and fails. `runSuite` and the CLI pass
  it already; direct embedders must too. `generateResolution` also takes
  `baseUrl`; without it, absolute URLs are kept and a warning is reported.
- **`runScenario` and `generateResolution` throw before any gesture or model
  call** when the resolution was written for another platform than
  `driver.platform`, or when the scenario has no step on that platform. They
  used to run and could end green.
- **Observation checks fail on drivers without `drainObservations`.**
  `noFailedRequests`/`noConsoleErrors` fail with "not observable on
  <platform>" instead of passing vacuously. Affects custom drivers.
- **Replay: a `textContains` with an empty value fails** (typically a
  `{{capture}}` that came back empty). It was true on any text.
- **`IssueKind` widened** with `'unexpected-actions' | 'empty-step' |
  'platform-mismatch' | 'not-on-platform' | 'relative-navigate'`: exhaustive
  `switch`es stop compiling. `checkConsistency` / `qai check` reject pairs
  0.3.0 accepted:
  - a verification-only step whose resolution still has actions;
  - a step that neither acts nor verifies on the platform;
  - a resolution for another platform;
  - a relative `navigate` off the web.
- **CLI exits 1 on:** `--app`, `--device`, `--appium-url`,
  `--platform-version` or `--capabilities` without `--platform ios`; an unknown
  `platform` in `qai.config.json`; an unknown `--format` (it used to write the
  text report under the requested name).
- **Generation refuses more** (see Added). A `resolve` or `--heal` that passed
  with 0.3.x can now need more attempts, or fail. Replay of existing files is
  unaffected.
- `GenerateStepReport` gains `warnings`. What was accepted but deserves a read
  (an absolute URL kept without a base, a target located by its own value) moved
  out of `rejections`; `qai resolve` prints it as `warning:`.

### Upgrade

1. Upgrade QAI everywhere that reads your resolutions (CI, the GitHub Action
   `version` input if pinned, teammates) **before** committing files stamped
   v3, or scenarios with verification-only steps: 0.3.x refuses those with
   `step "sN" has neither do nor per_platform`, without an upgrade hint.
2. Run `npx qai check` on your suite and fix what the loader now refuses
   (unknown keys, empty `do`, empty or unknown `per_platform`).
3. Teams mixing 0.3.x and 0.4.x on a base URL with a path prefix: pass
   `--base-url` with a trailing slash. A relative `navigate` (`"."`) is stamped
   v2, but 0.3.0 resolves it against a prefix without a trailing slash
   differently — the run fails, it does not pass.
4. Embedders: pass `baseUrl` to `runScenario` (and `generateResolution`);
   expect throws on a platform mismatch; handle the new `IssueKind` values.
   Custom drivers: implement `drainObservations()` or don't use
   `noFailedRequests`/`noConsoleErrors`.
5. `--states`/`--provider` modules are loaded as ESM. In a `"type":
   "commonjs"` project (what `npm init -y` writes), rename `.ts` to `.mts`. A
   `.ts`/`.mts` module needs Node ≥ 22.18.
6. Existing v1/v2 resolutions need no regeneration. A v1 file still triggers
   the "regenerate with qai resolve" warning.
7. iOS: see [docs/driver.md](docs/driver.md#ios-driver--experimental).

## [0.3.1] - 2026-09-29

Not published to npm; shipped with 0.4.1.

### Added

- `examples/provider-deepseek.ts`: a provider for a JSON-mode model without
  schema-constrained output. The schema travels in the system message, and a
  malformed answer is sent back to the model like any refusal.
- A second demo app, `npm run demo -- --app library`, whose vocabulary never
  reached the prompt, with its journey `library-loan`.
- A step warning when a secret is too short (≤ 2 characters) to be redacted.

### Changed

- **Portable navigation.** A generated same-origin `navigate` is stored relative
  to `--base-url` (its path prefix kept), and rewritten before it is played, so
  what is versioned is what was verified. The web driver normalises its base
  with a trailing slash.
- **`{{env.NAME}}` is refused** in generation when the intent does not name
  `NAME`.
- **`--attempts` default 3 → 5**: a failing step can cost up to 5 model calls
  during `resolve`. `resolve` prints `(N attempts)` beside every step that
  needed more than one.
- A provider that throws (non-JSON, empty or truncated answer) costs one
  attempt instead of aborting the remaining scenarios.
- `SecretRegistry.add()` returns `boolean` (was `void`).

## [0.3.0] - 2026-09-03

### Added

- URL checks: `urlContains`, `urlEquals`.
- Typed values from the environment (`{{env.NAME}}`), treated as secrets and
  redacted from every report and from what reaches the model.
- `--tags` selection, JUnit report (`--format junit`).
- Actions: `select` by label, `expectDialog` for native dialogs, `upload`
  (confined to the scenario's folder, symlinks resolved).
- Network and console observation: `noFailedRequests`, `noConsoleErrors`, and
  `watchdogs` (`off`/`warn`/`fail`).
- Nearest labels suggested when a target goes missing.
- The engine is exported for embedding (`runScenario`, `runSuite`,
  `checkConsistency`, …).

### Changed

- **Resolution format v2**: the observed accessible names now match Chromium
  (text of generic containers, descendants' names, hidden subtrees, `<br>`). A
  v1 resolution warns instead of failing silently; regenerate it with
  `qai resolve`.
- A missing resolution is reported instead of stopping the command.
- A misspelled or non-object `watchdogs` block stops the command.
- Runtime messages in English.

[0.5.0]: https://github.com/gseyra1/QAI/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/gseyra1/QAI/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/gseyra1/QAI/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/gseyra1/QAI/compare/v0.3.0...v0.4.0
[0.3.1]: https://github.com/gseyra1/QAI/compare/d9b5430...43ceebe
[0.3.0]: https://github.com/gseyra1/QAI/tree/v0.3.0
