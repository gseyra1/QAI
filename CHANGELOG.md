# Changelog

All notable changes to `tilmiqai`. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [SemVer](https://semver.org/); before 1.0, a minor version may break.

## [Unreleased]

**Before upgrading: `qai.config.json` is now read strictly.** `qai run`,
`qai check` and `qai resolve` stop with exit code 1, before a scenario is
loaded, on a file that holds any of these. All of them ran on 0.6.0 and
earlier, where the key was dropped or the last value kept, without a word:

- a key QAI does not know — a typo (`"stict"`), a comment key (`"//"`,
  `"$comment"`), or the name of a flag that was never a setting (`"heal"`,
  `"format"`, `"out"`, `"headed"`: they are options of one run);
- a value of the wrong type (`"strict": "true"`, `"maxCost": "0.50"`,
  `"platformVersion": 18`), `null`, or an empty string: write `"tags": []` or
  remove the key where `"tags": ""` meant no filter, and remove a placeholder
  `"baseUrl": ""` that `--base-url` always overrode;
- a number out of range that a flag overrode (`"workers": 0` with
  `--workers 2`). Without the flag it already stopped the command, under the
  name of the flag (`--workers requires…`);
- a key written twice in one object, at any depth: JSON kept the last one;
- in `watchdogs.allow`, a blank fragment or a piece of the scheme (`/`, `:`,
  `http`, `https://`…); a `tags` item holding only commas.

The message names the file, the key, and the nearest known key:
`qai.config.json: unknown key "stict" — did you mean "strict"? (allowed: …)`,
`qai.config.json: maxCost must be a number > 0, got a string`. Fix or remove
the key it names and run again: one key is reported per run, and `qai check`
reads the file without a browser or a model. In the GitHub Action the job
fails at the replay step, the message is in that step's log, and no
pull-request comment is posted or updated: one left by an earlier run stays as
it was. The stop is the whole change: the command exits 1 and plays nothing,
it never turns a run green. What these files did before could: `"stict": true`
or `"strict": "true"` left strict mode off, so a repair, or an `absent` check
over an unobserved zone, passed where the file asked for a failure; so did a
second `"strict": false` further down the file, as a merge of two branches
writes it without a conflict; `"maxCost": "0.50"` left the run without its
spend cap; a misspelled `watchdogs` left both watchdogs off, and
`"allow": [""]` made both pass on a page whose API answered 500, under a level
that read `fail`. Expect the run that follows the fix to apply the setting for
the first time, and to fail where it bites. The examples of
[configuration.md](docs/configuration.md) as 0.6.0 published them load
unchanged (see Changed).

**Scenario files are read by type too.** `qai run`, `qai check` and
`qai resolve` stop with exit code 1 on a `*.qai.yaml` that holds any of these.
All of them loaded on 0.6.0 and earlier, where the field was dropped, or kept
with a value nothing matched, and the journey was played without it or with
part of it:

- an `only` that is not a non-empty list of platforms. When no item was a
  platform (`only: [wbe]`, `only: [Web]`) or the list was empty, the step was
  skipped on every platform and `qai check` called the journey consistent;
  written as a string (`only: web`), the restriction was ignored and the step
  was played everywhere;
- a `platforms` that is not a list of platforms. When no item was a platform
  (`platforms: [wbe]`), the journey was left out of the run as having no step
  for the platform; written as a string (`platforms: web`), it was played on
  every platform;
- a `tags` that is not a list of strings. Written as a string
  (`tags: critical`), or holding only numbers (`tags: [2026]`), it was never
  selected by `--tags`;
- a list of these three where one item is wrong and the others are not
  (`only: [web, Mobile]`, `platforms: [web, andriod]`, `tags: [smoke, 2026]`).
  **These journeys worked**: the valid items applied, so the step was played
  on the web and `--tags smoke` selected the journey; only the wrong item did
  nothing (no step on mobile, no selection by `--tags 2026`). The whole list
  is now refused: correct the platform, quote the number (`"2026"`);
- a `given` that is not a map (`given: anonymous-visitor`): the journey was
  played without its starting state; so was one written with a YAML
  collection tag (`given: !!omap`). Inside it, a `state` that is not a string
  or a `fixtures` that is not a list of strings (`fixtures: catalogue`) was
  handed to the state provider as it was;
- a `capture` that is not a map (`capture: [price]`, `capture: price`): the
  capture was dropped. An empty map, or a description that is not a string
  (`price: 42`), was kept as it was; so was a capture name the format does
  not allow (`le-prix`, `prix_affiché`, `1prix`), and for the first two no
  `{{name}}` could read the value back;
- a `title` that is empty (`title: ""`): it was kept, and the journey ran
  under an empty title;
- any of these keys with nothing after it (`tags:`, `only:`, `given:`,
  `capture:`): YAML reads null, which was dropped like the rest. Remove the
  key.

The message names the file, the step and the field, and says what it found:
`checkout.qai.yaml: step "s7": "only" must be a non-empty list of web, mobile,
ios, android — got "wbe"`, `scenario: "tags" must be a list of strings — got
"critical", which is not a list`, `… — got 2026, a number: quote it to write a
string`. A text, a number or a boolean is shown; a list or a map is only
named (`got a map`), so that a `given.state` or a `fixtures` that held a map
is not copied into the log of the run. Fix the field it names and run again:
one field is reported per run, and `qai check` reads the files without a
browser or a model. The stop is the whole change: the command exits 1 and
plays nothing, it never turns a run green. Expect the run that follows the fix
to play the step, apply the state or select the journey where it did not
before, and to fail where that bites. The scenarios of `examples/`, and those
0.5.0 and 0.6.0 published, load unchanged (see Changed).

Some replay verdicts differ from 0.6.0: the web replay now waits for what a
gesture started before judging, so checks that passed before the application
reacted now fail, and a target mounted shortly after a gesture is now found
(see Fixed). No look comes earlier than 0.6.0's after the same gesture, so a
positive shown for less time than the slowest request the same gesture
started (a toast during a slow refetch) can be gone by the first look, where
0.6.0, on a page already idle, saw it: assert the lasting outcome. A step
with `absent`, `noFailedRequests` or `noConsoleErrors` looks at those checks a
second time, so it takes longer when it passes.

From code (`runSuite`, `runScenario`), a `watchdogs` object whose `allow`
holds a blank fragment or a piece of the scheme no longer silences every
failed request, nor, for a blank one, every console error: a run that passed
with it under `fail` can now fail, and under `warn` gain warnings (see
Changed). The command line is not concerned: the file that holds such a
fragment stops it.

`countAtLeast` counts only the matches that show something, so a count that
held only by an empty element (no name or a name made of invisible characters,
no value, nothing named inside, or a hidden leaf) now fails (see Fixed). It
never counts more than 0.6.0 did. Two shapes of a correct file can turn red
with it: a count whose target carries `nth`, when that position lands on an
empty element, and items whose only content became something the tree gives
no name: a bare text of more than 120 characters, an image or a medium with no
name, or content under `aria-hidden`
([engine.md](docs/engine.md#what-a-count-counts)). A step holding a count now
asks the driver for unobserved zones on each look, as a step with `absent`
does, so it can take longer. The format version of resolution files did not
rise for this reading: read by 0.6.0 or earlier, a file written now is counted
the old way.

On the web, `absent` no longer passes silently over what the driver does not
read (the content of shadow roots, frames, and every other open tab or
window): under `--strict` it fails, otherwise it passes with a warning. What popups and new tabs request,
log or throw now counts for the step during which it happens, while they
are pages of that step (see Changed).

A resolution file that is malformed, or out of QAI's vocabulary, no longer
replays: it is refused when it loads (see Changed). Files QAI 0.5.x and 0.6.0
write still load and replay, except eight shapes those versions could write —
five refused at load, the two `{{env.NAME}}` cases by `qai check` and `qai
run`, and the last one only when its step is replayed —, listed in
[resolving.md](docs/resolving.md#files-written-by-earlier-versions) with the
fix for each:

- a locator with neither a role nor a non-empty name (`{}`, `{ "nth": 5 }`),
  or a check or capture locator that can match the root of the screen
  (`{ "role": "group" }` with no name, no `within` and no `nth` past 0):
  `visible` and `countAtLeast 1` held on any screen. A `textContains` on such
  a locator could still prove something; it is refused too. Regenerate with
  `qai resolve`;
- a `visible`, `absent` or `countAtLeast` check, or a capture, whose locator
  holds only unnamed groups (`{ "role": "group", "nth": 1 }`): a layout
  wrapper that an error page has too. Regenerate with `qai resolve`;
- on the web, a `navigate` to `file:`, `data:` or any scheme but http(s):
  it never reached the application. Regenerate with `qai resolve`;
- an `allow` fragment every entry holds — blank, or for `noFailedRequests` a
  piece of the scheme such as `/`, `http` or `https://` —: the check could not
  fail. Remove it, or name the path it tolerates;
- a `urlContains` that every address holds (`/`, `:`, `http`, `https://`,
  blank), or a `textContains` whose value is blank: true on any screen.
  Regenerate with `qai resolve`;
- a typed `{{env.NAME}}` whose NAME the step's intent holds only inside a
  longer word (`QAI_API_KEY` for `API_KEY`). Name the variable in the step's
  `do:`;
- an `{{env.NAME}}` that no text of the scenario names, in an assertion or a
  capture. Name the variable in the scenario: in a `do:` or a capture
  description the cache is kept; in an expectation, which keys its assertion,
  run `qai resolve`;
- a check or capture that matches the root wrapper of the screen by its name
  (on iOS, the app node: `{ "role": "group", "name": "<App>" }`), or a
  `visible`, `absent` or `countAtLeast` check or a capture on unnamed groups
  under it (`{ "role": "group", "within": { "name": "<App>" } }`, the
  window), or an unnamed locator matching a page whose body holds only text
  (`{ "role": "text" }`): the file loads and passes `qai check`, since only
  the screen tells, then the step fails at replay. Regenerate with `qai
  resolve`.

With `--heal`, a healer or a model provider that fails during a repair no
longer leaves the journey with an error and no report: the step that needed
the repair fails, and the journey is reported whole. `qai run` exits 1 as it
did, with and without `--strict`. Three things follow. With the Node API,
`runScenario` no longer rejects in that case: a harness that caught
`BudgetExceededError`, or any provider error, around it now reads it, as
text, in the failed step's `error`. A repair made in an earlier step of the
same journey is now in the report; the resolution file stays untouched, as
it did in 0.6.0, like the file of any journey that ends failed (next
paragraph). And with the Node API, a `Healer` of your own whose result is not
a `HealResult` now fails the step, where 0.6.0 took it as a repair or let it
pass with the warning (see Fixed).

`qai run --heal` writes a repair only when its journey ends healed. In 0.6.0 a
journey that failed after a repair still had its resolution file rewritten,
with a repair the run did not vouch for: the repaired step could be the one
whose own check then failed. Such a journey now leaves its file untouched,
byte for byte. One run on the same files gives the same verdict and the same
exit code as before; the run after it can differ, where 0.6.0 had written a
file (below). What changes:

- A journey that ends failed leaves no repair to commit. The rule is per
  journey, not per command: a command that exits 1 still rewrites the files
  of its journeys that ended healed (another journey failed, or `--strict`).
  A pipeline that committed the rewritten files of a red run now finds only
  the files of the journeys that ended healed in that run.
- The text and markdown reports count the repairs that were not written on a
  line of their own (`N repair(s) tried in a journey that failed: not
  written.`).
- The repair of a journey that stays red is tried again, and its model call
  paid again, on each run, against `--max-cost` too.
- A journey that needs more repairs than one run allows is no longer repaired
  over several runs. Past its three repairs (the CLI has no setting for that
  budget) it stops on `heal budget exhausted (3)` and ends failed, so nothing
  is written and every run makes the same three repairs, pays for them and
  stops at the same place; 0.6.0 wrote them from the red run, and a second
  run ended healed with exit 0. The same holds for a journey that needs more
  model calls than `--max-cost` allows. Regenerate such a journey with `qai
  resolve`, or raise the cap when the cap is what stopped it; with the Node
  API, raise `healBudget`.

See Changed.

A driver that fails in the middle of a journey (a browser that crashes, an
Appium session that ends, a connection lost during a target lookup, a settle
or a look) no longer leaves the journey with an error and no report: the step
being played fails with `the step could not be completed: <the error's
message>`, the steps before it are kept and the steps after it are skipped.
`qai run` exits 1 as it did. What reads the result has to follow: in the JSON
output, and in `SuiteEntry` with the Node API, `report` is set where it was
`null` and the entry has no `error`, so a consumer that tested
`report === null`, or read `error`, to tell a driver failure must read the
failed step, whose `error` starts with `the step could not be completed:`.
`--format junit` lists one test case per step where it had a single one, and
`runScenario` no longer rejects in that case. A journey that could not start
is reported as before (see Changed).

`qai run` plays no journey while one file of the suite is refused or
inconsistent, as it already did for an inconsistency: run `qai check` before
upgrading QAI in CI. Older resolutions, such as those QAI 0.3.x wrote (its
generation checked only gesture kinds), can be refused for these shapes or for
a stray key: regenerate them.

### Security

- **A resolution can no longer make replay read a variable the scenario does
  not name.** Replay reads `{{env.NAME}}` in typed values (`fill`, `select`)
  and in assertions and captures, and an edited resolution could make it type
  a CI secret into the page under test. A typed value is now valid only when
  the step's intent on the platform names NAME as a whole word; an assertion
  or a capture, which compares the value inside the engine and never sends it,
  when some text of the scenario does. A template anywhere else (a target, an
  address, a prompt text, a key) is passed on literally, as before, and is not
  judged. `qai check` reports an unnamed one (`unnamed-env`), and `qai run`
  refuses it before playing anything. An assertion the scenario no longer
  holds is not judged: replay never reads it. Generation applies the same
  functions (`actionEnvIssues`, `checkEnvIssues`), now to assertions and
  captures too.
- **A web `navigate` to a scheme other than http or https is refused**, at
  generation, at load and in the web driver: `file:` read a local file, and
  during `qai resolve` showed it to the model; `data:` replayed green without
  touching the application. A path relative to the base URL and `about:blank`
  are accepted; an http(s) address on another origin is not judged here. Under
  a base URL that is not http(s), such as a build opened from disk
  (`file:///…/dist/index.html`), the web driver replays only a path that stays
  under the directory of the entry, its sibling pages included: `/etc/passwd`
  or `../..` opened another local file.
- **An environment value a scenario names is masked in the error of a journey
  that could not start, and in the line a command ends on.** What the driver's
  `launch` or a state provider's `prepare` threw was kept as it came: a
  seeding API that answers `login failed for <password>` put the password
  behind `sign in with QAI_PASS` in clear in the text report and the CI log,
  the pull request comment, the JUnit artifact and the JSON report. `qai
  resolve`, which ends on such an error, printed it on stderr. The values a
  journey names were only learned once it was playing, after the launch and
  the state. They are now known from the moment the journey is picked up,
  whether or not it starts: those its steps name on the platform, every
  `{{env.NAME}}` of the resolution on replay, and what the journeys picked up
  before it learned in the same command. The entry of the report holds
  `[secret]`, so every format does, and `qai` masks the message of the
  exception it ends on with what the command learned. A message that is not
  a string, such as the list an error class copies from the body of a
  response, is read as text first, and a value split by a control character
  the markdown report drops is masked as the report shows it. Every error
  message masked this way is redacted whole: as soon as the command knows one
  value, a message longer than 262 144 characters is not shown, whether or not
  it holds that value, and its length is reported in its place. No exit code
  changes but one: a journey that could not start because of an error whose
  `message` was `undefined` (an error class that declares `message` as a
  field, for instance) was counted as passed, and now fails with the text
  `undefined`. An error whose message cannot be read as text at all, which
  used to end `qai run` before any report was written, is now reported as the
  failed journey's error; the exit code stays 1. From code,
  `runSuite` takes an optional `knownSecrets` set, to share what a suite
  learns with the caller that prints its errors; an entry of two characters
  or fewer a caller seeds it with is dropped. If a state provider of yours
  can repeat a credential in its errors and those ran in CI, treat the value
  as exposed and rotate it. What stays out of
  reach is a secret QAI was never told about: a value named only by a journey
  not picked up yet, or only in `given` or `title`, an error the states or
  provider module raises while it loads, a model provider's API key repeated
  in the provider's own error message, a token a state provider reads from
  the environment on its own
  ([model.md](docs/model.md#what-reaches-the-provider-and-what-redaction-misses)).
- **The markdown report no longer lets a value rewrite the pull request
  comment.** A journey id, an intent, a step error, an assertion and its
  reason, a repair note written by a model, a warning, a screenshot name, a
  request method and address, a console message and the error that stopped a
  journey outside a step were written into the comment as they came. A line
  break followed by `## ✅ QAI — all green` added a second headline under the
  real one, `- ✅ **s9**` a step line, `@name` notified someone under the
  account that posts the comment, a link sent the reviewer elsewhere, `<!--`
  or `<details>` hid what followed, a backtick left the code span of an
  assertion or a console message, and a `|` in a journey id added a column to
  the table. The first headline, the exit code and the check stayed right.
  Every such value is now written as code, where Markdown reads nothing (see
  Changed), and `--run-url` is linked only when it is a plain `http(s)`
  address: URL characters only, no space, bracket, parenthesis, double quote
  or backslash, at most 2,048 characters, spaces around it removed. For any
  other value the report carries no link, and `qai run --format markdown` says
  so on stderr without failing.

### Changed

- **`qai run --heal` writes a repair only when the journey ends healed.** A
  journey that fails leaves its resolution file untouched, whatever it
  repaired before failing: a repair made before a later step failed, or a
  repair the step itself then contradicted by failing its own check, was
  written to a versioned file from a red run. The rule is per journey, not
  per command: a command that exits 1 still rewrites the file of each journey
  that ended healed, when another journey failed and under `--strict` (where
  a healed journey exits 1, as before). The repair of a journey that stays
  red is tried again, and paid again, on each run, against `--max-cost` too;
  it is written by the run in which the journey ends healed. A journey that
  cannot end healed in one run does not get there by running again: one that
  needs more than its three repairs stops on `heal budget exhausted (3)` in
  every run, and one that needs more model calls than `--max-cost` allows
  stops on the cap, each time after paying the same first repairs. Regenerate
  it with `qai resolve` or raise the cap; the Node API takes a `healBudget`.
  A file is therefore always written under this engine's observation. The
  text and markdown reports (`formatSuite`, `formatReport`, `formatMarkdown`)
  count apart the repairs written and the repairs `tried in a journey that
  failed: not written`, where they asked for the review of a diff for both.
  Both lines start with `N repair(s)`: a script that reads them should match
  the whole sentence. The JSON and JUnit reports are unchanged and say
  nothing of the file: JSON lists the repairs of a journey in `heals`
  whatever its status (a repair made in a step that then gave up on a later
  gesture is only in `healCount`), and JUnit carries the note of a step that
  passed with a repair, whatever became of the journey. With the Node API,
  `applyHeals` is unchanged and applies whatever it is given: apply it only
  to a report whose `status` is `healed`. The text and markdown formatters
  state the rule of `qai run`, so a harness that writes resolutions itself
  should write only for `healed` reports. See
  [repairing.md](docs/repairing.md#a-repair-is-written-only-when-the-journey-ends-healed).
- **`qai.config.json` is read strictly.** An unknown top-level key is refused,
  with the nearest known key when it is under three edits away, case aside
  (`baseURL` → `baseUrl`, `maxCots` → `maxCost`, `watchdog` → `watchdogs`); a
  character outside printable ASCII in the key is shown as its escape, so a
  look-alike letter or a zero-width space can be told from the key it copies.
  A key written twice in one object is refused at any depth, `watchdogs` and
  `capabilities` included: JSON keeps the last occurrence, so
  `"strict": true` was switched off by a `"strict": false` further down.
  Every value is read by type and refused otherwise: a non-empty string for
  `baseUrl`, `states`, `provider`, `artifacts`, `app`, `device`, `appiumUrl`
  and `platformVersion`; a non-empty string or an array of non-empty strings
  for `scenarios` and `tags`, each `tags` string naming at least one tag
  (items were not looked at: `[42]` ended in a `TypeError` that named neither
  the file nor the key, and `","` filtered nothing); `true` or `false` for
  `strict`; and for the numbers the bounds of their flags, now worded for the
  file — `workers` and `attempts` an integer ≥ 1, `maxCost` a number > 0,
  `assertTimeout` a number of milliseconds ≥ 0 — where a value out of range
  was reported as `--workers requires…`, a flag the command line did not
  hold, and was not looked at when a flag overrode it. `null`, an empty
  string and `1e999` are refused like any other mistyped value. `$schema` is
  accepted as a non-empty string and not read. A value of the wrong type is
  described (`got a string`), never printed; a number out of range is shown
  (`got 0`): a number is not a secret. A file that starts with a byte order mark
  is refused under that name instead of the JSON parser's `Unexpected token`.
  `platform` and `capabilities` were already strict and keep their messages,
  and so was `watchdogs` for its keys and levels; an unknown `watchdogs` key
  now also suggests the nearest one. The keys of `capabilities` stay open,
  minus those QAI sets: they are Appium's. `loadConfig`, exported by the
  package, throws the same errors: an integrator that fed it a file with
  extra keys of its own must move them out. `qai --help` now answers before
  the file is read, as `--version` did. See
  [configuration.md](docs/configuration.md#rules).
- **Scenario files are read by type, as the published schema reads them.**
  The loader refuses every document `schema/scenario.schema.json` refuses for
  a type, an enumeration, a size or a capture name, where it used to leave
  the field out: `title` is a non-empty string; `tags` a list of strings;
  `platforms` a list of `web`, `mobile`, `ios`, `android`, and `only` a
  non-empty one; `given` a map, its `fixtures` a list of strings and its
  `state` a string; `capture` a map of at least one name to a string, each
  name a letter followed by unaccented letters, digits and underscores. `do`,
  `per_platform`, `expect`, `steps` and unknown keys were already read this
  way and keep their messages. A `title`, a scenario `id` or a step `id` of
  the wrong type (`- id: 1`, a number to YAML), which was already refused but
  reported as `missing title`, `missing id` or `step 0 has no id`, is now
  named for what it is. A scalar is shown as JSON writes it, a text cut after
  80 characters and with its invisible and bidirectional characters escaped;
  a list or a map is named, never written out; a number or a boolean found
  where a string is expected comes with the advice to quote it. A map is a
  plain YAML map: a collection written with an explicit tag (`!!omap`,
  `!!set`) is refused wherever a map is expected, and a list or a map that
  contains itself through an alias (`tags: &a [*a]`) is refused like any
  other mistyped value. What the YAML parser refuses (a key written twice in
  one map, a second document after `---`, a tab as indentation, a syntax
  error) was already refused, by the parser's own error and without the name
  of the file: it is now a `ScenarioError` that starts with the file, and
  tests pin that neither of two keys written twice wins. Nothing the schema
  accepts is refused, apart from the three rules the loader already had: two
  steps with the same id, `__proto__` as a step id or an expectation, and a
  key YAML 1.1 reads as a boolean. One difference with the schema is left:
  its patterns for the scenario id and for step ids are not applied yet. The
  agreement is tested from the schema itself: every field of a valid document
  is mutated by walking the schema (another type, a misspelled enumeration
  value, an empty list or map, a list without its brackets, a name the
  pattern refuses, an unknown or a missing key), and each document the schema
  refuses must be refused by the loader, each one it accepts loaded, the
  smallest valid documents included. `parseScenario` and `loadScenario`,
  exported by the package, throw the same `ScenarioError`. Three shapes the
  schema accepts still load and are documented as traps: `platforms: []`
  (the journey is skipped on every platform), a tag holding a comma (no
  `--tags` value names it), and a step whose `only` shares no platform with
  `platforms` (never played). See
  [scenario-format.md](docs/scenario-format.md#a-mistyped-field-is-refused).
- **A `watchdogs.allow` fragment that every entry holds is refused.** A blank
  fragment is in every address and every console message, and a piece of the
  scheme (`/`, `:`, `http`, `https://`…) in every address of a deployment
  served over it: one of them left `"requestFailures": "fail"` in the file
  with a watchdog that, on that deployment, could not fail.
  `qai.config.json` now stops the command naming the item
  (`watchdogs.allow[0] is empty…`), whatever the two levels are, and the
  engine ignores such a fragment in a `watchdogs` object passed in code
  (`runSuite`, `runScenario`) — a blank one for both watchdogs, a piece of the
  scheme for the requests —, so the entries it used to silence are reported
  again: a run that passed with it can now fail under `fail`, and gains
  warnings under `warn`. It is the rule the `allow` of a step's `noFailedRequests` and
  `noConsoleErrors` follows. A fragment that names something still tolerates
  it, however wide (`api`, `.`). See
  [configuration.md](docs/configuration.md#the-watchdogs).
- **`absent` cannot pass silently over an unobserved zone.** The web driver
  reads the light DOM of the page under test only: not what an open or closed
  shadow root holds of its own, not what a visible frame shows, not another
  page, not what a script appends after `<body>`. It now marks those as
  unobserved zones. Another tab or window counts as long as it is open,
  whichever step or gesture opened it (a named window a later step navigates
  again included): QAI never closes tabs, so once a step opens one, every
  later `absent` check warns, or fails under strict mode. A new tab whose
  navigation turned into a download is not a zone. A reason shows an
  address as its origin and path, without the query or the fragment. When an `absent` check sees
  nothing but a zone lies in the scope it searches (inside its `within`
  container, or anywhere when it has no `within` or the container is not
  found), it fails under `--strict` (or `strict` in `qai.config.json`) with
  `cannot prove absence: N unobserved zone(s): …`, and is looked at again
  within the assertion window, so a zone that clears lets it pass. Without
  strict mode it passes, and the step carries the same text as a warning in
  the text, markdown and JUnit reports. Expect strict failures on pages built
  from web components or holding a visible iframe wherever an `absent` check
  searches them; scope such a check with `within`. Hidden, transparent,
  zero-size, collapsed or undisplayed frames, open shadow roots that are empty
  or only slot the host's children, and hosts under `display: none` are not
  zones; a closed shadow root always is, its content cannot be read. Positive checks are unchanged; their failure reason now says when
  the target may be inside a zone.
- **`qai resolve` shows the model the zones** (`[unobserved]` on the anchor,
  and one summary line), and a proposed `absent` with a zone in its scope is
  kept with a warning, so `qai resolve --strict` writes nothing. The summary
  line tells the model to scope an `absent` check away from the zones with
  `within`. On a page without zones, the model receives exactly what it
  received before.
- **The text and markdown reports explain zone warnings apart**: "warning(s)
  from absent checks that could not see everything", never as warnings of a
  watchdog set to `warn`.
- **Popups and new tabs are listened to.** The requests, console errors and
  uncaught errors of a popup or a tab the current step opened (or a named
  window whose navigation started while one of its gestures ran, as a
  `window.open` or a link in a click handler does; not one a form submitted
  into it after the click, nor one navigated once an answer came) count for
  that step, even a window that opened
  and closed within it, for `noFailedRequests`, `noConsoleErrors` and the
  watchdogs; a step without gestures keeps the pages of the step before it.
  A tab an earlier step left open is no longer listened to, nor awaited (it
  stays a zone), even when it reloads or redirects itself outside a gesture
  that can reach it (any gesture but `navigate`, `expectDialog` and
  `scrollTo`), so a third-party page failing on a timer does not fail later
  steps; the next step begins at its first target lookup or gesture, during a
  replay and during `qai resolve`. `settle()` waits for a popup of the
  current step from its navigation request on, and for its document to load,
  but not for a tab whose navigation turned into a download (a popup that
  still shows its document and starts a download stays listened to). A look
  between two gestures of one step (a fallback, a repair, a healer) does not
  end the step. The requests a
  service worker makes are still not counted, and its console messages still
  are, as in 0.6.0. A request the browser cancels outside the page under test (a
  download in a new tab, a popup closing with a request in flight) is not
  counted as failed.
- **A dialog a popup of the step opens consumes the policy `expectDialog` armed**,
  instead of being dismissed. The warning "expected dialog(s) never appeared"
  is now decided once the step's gestures have settled, so a confirmation
  that comes after the click returned (after a server's answer, from a popup)
  is answered as armed instead of dismissed. An `alert` that comes after the
  gestures returned does not consume the policy, so the warning still says
  when the confirmation itself disappeared. `qai resolve` now also calls
  `takePendingDialogs()` once per step, after the settle that follows the
  step's gestures: a policy armed for one step and never consumed no longer
  answers a later step's dialog.
- **The state's `storage` is written only on the application's origins**:
  the base URL's, the one launch landed on (a base URL that redirects, http
  to https or apex to www, but also to a sign-in page on another site), and
  the entry's. The init script ran in every frame and page; a third-party
  frame or a tab on any other origin no longer receives the values.
- **The web driver's `settle()` waits for the requests the page started**,
  then for 150 ms with nothing in flight, started or finished (500 ms after a
  page load, the quiet period of `networkidle`), then, as in 0.6.0, for
  Playwright's `networkidle` within the bound. EventSource streams are never
  awaited as requests, and a request is awaited at most the bound (5 s at
  least) from its own start, so a request a gesture left hanging holds one
  settle, not every later one. `networkidle` returns at once on a page that
  reached it since its document loaded; on a page that never does (a
  long-poll, polling with gaps under 500 ms, a request left hanging since the
  load), every settle costs its bound, as in 0.6.0: that page may be
  delivering a gesture's outcome through a channel the gesture did not open.
  Polling that starts after the page reached network idle (after a login, on
  opening a live view), which 0.6.0 ignored, now costs the bound on every
  settle unless its polls leave 150 ms with nothing in flight. Every settle
  now lasts at least the quiet window, during replay and during `qai resolve`.
  A short-lived positive (a toast) that disappears before the gesture's
  slowest request ends is no longer seen. The `Driver` contract is unchanged.
- **A negative check must hold twice.** In a step with `absent`,
  `noFailedRequests` or `noConsoleErrors`, captures and positive checks are
  judged once, on the first look where everything holds; the negative checks
  must then hold again after 500 ms, a second settle and a second look. The
  second settle gets what is left of 5 s since the step's settle began, or
  half of what is left of the assertion window up to 1 s, whichever is
  longer. Measured on the replay test pages, a passing step with a negative
  check took 0.9 s instead of 0.2 s on a page that reached network idle, and
  6.6–6.8 s instead of 5.1–5.2 s on one that never does, with the default
  `--assert-timeout`: a longer window adds nothing, a shorter one less. A step
  without a negative check closes on its first passing look.
- **A watchdog set to `fail` gets the same second settle on every step**, so
  a failure the gesture caused late is charged to its own step. Measured: about
  0.7–0.8 s more per step on a page that reached network idle, about 1.5 s more on
  one that never does. `warn` and `off` change nothing.
- **A missing or hidden target is looked for again for up to 2 s** (every
  100 ms, after the settle) before the nearest labels are suggested, the
  healer is called or the step fails. Never for an ambiguous target. Only a
  step whose target is missing gets slower. Library users can change the bound
  with `resolveTimeoutMs` in `runScenario`.

- **Invalid resolution files are refused at load**, by `qai run`, `qai check`,
  `loadResolution` and `parseResolution`, with the validators generation
  applies to the model (now in `src/resolution/validate.ts`). The whole file is
  refused, every problem listed with its step and field path, followed by the
  fix (correct the field, or re-run `qai resolve`); `qai check` lists them with
  the other inconsistencies, goes on with the next journey, and exits 1.
  Refused:
  - an unknown gesture kind (`"clik"` was a silent no-op), an unknown check
    kind, an unknown locator key (`{ "rol": "listitem" }` matched every node),
    and any key a gesture, check, capture, target, step or the document does
    not take;
  - a locator with neither a role nor a non-empty name anywhere in its
    `within` chain: `visible {}` matched the root, so it was always true;
  - a check or capture locator that can match the root of the screen: the page
    on the web is an unnamed group and the app on iOS a group named after the
    app, so `visible { "role": "group" }` was true on a page showing only an
    error;
  - a `visible`, `absent` or `countAtLeast` check, or a capture, on unnamed
    groups only (`{ "role": "group", "nth": 1 }` is the first wrapper under
    the page, of an error page as well, and the window on iOS);
  - `countAtLeast` with anything but an integer of at least 1 (`0`, `"0"`,
    `-3`), a `value` on `visible` or `absent`, an `allow` fragment every entry
    holds on `noFailedRequests` or `noConsoleErrors` (blank, or `/`, `http`,
    `https://`… for an address: it tolerated everything), a `urlContains`
    that is blank or only a piece of the scheme (`/`, `:`, `http`,
    `https://`), a blank `textContains`;
  - on the web, a `navigate` whose scheme is not http or https (see Security);
  - `__proto__` as a step id, a capture name or an assertion key: the step
    vanished from every enumeration, `qai check` included. A scenario step id,
    expectation or capture name `__proto__` is refused too;
  - a `within` chain deeper than 32 levels, a non-list `actions`, a field of
    the wrong type.
  `ResolutionError` gains `issues`, the list of problems. Document-level
  messages (`missing steps field`…) keep their text, now followed by the fix.
  The schema states the locator and `countAtLeast` rules too.
- **`IssueKind` widened**: `checkConsistency` can return `unnamed-env`, which
  `formatIssue` formats. Code that switches exhaustively on `IssueKind` must
  handle it.
- **`runScenario` validates the resolution it is given** as the loader does,
  and throws a `ResolutionError` (path `<inline>`, with `issues`) before the
  first gesture on any problem, or on an unnamed `{{env.NAME}}`. A harness that builds a resolution in code gets
  the same refusals as a file.
- **Defense in depth, for a resolution built in code and for what only the
  screen tells.** The web and iOS drivers throw on a gesture kind they do not
  know instead of skipping it or failing with a `TypeError`; the engine's
  `supports()` is an allowlist; an unknown check kind can only fail; an
  unknown locator key, or a locator with neither a role nor a non-empty name,
  raises instead of matching every node; a check or capture that matches the
  root wrapper of the screen (the page's `<body>` group, or the iOS app node)
  raises, named or not, and so does a presence check or a capture on unnamed
  groups under a container that is that wrapper; a page whose body holds only
  text is its own content, so a locator that names it reads it, and an unnamed
  one raises; an `allow` fragment every entry holds tolerates nothing; a blank
  `textContains` or `urlContains` value, once interpolated, fails. Generation
  applies the root net to captures too. A file that reaches these nets loads,
  then its step fails at replay (see the upgrade list above).
- **A driver that fails while a step is played fails that step, and the
  journey keeps its report.** An exception thrown during a target lookup, a
  settle or a look of the assertion window (a browser that crashed, a session
  that ended, a lost connection), or by the engine itself, rejected
  `runScenario`: the suite kept the error alone, without the steps that had
  passed, their warnings or the repairs already made. The step being played
  now fails, with no assertion failure and the error `the step could not be
  completed: <the error's message>`, the steps after it are skipped and none
  of them calls the driver, and the journey ends `failed` with its report.
  The exit code of `qai run` is unchanged: 1, with and without `--strict`.
  What changes:
  - `--json`, and `SuiteEntry` with the Node API: `report` is set where it
    was `null`, and the entry has no `error`; the message is in the failed
    step's `error`. `runScenario` resolves to that report where it rejected
    with the driver's error.
  - `--format junit` lists the journey step by step, with `<failure
    type="assertion">` on the failed step, where it had one test case holding
    `<failure type="error">`. The text and markdown outputs say `FAILED` and
    `failed` and show the step that failed (with any step that was repaired
    or carries a warning), where they said `ERROR` and `execution error`;
    `--json` and `--format junit` carry every step.
  - A repair made in an earlier step of the journey is now reported (`heals`,
    `healNotes`), where 0.6.0 lost it with the report. It is not written: the
    resolution file stays untouched, as in 0.6.0, like the file of any
    journey that ends failed. A repair made in the step that could not be
    completed is dropped with it: it is not in `heals`, and it is counted in
    `healCount` like any repair tried in a journey that failed.
  - The message is redacted with the secrets of the run, put on one line and
    cut to 300 characters, never inside a `[secret]` mask; a message over 256
    KiB is not shown, and one that cannot be read is worded `the driver or
    the engine failed without a readable message`. The fixed wording before
    it is never redacted, so it can be matched. No screenshot is attempted
    for that step. It carries the failed requests and console errors it had
    already read, then those the driver's buffer still holds when they can
    still be read, all redacted, and the warnings of its gestures.
  - A gesture that throws was already the error of its step, in the driver's
    words: it still is, without the prefix. A driver that then also throws
    when its buffer is read no longer rejects the run.

  Unchanged: nothing is retried, and a driver call that never returns is not
  bounded. A resolution `runScenario` refuses before the first step still
  throws, and a `launch()` that fails, or a state that cannot be prepared or
  applied, still leaves the journey with `report: null` and its `error`. A
  `dispose()` that throws still rejects the run of the suite, as in 0.6.0;
  the built-in drivers close a lost browser or session without throwing. See
  [engine.md](docs/engine.md#when-a-step-cannot-be-completed).
- **The markdown report shows every value as code, and is capped.**
  `formatMarkdown` and `--format markdown` give another text for the same
  report; the verdict, the exit code, `COMMENT_MARKER` and the other formats
  do not change. A step line reads `` - ❌ `s8` — `pay with the test card` ``
  where it read `- ❌ **s8** — pay with the test card`; an error, a reason, a
  repair note, a warning are code spans too, and the error that stopped a
  journey before its first step (it could not start) is a fenced
  `text` block that keeps its lines, indented by two spaces. In a code span a
  line break or a tab becomes a space, control characters (C0, C1, DEL,
  bidirectional controls, terminal colour sequences) are removed, and a value
  over 500 characters is cut with `…`; a block is cut at 4,000 characters and
  ends with `… (truncated)`. In both, a run of more than 16 backticks is cut
  to 16 followed by `…`: GitHub reads no code span fenced by more than 80
  backticks and counts the fence of a block up to 255, so a fence that only
  followed the value stopped holding it. A value that is not a string is
  shown as text. A step with no intent that was skipped shows its id alone.
  The body stays under 60,000 UTF-8 bytes, since GitHub refuses a comment
  over 65,536 characters and the action then posted nothing: the headline,
  the count and the closing lines are always kept. The table lists 200
  journeys at most, whatever the size (fewer when very long ids would take
  the room the detail needs); when it cannot list them all, the journeys that
  failed take the rows first, then those that were healed, the rows kept stay
  in the order of the suite, and a last row counts the others with their
  result (`60 more journey(s): 60 passed`). The detail goes first to the steps
  that failed, then to the other steps of the journeys that failed, then to
  the journeys that passed: a section that does not fit whole ends with
  `… 12 step(s) not shown`, a failed journey whose failed step does not fit,
  or a section none of whose steps fits, is left out, and one line counts
  both (`Report truncated: 3 journey section(s) omitted, 1 shortened — see
  the run.`). See [ci.md](docs/ci.md#the-comment).

### Added

- **Unobserved zones in the driver contract**, all optional:
  `ObserveOptions.zones` (the engine asks for zones, only in a step holding an
  `absent` or a `countAtLeast` check and on every look of `qai resolve`),
  `UINode.unobserved` (on
  the anchor, a free-text reason) and `UISnapshot.unobserved` (zones with no
  anchor). A driver that reports nothing behaves as before. See
  `docs/driver.md`, "What the web driver does not observe".
- `RunInput.strict` and `SuiteInput.strict`, for the strict `absent` above.
- `NetworkEntry.page` and `ConsoleEntry.page`: the address of the page an
  entry comes from, when it is not the page under test. A known secret in it
  is masked in the report, as in `url`.
- `ObserveOptions` is exported from the package.

### Fixed

- **False green: `absent` passed over an alert in a shadow root, a frame or a
  new tab** the driver does not read (see Changed): it now warns, or fails
  under `--strict`.
- **False green: a popup's failed requests and console errors were not
  seen** by `noFailedRequests`, `noConsoleErrors` and the watchdogs.
- **False green: a mistyped field of a scenario was dropped, and the journey
  played without it** (see Changed). `only: [wbe]` took the step off every
  platform while `qai check` called the journey consistent; `only: web`
  played a step on platforms it was written off; `given: anonymous-visitor`
  played the journey without its state; `capture: [price]` lost the capture;
  `tags: critical` kept the journey out of every `--tags` selection, and
  `platforms: [wbe]` out of the run. Each of them now stops the load.
- **False red: a confirmation asked by a popup, or once a request the click
  started has answered, was dismissed** although `expectDialog` had armed an
  answer. A confirmation a timer asks later than the quiet window after the
  click, with no request in between, is still dismissed.
- **False green: `absent` passed before the application reacted.** After a
  click that starts a fetch, `settle()` returned at once when the page had
  already been idle since it loaded, so an error rendered by the answer came
  after the assertions: "no error is shown" stayed green on a page that then
  showed one.
- **False green: a request failing after the old settle point escaped
  `noFailedRequests`.** It landed in the next step's observations, or in none.
  The observations are now read after the step's last settle, which waits
  for the requests in flight until at least 5 s after the step's settle
  began, each for at most 5 s from its own start: a request that fails within
  both is charged to the step. One that fails later, or that a timer fires
  after that settle returned, still belongs to the next step.
- **False green: `noFailedRequests` or `noConsoleErrors` in a
  verification-only step read an empty buffer**, the previous step having
  taken its gesture's observations. Such a step now reads everything since
  the last step that acted.
- **False red: an element mounted shortly after the previous gesture** (by a
  timer, at the end of a transition) failed the step or cost a heal call.
- **False green: a burst of requests after a failure pushed it out of the
  observations** before the step read them (the buffer keeps 200 entries per
  kind). Successful responses and console warnings now give way first, so a
  failed request or a console error stays until its step reads it.
- **False green: `countAtLeast` counted elements that show nothing.** Replay
  counted every match of the full tree, so a list left with one item and the
  empty placeholder a failed load leaves behind still satisfied
  `countAtLeast 2`. A match now counts when it shows something: the anchor of
  an unobserved zone, an element that holds one that counts, or a visible
  element that is a control, has a name (a `group` excepted) or has a value.
  A name or a value made only of characters nobody sees (white space,
  zero-width and other format characters, the usual text of a loading
  skeleton row) is none. That is the rule the tree shown to the model is
  pruned by, plus the value and minus those names, so a count `qai resolve`
  accepts stays green at replay on the same screen. For that, a replay step
  holding a count asks the driver for zones, as `qai resolve` does on every
  look: a list of shadow-DOM components or of frames is counted by the
  anchors its target matches, by both commands, whatever else the step checks.
  A component whose open shadow root holds nothing of its own (it has rendered
  nothing yet, or only slots its children) is no anchor: it counts by its
  name or by what it holds, so one left as a placeholder, which 0.6.0
  counted, is left out like any empty element.
  The failure says how many matches were left out: `expected at least 2,
  observed 1; 1 more match but show nothing (no name, no value, no named
  content, or hidden; a group counts only by its content)`. `qai resolve`
  judges counts the same way: a count that only skeleton rows reach is
  refused; with a third-party driver whose tree keeps empty elements, a count
  only they reach is refused, and a count no longer passes for "already true
  before the gesture" by a placeholder. A count none of whose matches shows
  something (a list still made of skeleton rows, with the built-in web driver
  too) is refused as "matched nothing on this screen", with the number of
  matches left out, and cannot support a `contradicted` declaration. Still
  counted: a placeholder that carries a name or a value (a labelled loader, a
  dash, a progress bar at 0), an element positioned off the page, and the
  anchor of an empty zone. These and the other limits (a bare text of more
  than 120 characters, an image, an icon or a medium with no name, a shadow
  host with no box of its own) are in
  [engine.md](docs/engine.md#what-a-count-counts).
- **`settle(0)` on the web driver no longer waits forever** on a page that
  never reaches network idle: 0 was passed to Playwright, which reads it as
  "no limit". A bound that is not a number now counts as 0, and an
  `assertTimeoutMs` that is not a number as no window, as in 0.6.0.

- **The rule "the intent names the variable" matched substrings**:
  "QAI_API_KEY" in an intent allowed `{{env.API_KEY}}`. It matches whole
  words.
- **Generation accepted an empty locator** (`{}`, `{ "nth": 0 }`), which
  matched the whole screen, a check on the root of the screen, and a presence
  check on a layout wrapper. All are refused, and the refusal steers the model
  to the element that shows what the step states, by its role and its visible
  name.
- **A scenario step whose id `Object.prototype` holds** (`constructor`,
  `toString`) crashed `qai check` when its resolution was missing, and a
  capture with such a name read a function before it was captured. Records are
  read by own property only.
- **`qai resolve` fitted an expectation to the screen.** A check false on the
  resulting screen went back to the model with the observed value, and the
  revision to that value was accepted with no warning: "at least two items",
  generated on a page showing one, was written as `countAtLeast 1`, green on
  the broken page. Such an expectation now ends **contradicted**: declared by
  the model, through a new `contradicted` field of the phase B response format,
  or detected when, within a step, a refused number check is revised onto or
  past a number the screen showed, a number the expectation states (in digits,
  or as a capture it names) is replaced by a number it does not state, a count
  of 2 or more that found nothing is lowered, or a refused number gives way to
  a check without a number that no longer writes the refused number (or a
  stated one the screen showed). A count written as a single-number text
  (`textEquals "2"`) is judged like a number when the expectation states it,
  and a stated number written among words (`textEquals "Cart 1"`) is judged
  against a revision to an unstated number. Texts are not judged: a text fit
  is a known limit, guarded by the prompt only. The step's intent is not read,
  and number words are not parsed. The step fails at once with
  `expectation contradicted by the screen: expected …, observed …`, nothing is
  written for the journey, with or without `--strict`, and the command exits 1.
  A declaration stands only on evidence: the last check refused for that
  expectation, read again on the screen, still false there, with its target
  found and, for `numberEquals`, a number read. A declaration with an empty
  value, with no refused check before it, or after a check that matched
  nothing (a search not submitted, a wrong locator) is refused and costs a
  turn; one whose refused check holds again is sent back. A refused check that
  shows nothing of its target is reported as "matched nothing on this screen",
  not "false on this screen", and its retry points to the step's gestures or
  the check's target rather than to `contradicted`.
  `GenerateStepReport` gains `contradicted`. The resolution format is
  unchanged, and so are the phase A response format and the system prompt. See
  [resolving.md](docs/resolving.md#when-the-screen-contradicts-an-expectation).
- **Any expectation could be written as `noFailedRequests` or
  `noConsoleErrors`**, checks that hold on a screen that merely looks wrong.
  One is now accepted silently only for an expectation that speaks of
  requests, the network, errors, the console or failures (a short English and
  French word list, with an error shown on screen, "no error message is
  displayed", counted as the screen); otherwise it is accepted with a warning,
  so `--strict` writes nothing.
- **`qai run --heal` rewrote a resolution file from another journey's
  resolution** when two journeys carried the same scenario id in two
  directories: the second one's file was rewritten from the first one's
  resolution (its steps and checks, its record date and app version and,
  unless the second journey ended healed, its observation), with its own
  repairs applied when the step ids matched. Each repair is now written from
  the resolution of the journey it repaired. Should the report entry of a
  healed journey not line up with its journey, nothing is written for it, the
  path is reported, and the command exits 1. No verdict changes. A file
  already rewritten this way is not restored, and `qai check` does not flag it
  when both journeys share step ids and expectation wording: it then replays
  on the other journey's checks. The files to look at belong to the journeys
  listed after the first one of a shared id, with a `healedAt` that is not
  null: regenerate them with `qai resolve`, or restore them from version
  control.
- **A healer or a model provider failing during a repair erased the
  journey's report.** Under `qai run --heal`, an error thrown during a repair
  (an outage, a timeout, the spend cap reached) rejected the whole journey,
  as did, with the Node API, a `Healer` of your own that throws: the suite
  kept the error alone, without the steps that had passed, their warnings or
  the repairs already made. The step that needed the repair now fails with
  `could not repair: <the error's message>`, the following steps are
  skipped, and the journey keeps its report. On a target its technical fallback still reaches, where the repair
  is opportunistic, the step fails too, before its gesture, with `"<target>"
  is only reached through its technical fallback — could not repair: …`: the
  journey ended red there in 0.6.0, and still does. A healer that answered
  and found nothing leaves the same warning as before, as do a run without
  `--heal` and a spent repair budget. Exit codes of `qai run` are unchanged
  in every case, with and without `--strict`, and a failed model call is not
  tried again. What changes:
  - `runScenario` no longer rejects when the healer or its provider fails
    during a repair, and `SuiteEntry.report` is no longer `null` with the
    error in `SuiteEntry.error`: the error is in the failed step, as text.
    `ModelHealer.heal` called directly still rejects when its provider fails.
  - `--format junit` lists the journey step by step, with `<failure
    type="assertion">` on the failed step, where it had one test case holding
    `<failure type="error">`. The text and markdown outputs say `FAILED` and
    `failed` where they said `ERROR` and `execution error`.
  - A repair made in an earlier step of the same journey is reported, where
    0.6.0 lost it with the report. It is not written: the resolution file
    stays untouched, as in 0.6.0, like the file of any journey that ends
    failed (see Changed). A repair made earlier in the step that fails is
    dropped with that step, as for any step that gives up on a gesture after
    a repair of its own.
  - The error's message is redacted with the secrets of the run, put on one
    line and cut to 300 characters, never inside a `[secret]` mask. A message
    longer than 256 KiB is not shown: the reason gives its length. An error
    whose message is empty is reported by its name, its `code` and the first
    message among the errors it holds or in its cause: `AggregateError
    (ECONNREFUSED): connect ECONNREFUSED ::1:8080` for a connection Node was
    refused on both addresses of a host.
  - A `Healer` of your own that resolves to something that is not a result
    (nothing, a `healed` that is neither `true` nor `false`, `healed: true`
    without a `target` object and a `note` string, `healed: false` without a
    `reason` string) is taken as a healer that failed: the step fails, in
    both contexts. 0.6.0 read any truthy `healed` as a repair, and on a
    target its fallback still reaches it let a result without one pass with
    the warning. `ModelHealer` never returns such a result.

  See [repairing.md](docs/repairing.md#when-the-healer-or-its-provider-fails).

## [0.6.0] - 2026-12-22

Some replay verdicts differ from 0.5.0: visibility is judged on what the user
sees (see Changed). Resolutions written by 0.5.x replay as they are.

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

### Changed

- **Visibility corrects the size of a box where it is safe.** A box of zero
  size used to make its element invisible, and the tree shown to the model
  drops an invisible node with its whole subtree. Content inside a
  `display:contents` wrapper, or inside a container holding only floats, was
  therefore never shown to the model although the user sees it; a button that is
  itself `display:contents` was refused at replay as "not visible". Such a
  wrapper is now visible when its content is, and so is a `visibility:hidden`
  element whose descendant sets `visibility:visible` again — only where every
  element from the root down to that content is plain (an allowlist: no
  positioning out of the flow, no transform, filter, containment, mask, mask
  border or SVG, outside the top layer), only through content that certainly
  paints (a background color under the whole box, a border with no image,
  text, or a descendant that paints in turn; an image, a background image or a
  form control counts only by its own background color or border, since it may
  paint nothing), that no `overflow` box clips away and that lies after the
  page origin, never through content under an ancestor of computed `opacity` 0
  in Chromium's flat tree, at rest in the viewport or not, nor through text
  whose color is transparent. An
  element whose own `opacity` is 0 stays hidden whatever text it holds.
  Elsewhere the element keeps 0.5.0's verdict. `resolve` shows the target of
  an action through `display:contents` only, as Playwright acts on it: a link
  holding only floats is visible in the tree but stays `not-visible` there, as
  in 0.5.0, rather than a click that waits 30 seconds. See
  [what `visible` means](docs/driver.md#what-visible-means).
- **A resolution records the observation it was written under**, in a new
  `observation` field (5 for this release). The format stays v4: nothing stored
  changes meaning, and 0.5.x, which ignores the field, still reads every file.
  `qai check` and `qai run` warn about a file written by 0.5.x or earlier, or
  observed under an older version; they read a file observed by a newer QAI,
  and report it. The example resolutions carry the field; their versions do not
  change. A heal records observation 5 only when every step then replays green;
  otherwise the file keeps the observation it had, and the warning with it. The
  schema shipped with 0.5.x does not allow the new key: validate resolution
  files with the schema of the newest QAI on the team.
- `OBSERVATION_VERSION` (now 5) numbers the `observation` field. Compare it
  with the newly exported `observedUnder(resolution)` (`observation`, else
  `version`), not with `version`: a file written today has `version: 2`.
  `FORMAT_FLOOR` is exported too.
- `serializeResolution` and `saveResolution` keep 0.5.0's signature exactly,
  one each, with the same `length`: passed as a callback, replaced by a value
  of their own type (a test double, `JSON.stringify`) or curried by arity,
  they behave as in 0.5.0. They record the current observation.
- On iOS, a zero-frame element holding a descendant XCUITest reports on screen
  is rendered, as on the web. Under such an element, a descendant XCUITest
  reports off screen although a part of its frame of non-zero area lies inside
  what all its non-empty ancestors show is read as clipped, unless a non-empty
  element XCUITest reports on screen lies in between. A row an inner list
  scrolled out, text a text view scrolled, an element missing a frame attribute
  and everything below it, a descendant below a zero-frame element inside a
  clipped one and outside what its non-empty ancestors show, and a source
  without the `visible` attribute keep 0.5.0's verdict. The source
  does not say whether a view clips, so this is the only evidence; it is not
  yet validated on a device.
- A refusal caused by the full tree alone gets one fixed message, which quotes
  nothing from that tree: replay would read another element, so name it by a
  stable part of its name or within a named container rather than with `nth`.
- With the built-in drivers, "already true before the gesture" also counts a
  check true on the full tree, and the self-comparison warning is computed on
  both trees.
- The built-in drivers are read once per look, the pruned tree being derived
  from the full one. With them, a verification-only step no longer reads the
  screen before it.

### Fixed

- **A `visible` check on collapsed content no longer passes.** Inside a
  collapsed accordion (`height:0; overflow:hidden`), under `opacity:0`, under
  `content-visibility:hidden` or inside a closed `<details>`, the children kept
  their own box and read as visible: `visible` was green and `absent` red
  although nothing was on screen. Such an ancestor now hides its descendants,
  which leave the tree, and `resolve` answers `not-visible` on them, except
  under a transparent ancestor: Playwright hovers the target of an action
  before acting, and a script may lift that opacity then (row actions revealed
  by a class or a `data-hovered` attribute set on `mouseenter` or
  `pointerenter`, as AG Grid, React Aria and Headless UI do, or by an inline
  opacity), so `resolve` keeps 0.5.0's verdict there, and a button in a
  transparent toast at rest is clicked as in 0.5.0. Each rule has its own
  condition. A clipping box hides only through a plain path: an `absolute`,
  `fixed` or `sticky` element under it, anything under a transformed,
  filtered, contained, masked, SVG, `content-visibility:auto` or top-layer
  element between them, a clipping box that is itself transformed or
  contained, a `fieldset`, which paints its legend outside its clipping, and a
  box while it or its parent animates (a delayed entrance by `max-height` or
  a grid track), keep 0.5.0's verdict. `opacity:0` hides through anything but
  the top layer (a modal, a popover, a fullscreen element, or one of them
  during its exit transition, `overlay: auto`) and what is displayed as a
  ruby annotation (`display: ruby-text`, an `rt` by default), which Chromium
  paints under an inline transparent ancestor, nor into SVG content, which
  keeps 0.5.0's verdict, and only from an element at
  rest in the viewport: its whole box inside, and inside what its
  ancestors' `overflow` boxes show, its top in the upper three quarters
  unless `fixed`, no animation or transition of its own under way, and no
  style rule under `:hover`, `:focus`, `:focus-within`, `:focus-visible` or
  `:active` that sets its `opacity`, an animation or a custom property. The descendants of any other
  transparent element keep 0.5.0's verdict, since a scroll, a delay an
  animation or a transition exposes, or a gesture may still reveal them: a
  section revealed on scroll (AOS, Framer
  Motion `whileInView`, `animation-timeline: view()`), below the fold,
  scrolled past, beside the viewport, too tall for it, just entering it or
  outside what an inner scroll container shows, an item a staggered entrance
  has not reached, and a layer revealed on hover or focus (a quick view over a
  product card, a CSS-only menu, the actions of a table row), which Playwright
  hovers before clicking. So do those of a transparent root or `body`,
  whatever its geometry: a page waiting to show itself (an A/B-testing
  prehiding or anti-flicker snippet such as `body { opacity: 0 !important }`
  or `.async-hide` on the root, a page fade-in), which a script lifts, at
  times seconds after the network is idle. So do those of every transparent
  element of a page with a style sheet it cannot read (from another origin without CORS, a font
  service's included, or an `@import` still loading), a gesture rule nested in
  another rule or in `@scope`, or a gesture in a `:not()` list or behind an
  `:is()` or a `:where()` in one, and those of one in a shadow root or in
  slotted content. Known limits: a reveal still to come under an element
  already at rest there (a trigger past three quarters of the viewport, a
  stagger driven by script frame by frame, a reveal a script plays on hover or
  focus, such as a `mouseenter` handler, a reveal a timer plays, a class or an
  inline opacity set by script after a delay) reads as hidden until it comes
  (`absent` passes, `visible` waits), and
  the model is not shown what such a script reveals, though `resolve` still
  finds it; a clipping box whose entrance animates another ancestor than its
  parent reads as clipping until it opens. Skipped content is what Chromium's
  `checkVisibility()` reports, through anything. No rule crosses a shadow root,
  slotted content included, except `checkVisibility()`: an open root, a closed
  root, and the user-agent roots of `details`, `select`, `optgroup`, `option`,
  `marquee`, `object` and `embed`, whose parts a style sheet can move or hide.
  The page cannot see a closed root: whenever a verdict differs from 0.5.0's,
  the web driver asks Chromium for the list over the DevTools protocol. Without
  it (another browser, or a page deeper than about 150 levels through shadow
  roots and iframes, which Chromium fails to list), every element that can
  carry a shadow root counts as a host, and nearly everything keeps 0.5.0's
  verdict.
- The content of a closed `<details>` was shown to the model as visible.
- **With the built-in drivers, captures and assertions are verified on the tree
  replay reads, too.** They were judged on the pruned tree the model is shown
  only, so a target with no name, unique while resolving, was ambiguous on replay
  next to an unnamed icon: green, then red, on identical data. A capture must now
  find the same element on both trees. An assertion must hold on both and read
  the same elements: the first match for `textEquals`, `numberEquals` and
  `stateIs`, every element read otherwise; `absent` and `countAtLeast` only have
  to hold. Nothing the pruned tree alone refused is accepted, and this check
  does not change the tree sent to the model. Third-party drivers are resolved
  as in 0.5.0.

Every web verdict is checked on Chromium against what it paints: each finding
of the three review rounds of this change and of every review of its prudent
form, the measurement bench's traps, and a page of exotic CSS
(positioning, transforms, SVG, top layer, `content-visibility:auto`, shadow
DOM, iframes) in `fixtures/visibility/`. A verdict is either 0.5.0's or the
painted truth, never one that is both new and wrong; where a rule's path is not
plain, it is 0.5.0's.

The visibility change was compared with 0.5.0's on every screen the example
scenarios observe — the three shop scenarios against the healthy demo and each
of its four regressions, the library scenario — and on the driver test page:
76 screens, each read as a full and a pruned tree, 36 distinct trees. It was
compared on the six iOS sources in each mode too. Every tree, full and pruned, is identical to 0.5.0's: these pages use none
of the affected layouts, so no replay verdict changes. The new tests of each
changed case fail on 0.5.0's observation.

Cost, measured on Chromium against 0.5.0 on pages of 9,000 to 10,000 elements
(median of 15 interleaved reads, full and pruned tree alike). The collector
alone, in the page: +16 to +20 % on a page of cards, on one made of components
with open shadow roots and slots, and when half of the cards sit under
`opacity:0`; about +65 % when half of the cards sit in collapsed boxes, since
every element under a clipping box is checked against the allowlist; about
+70 % when every card sits in a `display:contents` wrapper, since each wrapper
looks for a descendant that paints. When a verdict differs from 0.5.0's, the
driver also asks Chromium for the closed shadow roots, a walk of the whole DOM
paid on each such look (80 to 150 ms on these pages), and marks each closed
host once per document. A whole `observe()`, where sending the tree dominates
(0.4 to 0.6 s with 0.5.0): +2 to +3 % on the cards and the components, +32 %
with the `display:contents` wrappers, +25 to +28 % on 1,000 cards beside one
such wrapper, whether none, 100 or all of them sit in closed shadow roots,
+23 to +28 % when half of the cards sit under `opacity:0`, mostly below the
fold (only content at rest in the viewport is hidden, so the tree sent barely
shrinks, and the list is asked for on each look), and 12 to 15 % less where
half of the cards sit in collapsed boxes, since the tree sent is smaller. When
a transparent element with element children is at rest in the viewport, every
rule of the page's style sheets is read once per look for gesture rules: about
10 ms per 5,000 rules in the collector, 10 to 15 ms in a whole `observe()`; a
transparent element with no element child (the hidden input of a styled
checkbox) never triggers it. On ordinary pages of 400
to 1,700 elements with one `display:contents` wrapper, the list alone makes
each `observe()` 10 to 50 ms slower, a third to a half more than with 0.5.0: it
is asked for again on every such look, even when the page has not changed.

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

[0.6.0]: https://github.com/gseyra1/QAI/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/gseyra1/QAI/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/gseyra1/QAI/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/gseyra1/QAI/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/gseyra1/QAI/compare/v0.3.0...v0.4.0
[0.3.1]: https://github.com/gseyra1/QAI/compare/d9b5430...43ceebe
[0.3.0]: https://github.com/gseyra1/QAI/tree/v0.3.0
