# Security Policy

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting on
this repository (*Security* → *Report a vulnerability*), or email
mouaad.gseyra@gmail.com.

Expect an acknowledgement within 72 hours and a fix or mitigation plan within
14 days for anything rated high or critical.

## Supported versions

Only the latest published version of `tilmiqai` receives fixes.

## Supply-chain posture

QAI is a developer tool that runs in CI with access to your source tree, so its
own dependency chain is part of your attack surface. What we do about it:

- **Install scripts are disabled** everywhere — `.npmrc`, CI and the composite
  action. Lifecycle hooks are the entry vector of npm worms; nothing in this
  project needs them. Playwright downloads browsers through an explicit
  command, never a hook.
- **GitHub Actions are pinned to commit SHAs**, not mutable tags. A tag can be
  repointed at hostile code without anything changing here.
- **The QAI action installs what its ref names**, since 0.6.0.
  `gseyra1/QAI@<tag>` installs that release of `tilmiqai`, not npm's
  latest, and the package pins its runtime dependencies, and theirs, to exact
  versions. A new release reaches your pipeline when you change the ref, not
  before. Older refs do not: tags up to `v0.5.0` install npm's latest, and a
  ref that declares 0.5.0 installs that release, whose dependencies are ranges.
- **CI runs with read-only permissions** and a blocking `npm audit`.
- **Registry signatures are verified** on every CI install.
- **No vendor SDK is bundled.** The published package has two runtime
  dependencies. Your model provider — and therefore your API key — stays in
  your own code.

## What QAI does with your data

QAI drives a browser against a URL you supply and, when you enable tiers 2 or
3, sends the accessibility tree, the current address and the values it captured
to the model **you** configured. Known `{{env.NAME}}` values are masked first;
[docs/model.md](docs/model.md#what-reaches-the-provider-and-what-redaction-misses)
says what that covers and what it does not. It has no telemetry, no network calls
of its own, and no credentials of its own.

## Resolution files are input

`.qai/resolutions/*.json` is versioned, so a pull request — from a person or an
agent — can change it. QAI validates every file when it loads it, before any
gesture, and refuses the whole file on any problem
([docs/resolving.md](docs/resolving.md#loading-a-resolution)): an unknown
gesture, check or locator key, a locator with neither a role nor a name, a
check or capture locator that can match the root of the screen, a presence
check or capture on layout wrappers only, a `countAtLeast` below 1, an `allow`
fragment every entry holds (blank, or `/`, `http`, `https://`…), a
`urlContains` that is blank or only a piece of the scheme (`/`, `:`, `http`,
`https://`), a blank `textContains`, a web `navigate` to
a scheme other than http or https (`file:`, `data:`, `javascript:`…). Under a
base URL that is not http(s), the web driver replays only a path under the
directory of the entry. What only the screen tells, such as a check that names
the iOS app node, is caught when the step is replayed: it fails. Replay
substitutes `{{env.NAME}}` in two places only, and only where the scenario
names NAME, as a whole word: a value a gesture types (`fill`, `select`) must be
named by that step's intent; an assertion or a capture, which compares the
value inside the engine, by some text of the scenario (every string of it is
judged, its literal bounds and `allow` fragments included). Anywhere else (a
target, an address, a prompt text, a key) a template is passed on literally:
its value is never typed, sent or compared, only learned to be masked in
reports. `qai check` reports an unnamed one, and `qai run` refuses it before
playing anything. So an edited resolution cannot make replay type a variable
of your CI into a step that does not ask for it, nor compare one the scenario
never names.

What validation does not catch: a well-formed change that weakens what a step
proves (a `textEquals` replaced by a `visible`, an `absent` on a target that
never exists, an `allow` fragment that tolerates the request a step should
catch), a `urlContains` that only names the application — its host, port,
base path or bundle id: generation refuses it, but the loader does not know the
base URL —, a navigation to another http(s) origin, and a variable the scenario
names that is relayed through a capture reading a field the secret was typed
into. Review resolution diffs as you review code, and protect
`.qai/` with code owners.
