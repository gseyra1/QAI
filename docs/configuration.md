# The configuration file

`qai.config.json`, found by walking **upward** from the current directory —
like the rest of the Node toolchain, because a team runs its tests from
anywhere in the repo.

```json
{
  "scenarios": ["qa/"],
  "tags": [],
  "baseUrl": "http://localhost:3000",
  "states": "./qa/states.mts",
  "provider": "./qa/provider.mts",
  "workers": 4,
  "maxCost": 2,
  "attempts": 5,
  "assertTimeout": 5000,
  "artifacts": ".qai/artifacts",
  "strict": false,
  "watchdogs": { "consoleErrors": "off", "requestFailures": "off", "allow": [] }
}
```

For iOS (experimental, see [docs/driver.md](driver.md#ios-driver--experimental)):

```json
{
  "platform": "ios",
  "app": "com.example.app",
  "device": "iPhone 16",
  "appiumUrl": "http://127.0.0.1:4723",
  "platformVersion": "18.2",
  "capabilities": { "appium:noReset": true, "appium:newCommandTimeout": 300 }
}
```

`platform` is `web` (default) or `ios` — `--platform`. `app` is a bundle id or
a `.app`/`.ipa` path, resolved relative to the file — `--app`, the iOS
counterpart of `baseUrl`. `device` is a UDID or a device name — `--device`.
`appiumUrl` is the Appium server — `--appium-url`. `platformVersion` is the iOS
version to run on (`appium:platformVersion`) — `--platform-version`.
`capabilities` adds Appium session capabilities QAI cannot guess: WebDriverAgent
signing on a real device (`appium:xcodeOrgId`, `appium:xcodeSigningId`),
`appium:noReset`, `appium:newCommandTimeout`. `--capabilities '<json>'` is
merged over it, key by key, the flag winning. **Keys QAI sets itself are
refused**, with or without the `appium:` prefix and inside `appium:options`:
`platformName`, `automationName`, `app`, `bundleId`, `udid`, `deviceName`,
`platformVersion` — the error names the flag to use instead. A precedence rule
would let a capability contradict `--app` with nobody knowing which won. The
iOS flags are refused on the web. **An unknown `platform`
stops the command**: falling back to the web would replay the web suite while
you believe you are testing the app.

On iOS, `workers` is always 1 (one device, one journey), and `watchdogs` must
be `off`: the iOS driver does not observe network or console activity, so an
active watchdog would pass without having looked — the run is refused.

Then, from any directory:

```bash
qai run
```

**Command-line options always override the file** — override `--base-url` per
environment without duplicating the configuration.

## Selecting by tag

`tags` — or `--tags critical-path,billing` — keeps only the journeys carrying
**at least one** of the requested tags. It is a union, not an intersection: the
useful reading is "the blocking set plus billing".

```bash
qai run --tags critical-path       # on a pull request
qai run                            # the whole suite, at night
```

The filter applies to `check` and `resolve` too, so that the consistency check
and the generation bear on exactly the same set as the replay.

**A filter that keeps nothing fails the command.** Exiting 0 would mean a
misspelled tag turns a CI job green without having run anything.

## The watchdogs

`watchdogs` reports what no assertion declares but nobody really accepts: a
failed request, a console error. Three levels per watchdog — `off`, `warn`,
`fail` — and an `allow` list of tolerated fragments.

The default is `off` everywhere, and the climb happens in two steps:

```json
"watchdogs": { "requestFailures": "warn" }   ... then "fail"
```

Setting them straight to `fail` would break whole suites on the day of the
upgrade, on pre-existing errors — and the team would learn to switch them off,
which costs more than never having set them.

**`fail` makes every step slower.** A watchdog at `fail` is a negative check on
every step, verification-only steps included: each one gets the
[confirming settle](engine.md#negative-checks-must-hold-twice), so that what a
gesture caused late is charged to its own step. Measured on the replay test
pages: 0.7–0.8 s more per step on a page that reached network idle, about
1.5 s more on a page that never does. `warn` costs nothing.

**`allow` is shared by both watchdogs.** A fragment is looked for in the URL
for `requestFailures` and in the text for `consoleErrors`, so one list covers
both — and a fragment written for one will silence the other too if it occurs
there. That is intended, since the same noisy third party usually produces both
kinds of noise, but it is worth knowing before widening the list.

**A fragment every entry holds stops the command.** An empty or blank
fragment is in every address and every message, and a piece of the scheme
(`/`, `:`, `http`, `https://`…) is in every address of a deployment served
over it: with one of them in `allow`, the file still reads
`"requestFailures": "fail"` and, on that deployment, the watchdog can no
longer fail. The message names the item:

```text
qai.config.json: watchdogs.allow[0] is empty: every request and every message contains it, the watchdogs would pass on anything — remove it
qai.config.json: watchdogs.allow[1] holds "http://", a piece of the scheme every http(s) address carries: requestFailures would pass on anything — name the path or the host it tolerates
```

A piece of the scheme is refused whatever the two levels are: the list is
shared, and a level is raised later without the list being read again. This is
the rule the `allow` of a step's own `noFailedRequests` follows. It catches
what tolerates everything by construction, not a fragment that is merely too
wide (`.`, `api`): what a fragment silences remains yours to read.

**An unknown level stops the command.** Ignoring it fell back to `off`, so a
typo on `fail` disarmed the very watchdog you meant to arm, and the suite went
green without anyone asking. Same treatment as an unreadable numeric setting.

Behaviour in detail in [docs/engine.md](engine.md).

## Rules

**Paths resolve relative to the file**, not the current directory. Otherwise,
running QAI from a subfolder would silently break the resolution of `states`
and `provider`.

**`states` and `provider` are loaded as ESM**: name them `.mts` or `.mjs`, or
set `"type": "module"` in their `package.json`. A `.ts`/`.mts` module needs
Node ≥ 22.18. A module that fails to load as ESM stops the command with this
hint.

**The file is read strictly.** An unknown key, a key written twice, a value of
the wrong type or a number out of range stops the command — `run`, `check` and
`resolve` alike — before a scenario is loaded. The message names the file, the
key and, for a typo, the key that was probably meant (under three edits away,
case aside):

```text
qa/qai.config.json: unknown key "stict" — did you mean "strict"? (allowed: $schema, scenarios, tags, …)
qa/qai.config.json: maxCost must be a number > 0, got a string
qa/qai.config.json: workers must be an integer ≥ 1, got 0
qa/qai.config.json: key "strict" is written twice: JSON keeps the last one without a word — keep one
```

Read in silence, as it was up to 0.6.0, `"stict": true` left strict mode off
and `"maxCost": "0.50"` left the run without its spend cap, in a file everyone
had reviewed. A setting that is written in the file QAI reads is a setting
that is on, or the command does not start. The message says what a value of
the wrong type is (`got a string`), never what it holds: it may be a secret
written under the wrong key. A number out of range is shown (`got 0`): a
number is not a secret.
A file that is not JSON at all is reported in the words of the JSON parser,
which quote a few characters around the fault.

**A key is written once.** JSON keeps the last occurrence and says nothing:
`"strict": true` on line 3 was switched off by `"strict": false` on line 8,
which is what two branches that each add the key on different lines merge
into, without a conflict. A key repeated in one object is refused at any
depth, `watchdogs` and `capabilities` included; the same key in two different
objects is not a repetition.

**A character that cannot be seen is shown.** A key holding anything outside
printable ASCII (a Cyrillic `і`, a zero-width space pasted from a chat) is
printed with its escape — `unknown key "str\u0456ct" — did you mean
"strict"?` — and a file that starts with a byte order mark is refused under
that name: save it as UTF-8 without BOM.

| Key | Value |
| --- | --- |
| `scenarios` | a non-empty string, or an array of non-empty strings (the array may be empty) |
| `tags` | the same, each string naming at least one tag (`"smoke"`, `"smoke,billing"`; `","` names none) |
| `baseUrl`, `states`, `provider`, `artifacts`, `app`, `device`, `appiumUrl`, `platformVersion` | a non-empty string |
| `workers`, `attempts` | an integer ≥ 1 |
| `maxCost` | a number > 0 |
| `assertTimeout` | a number of milliseconds ≥ 0 |
| `strict` | `true` or `false` |
| `platform` | `"web"` or `"ios"` |
| `watchdogs` | an object holding `consoleErrors`, `requestFailures` (`"off"`, `"warn"` or `"fail"`) and `allow` (an array of strings, none blank and none a piece of `http://` or `https://`, see [The watchdogs](#the-watchdogs)); any other key is refused |
| `capabilities` | an object of Appium capabilities: the vocabulary is Appium's, so its keys are not checked, except those QAI sets itself |
| `$schema` | a non-empty string, for the editor; QAI does not read it |

The numbers have the bounds of their flags: a value means the same thing in
the file and on the command line. `null` is not "unset": remove the key.

**A key belongs to a version.** A key added by a later QAI is refused by an
earlier one that reads strictly, and was ignored without a word by 0.6.0 and
before: pin the version the file is written for, in `package.json` or in the
action's ref.

**A file that exists but is invalid fails the command.** Ignoring it would run
the suite with settings nobody chose. That holds for a file found by walking
upward as for one named by `--config`, and for broken JSON as for one key.
Only `--version`, `--help` and `install-browser` answer without reading it.

**From code, `loadConfig` reads the same way.** An integrator calling
`loadConfig()` from `tilmiqai` gets the same refusals, as an `Error` whose
message starts with the path of the file.

## Adding a key

For contributors. A configuration key is three things, added in the same
change or not at all:

1. its name in `CONFIG_KEYS`, and its type in `QaiConfig` (`src/config.ts`);
2. a typed reader in `parse()` that throws naming the file and the key —
   never a value kept "if it has the right type";
3. its row in the table above, and its line in the example at the top of this
   page.

The tests of `src/config.test.ts` hold the three together: the examples of
this page are loaded from this file, every key they show must be read, every
allowed key must be shown and must have its row in the table, and
`CONFIG_KEYS` must be the keys of `QaiConfig`.
