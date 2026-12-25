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

**The file is read strictly.** An unknown key, a value of the wrong type or a
number out of range stops the command — `run`, `check` and `resolve` alike —
before a scenario is loaded. The message names the file, the key and, for a
typo, the key that was probably meant:

```text
qa/qai.config.json: unknown key "stict" — did you mean "strict"? (allowed: $schema, scenarios, tags, …)
qa/qai.config.json: maxCost must be a number > 0, got a string
qa/qai.config.json: workers must be an integer ≥ 1, got 0
```

Read in silence, as it was up to 0.6.0, `"stict": true` left strict mode off
and `"maxCost": "0.50"` left the run without its spend cap, in a file everyone
had reviewed. A setting that is written is a setting that is on, or the
command does not start. The message says what a mistyped value is, never what
it holds: it may be a secret written under the wrong key.

| Key | Value |
| --- | --- |
| `scenarios`, `tags` | a non-empty string, or an array of non-empty strings (the array may be empty) |
| `baseUrl`, `states`, `provider`, `artifacts`, `app`, `device`, `appiumUrl`, `platformVersion` | a non-empty string |
| `workers`, `attempts` | an integer ≥ 1 |
| `maxCost` | a number > 0 |
| `assertTimeout` | a number of milliseconds ≥ 0 |
| `strict` | `true` or `false` |
| `platform` | `"web"` or `"ios"` |
| `watchdogs` | an object holding `consoleErrors`, `requestFailures` (`"off"`, `"warn"` or `"fail"`) and `allow` (an array of strings); any other key is refused |
| `capabilities` | an object of Appium capabilities: the vocabulary is Appium's, so its keys are not checked, except those QAI sets itself |
| `$schema` | a string, for the editor; QAI does not read it |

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
allowed key must be shown, and `CONFIG_KEYS` must be the keys of `QaiConfig`.
