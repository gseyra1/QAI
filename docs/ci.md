# In the pull request loop

QAI breaks the build when a regression slips through — but a silent broken build helps no one. The GitHub action posts the report **where the developer works**, and updates it on each run instead of stacking comments.

```yaml
- uses: gseyra1/QAI@v0.6.0
  with:
    base-url: ${{ steps.deploy.outputs.preview-url }}
```

That's it. Journeys are read from `qai.config.json`, failure captures are published as an artifact, the comment is posted or updated, and the job fails if the application regressed.

## Pinning the version

The ref decides which QAI runs. Without `version`, the action installs the `tilmiqai` version written in the `package.json` of its ref, and the package pins its runtime dependencies, and theirs, to exact versions: one ref, one tree. Use a release tag, `gseyra1/QAI@v<version>` as in the examples, or a commit SHA, and your job runs the same QAI until you change that line.

`@main` follows the repository, and the version it declares may not be published yet: between a version bump and its release on npm, the install stops with `tilmiqai@<version>, the version this ref of the action declares, is not published yet`. Pin a release tag instead.

Set `version` only to override what the ref pins, `latest` included.

Older refs do not give this guarantee. Tags up to `v0.5.0` predate it and install npm's `latest`. A ref that declares 0.5.0 installs 0.5.0, whose dependencies are still ranges (`playwright ^1.64.1`, `yaml ^2.9.0`): its tree can change between runs. The guarantee starts with 0.6.0.

## The comment

```markdown
<!-- qai-report -->
## ❌ QAI — regression detected

2 journey(s) in 6.8 s.

| | Journey | Result | Duration |
|:-:|---|---|---:|
| ❌ | `checkout-guest` | failed | 6.3 s |
| ✅ | `sign-in` | passed | 480 ms |

### `checkout-guest`

- ❌ `s8` — `pay with the test card`
  - `the order is confirmed` → `no element matches the target`
  - [screenshot at the moment of failure](https://github.com/acme/shop/actions/runs/1234567890) (`checkout-guest-s8.png`)
  - ↯ `POST https://preview.example/api/orders` → 500
  - ⚡ console: `Uncaught TypeError: order is undefined`

> No repair was applied on an assertion failure: it is an application regression, not a stale test.

Screenshots: artifact `qai-captures` from [the run](https://github.com/acme/shop/actions/runs/1234567890).
```

This is the body as QAI writes it. The first line is invisible once rendered: the action finds its own comment by it.

A green journey gets **no** detail section: only what needs action appears.

The quoted line matters. It tells the reviewer *why* nothing was repaired — the one useful piece of information in front of a red.

Everything that comes from the journey, the page or a model is shown as code: ids, intents, assertions, reasons, repair notes, warnings, request addresses, console messages. An error that stopped a journey outside a step (it could not start, or it threw midway: no step report is left) is shown as a code block, indented by two spaces. Markdown reads nothing inside code, so a console message or a server error cannot add a heading, a link, a mention or an HTML comment to the pull request. Line breaks in a value become spaces, control characters are removed, a run of more than 16 backticks is cut to 16 followed by `…` (GitHub stops reading a code span fenced by more than 80 backticks, and a block fenced by more than 255), and a value over 500 characters is cut with `…` (4,000 for an error block). The run is linked only when `--run-url` is a plain `http(s)` address; for any other value the report carries no link, and `qai run` says so on stderr.

The body stays under 60,000 bytes, below the 65,536 characters GitHub accepts. The headline, the count and the closing lines are always kept; what is cut is counted.

- **The table** lists 200 journeys at most, whatever the size of the body, and fewer when ids are so long that the rows would take the room the detail needs (the rows always get half of it). When it cannot list every journey, the journeys that failed take the rows first, then those that were healed; the rows kept stay in the order of the suite, and a last row counts the others with their result (`60 more journey(s): 60 passed`).
- **The detail** goes first to the steps that failed, then to the other steps of the journeys that failed, then to the journeys that passed. A section that does not fit whole ends with `… 12 step(s) not shown`; a failed journey whose failed step does not fit, or a section none of whose steps fits, is left out; one line counts both (`Report truncated: 3 journey section(s) omitted, 1 shortened — see the run.`).

## Captures

A capture is taken **only on failure** — 300 KiB per step would make a fifty-journey suite unmanageable. Captures land in `.qai/artifacts/`, which the action publishes as `qai-captures`; the comment links to it. The name is fixed and a workflow run refuses two artifacts with the same name: call the action from one job per workflow, not from a matrix or from two jobs of the same workflow.

The engine never writes to disk: it returns bytes and a name, the caller decides where they go. That is what will later allow sending captures somewhere other than a CI artifact without touching the engine.

## Repairing from CI

```yaml
- uses: gseyra1/QAI@v0.6.0
  with:
    base-url: ${{ steps.deploy.outputs.preview-url }}
    heal: 'true'
    provider: ./qa/provider.mts
  env:
    DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}
```

`heal` needs a model provider: the `provider` input, or the `provider` key of your `qai.config.json`. Its API key comes from the job's environment. Without either, the run exits 1 with `--heal requires --provider`.

Repaired resolutions are rewritten in the runner's working copy. What you do with them is up to you: commit them to the PR branch, or publish them as an artifact. The comment flags the repair; the diff is in the rewritten file. Add `strict: 'true'` if a repair should block the merge instead of passing: the job fails, and the repaired file is written all the same.

Only a journey that ends healed is rewritten. A journey that fails leaves its resolution file untouched, whatever it repaired before failing: it never leaves a repair to commit. The rule is per journey, not per job: a red job still holds the rewritten files of its journeys that ended healed (another journey failed, or `strict`). The action fails the job on a red run, so the step that commits or uploads the repaired files needs a condition such as `if: ${{ !cancelled() }}` to run then.

The comment counts the repairs that were not written on a line of their own (`N repair(s) tried in a journey that failed: not written.`). Each is tried again, and its model call paid again, on every run while the journey stays red, against the spend cap (`maxCost`) too: under a tight cap it can take the calls the other journeys need. A journey that needs more than its three repairs, or more calls than the cap allows, never ends healed by running again: regenerate it with `qai resolve`. See [repairing.md](repairing.md#a-repair-is-written-only-when-the-journey-ends-healed).

## Protecting the checks

A resolution is the oracle: whoever edits `.qai/resolutions/*.json` or a scenario decides what counts as green. Some edits weaken a check and stay well formed, such as a `numberEquals` on a total replaced by `visible` on its label, or an `absent` aimed at a target that never appears. QAI cannot tell such an edit from a deliberate one: it passes every validation and every replay.

When coding agents or other contributors open pull requests, require a human review on these paths:

```text
# .github/CODEOWNERS
*.qai.yaml           @your-org/qa
.qai/                @your-org/qa
/.github/workflows/  @your-org/qa
```

Then turn on **Require review from Code Owners** in the branch protection or ruleset of your default branch. Without it, the pull request that breaks the app can also relax the check that would have caught it.

## Options

| Input | Default | Role |
|---|---|---|
| `base-url` | — | required |
| `scenarios` | `qai.config.json` | files, directories, or glob |
| `config` | discovered | path to the configuration file |
| `states` | — | `StateProvider` module, for state declared by `given` |
| `provider` | — | `ModelProvider` module, required by `heal` unless `qai.config.json` names one |
| `heal` | `false` | repair stale targets (needs a provider) |
| `strict` | `false` | a repair fails the job, and so does an `absent` check with an unobserved zone in its scope |
| `comment` | `true` | post the report |
| `github-token` | `github.token` | token for posting the comment |
| `version` | the action's own | QAI version installed from npm, `latest` included, instead of the one the ref pins |
| `package` | — | npm install spec used instead of `tilmiqai@<version>` |

`states` and `provider` modules are loaded as ESM (`.mts`/`.mjs`, or `"type": "module"`). The action runs Node 22; a `.ts`/`.mts` module needs 22.18 or later.

## Installing another build

`package` replaces `tilmiqai@<version>` with another `npm install` spec —
typically a tarball packed earlier in the job. QAI's own self-test runs each
pull request's code through the action this way:

```yaml
- id: pack
  run: |
    npm ci && npm run build
    name=$(npm pack --pack-destination "$RUNNER_TEMP" --json \
      | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[0].filename')
    echo "tarball=$RUNNER_TEMP/$name" >> "$GITHUB_OUTPUT"
- uses: gseyra1/QAI@v0.6.0
  with:
    base-url: http://127.0.0.1:8899/
    package: ${{ steps.pack.outputs.tarball }}
```

The spec must install a built `tilmiqai` package, or the job fails at install.
A git URL does not qualify: `dist/` is not committed and QAI has no `prepare`
script to build it. `version` is ignored, with a warning when it is set.
Chromium is installed for the Playwright QAI resolves, not for another version
your project may pin.

`version` and `package` decide which code runs in the job, with its
environment and token: never set them from pull-request-controlled data (a
title, a branch name, a comment).

## Without GitHub

The CLI produces the markdown; the rest is yours:

```bash
qai run --base-url $URL --format markdown --out report.md
```

Or JUnit, which GitLab, Jenkins and Azure ingest natively — that is what makes
journeys show up in the "Tests" tab instead of drowning in a log:

```bash
qai run --base-url $URL --format junit --out report.xml
```

**One JUnit suite is one journey, one case is one step.** That is the
projection that keeps the useful information — which step gave way, on which
assertion — where one case per journey would reduce everything to a boolean.
The case name carries the intent, not just the id: `s4` teaches nothing to
whoever reads the "Tests" tab.

A skipped step becomes `<skipped/>`. A **healed** step stays green, with the
repair note in `<system-out>` — except under `--strict`, where it becomes a
`<failure>`: the report must say the same thing as the exit code.

A watchdog set to `warn` lands in `<system-err>` on a step that stayed green.
That is the only place it can land: `warn` does not change the verdict, which
is the point.
