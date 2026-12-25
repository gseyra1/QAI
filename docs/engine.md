# The replay engine

The engine takes a scenario, its resolution, and a driver, and produces a report.
It knows nothing about the platform — the driver does.

## Tier 1 must cost zero

In the nominal case, the engine only executes what the resolution already
contains. No model call, no inference, no natural-language interpretation — the
intent text is used only in the report. This keeps a run's cost negligible and
self-serve pricing viable.

## One intent, several gestures

A step resolves to a **list** of actions, not one: "fill in the shipping
address" or "log in" map to several primitive gestures. Assertions and captures
are evaluated after the step's last gesture, and **re-evaluated while false**
within a bounded window (`--assert-timeout`, 5 s default).

A verification-only step (no intent) has an empty list: no gesture, then the
same settle, assertion window and captures.

After the last gesture the engine calls the driver's `settle()`: on the web,
until the requests the page started have finished, it stayed quiet for a
moment, and the browser's network idle was awaited within the bound, as in
0.6.0 ([driver.md](driver.md#what-settletimeoutms-must-guarantee)). Only then
is the screen observed, so no first look comes earlier than 0.6.0's after the
same gesture.

The window relaxes nothing: the assertion is never rewritten or widened — it is
given time to become true. It exists because a quiet network does not mean
rendering is done: a 3D scene, an entry animation, or a lazily loaded module
lands later. Without it, such applications could not assert any screen.

### Negative checks must hold twice

`absent`, `noFailedRequests` and `noConsoleErrors` are true on a screen where
the application has not reacted yet: "no error is shown" holds just as well
before the error arrives. So a step with one of them does not close on its
first passing observation.

On the first look where every check holds, the captures are read and the
positive checks are judged, once: a short-lived confirmation ("Saved",
"Copied") that is still shown then is captured. One shown for less time than
the slowest request the same gesture started (a toast during a slow refetch)
can be gone by that first look, which follows the settle; 0.6.0, on a page
already idle, looked before that request ended and saw it. Assert the lasting
outcome instead. Then the engine waits 500 ms,
settles again, observes again, and closes only if the **negative** checks
still hold. If one fails there, the step goes back to re-evaluating the
negative checks like any false assertion, and the next passing observation is
confirmed in turn; that failure is the one reported.

The confirming settle gets what is left of 5 s since the step's settle began
(0.6.0's settle bound), or half of what is left of the `assertTimeout` window
up to 1 s, whichever is longer. It waits for what the page started like any
settle, and returns once the page is quiet: the bound is a limit, not a wait.
The window does not bound it: with no window left, the second look still
happens, without the 500 ms. On a page that never reaches network idle (a
long-poll, polling with gaps under 500 ms, a request left hanging), that settle
runs to its bound, and the half of the window it leaves is there to
re-evaluate a negative check that fails on the second look. Measured on the
replay test pages, a passing step with a negative check took 0.9 s instead of
0.2 s on a page that reached network idle, and 6.6–6.8 s instead of
5.1–5.2 s on one that never does, with the default window: a longer window
adds nothing, a shorter one less.

A [suite watchdog](#two-levels-both-optional) set to `fail` counts as a negative check on every
step: it gets the same confirming settle, so a failure the gesture caused late
is charged to its own step.

Positive checks (`visible`, `textEquals`, a URL…) cannot pass on a screen the
gesture did not change unless they were already true before it, which
resolving questions ([resolving.md](resolving.md)) — and may keep as a
deliberate invariant ("stays on the login page"). Replay does not know which
checks those are, and judges them as positives. A step without a negative check
closes on its first passing observation: it pays the settle and nothing more.

A failed request or console error never goes away within a step, so a step
whose observation check or `fail` watchdog already caught one ends without the
500 ms.

### What QAI does not observe

A driver may not read everything on the screen. The web driver reads the
light DOM of the page under test, not the content of shadow roots, frames or
other pages (see [the driver contract](driver.md#what-the-web-driver-does-not-observe)).
An `absent` check that sees nothing there proves nothing, so the driver marks
what it does not read as **unobserved zones**, and the engine never lets
`absent` pass over one silently.

The zones that count for an `absent` check are those inside the scope it
searches, plus the zones of the screen as a whole (another open page, content
outside the body, a listing that failed). The scope is each match of `within`, the container included;
with no `within`, or a `within` that matches nothing (the container may itself
sit in a zone), the whole tree. When the check would pass and zones remain:

- **under `--strict`** (or `strict` in `qai.config.json`), it fails with
  `cannot prove absence: N unobserved zone(s): …`, listing the reasons. It
  is looked at again within the assertion window like any false check, so a
  zone that clears (a popup that closes, a frame removed) lets it pass;
- **otherwise**, it passes, and the step carries the same text as a warning,
  in the text, markdown and JUnit reports, with the step's failed requests
  and console errors attached. Never a silent green.

The warning, or the failure, comes from the look that closed the step. The
engine asks the driver for zones (`observe({ zones: true })`) only in a step
holding an `absent` or a `countAtLeast` check: finding them may cost more than
the look itself, so such a step can take longer than in 0.6.0.

Positive checks do not look into zones: what is not seen fails anyway. One of
them reads their marks: `countAtLeast` counts the anchor of a zone (a shadow
host, a frame) that its target matches, as the tree shown to the model does
(see [What a count counts](#what-a-count-counts)), which is why its step asks
for them. The others read the same elements with or without zones. The failure
reason of a positive check adds that the target may be inside an unobserved
zone, when the step asked for zones. `noFailedRequests` and `noConsoleErrors` have no zone on the
web: the page under test and every page the current step opened are listened
to, and so is a named window whose navigation started while one of the step's
gestures ran (a `window.open` or a link in a click handler). A tab an earlier
step left open is not (it is a zone for `absent` only), even when a form
submitted into it or a navigation it starts once an answer came loads it
again, and even when it reloads or redirects itself outside a gesture, so a
third-party page failing on a timer does not fail later steps (unless its
reload happens to start during a click or another gesture that can reach it,
never during a `navigate`). The requests a service
worker makes are not counted; its console messages are, as in 0.6.0.

Another page counts as long as it is open, whichever step opened it: QAI
never closes tabs, so once a step opens a tab (a help link, a payment window),
every later `absent` check warns, or fails under strict mode, and no `within`
avoids it. A new tab whose navigation turned into a download is not a page
and counts for nothing.

Expect strict failures on pages built from web components or holding a
visible iframe (an embedded payment form, a video, a map) wherever an
`absent` check searches them: the walk does not read them yet. Scope such a
check with `within` to the part of the page it is about. Drivers that report
no zones (the iOS driver, third-party drivers) behave exactly as before.

## Assertions live here, not in drivers

`matchNodes()` matches a locator against the observed tree; `evaluateCheck()`
applies the check. Both are pure functions, testable without a browser, and
**shared by all platforms**. That is the structural guarantee that "the total
equals 42" means exactly the same thing on web and mobile.

A locator the engine cannot read raises rather than matching: an unknown key,
or no role and no non-empty name anywhere in the `within` chain — ignored, both
would match every node. A check or a capture whose locator matches the root
wrapper of the screen — the page's `<body>` group, or the iOS app node, named
after the app — raises too, named or not, since `visible` and `countAtLeast 1`
would hold on any screen; so does a presence check or a capture on unnamed
groups under a container that is that wrapper (the iOS window). A page whose
body holds only text (`res.status(403).send('Forbidden')`) is a text node, the
content itself: a locator that names it reads it, an unnamed one raises. An
unknown check kind can only fail. The loader refuses the shapes it can see in
files ([resolving.md](resolving.md#loading-a-resolution)); these are the nets
for a resolution built in code, and for what only the screen tells (the app
node's name).

### What a count counts

`countAtLeast` counts the matches that show something, not every match. A
match counts when:

- it is the anchor of an unobserved zone (its content is not read, so nothing
  says it is empty), or
- something under it counts, or
- it is visible, and is a control (button, link, text field, search field,
  combobox, checkbox, radio, switch, slider, tab, menu item), or has a name
  (a `group` excepted: named or not, it counts only by what it holds), or has
  a value.

A name or a value counts only when it holds a character a reader sees: white
space, control and format characters and the characters a renderer ignores
(zero-width space, joiner and non-joiner, word joiner, soft hyphen, byte order
mark, Hangul fillers, the blank braille pattern) are no name. The row of a
loading skeleton whose only text is a zero-width character shows nothing.

So the empty row a failed load leaves in a list — no name, no value, nothing
named inside — is not an item, and neither is a hidden leaf: a list left with
one item and such a placeholder fails `countAtLeast 2`, where 0.6.0 counted
two. An unnamed wrapper around a named element counts, and so does a wrapper
the driver reads as hidden around an element it reads as shown. When matches
were left out, the failure says how many:

```
expected at least 2, observed 1; 1 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)
```

A step holding a count asks the driver for zones on each of its looks, so the
anchors carry their mark and the count does not depend on the other checks of
its step. A list whose items are components rendering in their shadow root, or
frames, is counted by the anchors its target matches, at replay as while
resolving. A matched anchor counts whatever its zone holds: a host with a
closed shadow root, a host whose open root holds only an element that shows
nothing (an empty `<div>`), or a blank frame left as a placeholder is still
counted, as in 0.6.0.

A host is not always an anchor. An open shadow root left empty, one that holds
only styles, or one that only slots the host's children is
[not a zone](driver.md#what-the-web-driver-marks): its host is an element
like any other, counted by its name or by what it holds. A component that has
rendered nothing yet in an open root, left as a placeholder, was counted in
0.6.0 and no longer is.

The rule is the one the tree shown to the model is pruned by
(`src/driver/prune.ts`, see
[resolving.md](resolving.md#two-trees-must-agree)), plus the value, minus the
names nobody sees: an element that counts on that tree is always counted at
replay on the same screen. The other checks are unchanged: `visible`,
`absent`, `textContains` and the checks that read the first match still match
every element of the full tree.

"Shows something" is what the tree says, with its limits. Some elements a
user sees are not counted:

- on the web, an element takes its name from its text only up to 120
  characters. A list item, a table cell or a paragraph holding only a longer
  bare text has no name and no child: it is not counted, although the user
  reads it. Count what each item holds under a name instead: its title, its
  button;
- an image or an icon with no name (an `<img>` without `alt` or with
  `alt=""`, an `<svg>`, an icon font, an unlabeled iOS image) shows nothing,
  and neither does an item that holds nothing else. The same goes for media
  with no name (`<video>`, `<audio>`, `<canvas>`) and for content under
  `aria-hidden`, which is not in the tree at all. A native `<progress>`
  without a label has neither name nor value;
- on the web, a labelled `<svg>`, `<i>` or `<div role="img">` is a `group`: a
  count that targets it by its name counts none, since a group counts only by
  what it holds. The item around it takes that label as its name, and counts;
  an `<img>` with `alt` is an `image`, and counts;
- on the web, a shadow host with no box of its own and no light content
  (`display: contents`, usual on a row or an item component that leaves the
  layout to its parent) is kept in the tree only to mark its zone: no locator
  matches it, with or without zones, although the tree shown to the model
  lists it as `[unobserved]`. A count that targets such hosts observes 0, as
  in 0.6.0, while resolving as at replay. Count the element that holds them,
  or give the host a box.

And some elements that display no item are counted:

- anything with a name or a value a reader sees: a loader or a skeleton that
  carries a label (`aria-label="Loading"`, a `title`), a row holding a dash or
  an ellipsis, a progress bar at 0;
- what shows is what is [rendered](driver.md#what-visible-means), not what is
  on screen: an element below the fold counts, and so does one positioned off
  the page or clipped to one pixel, which the web driver reads as visible. On
  iOS, an element XCUITest reports off screen counts as long as the source
  gives it a non-empty frame; one read as clipped, or with an empty frame and
  nothing on screen under it, is not rendered, and as a leaf it is not in the
  tree at all, as before;
- the anchor of a zone whose content is empty (see above).

A green count says that N matches each carry something under a name or a
value, not that N items are displayed: count what each item holds under a
stable name (its title, its price, its button).

A count never counts more than 0.6.0 did. Two shapes of a correct file can
turn red: a count whose target carries `nth`, when that position lands on an
empty element of the full tree, and data that went from a short text to
something the tree gives no name: a bare text of more than 120 characters, an
image or a medium with no name, or content under `aria-hidden`.

Number parsing tolerates French and English formats: `129,00 €`, `$1,234.56`
and `1 234,56 €` compare without the scenario caring. A dot followed by three
digits is treated as a thousands separator — the right bet for displayed
amounts.

A `textContains` with an empty value fails, like `urlContains`: every text
contains `""`. The usual cause is a `{{capture}}` that came back empty — a
green there would prove nothing.

`evaluateCheck()` receives a context — the tree, the current address, the
captures already known — not just the tree. That is what lets a check bear on
something other than a node.

### Checking the address

`urlContains` and `urlEquals` are the only two checks **without a target**: a
URL is not a node of the interface. They make the whole family of access-rights
journeys expressible — "an anonymous user is redirected to the login page" —
which has nothing to assert about the screen it lands on except where it landed.

```json
{ "check": "urlContains", "value": "/login" }
{ "check": "urlEquals", "value": "/login?next=/admin" }
```

A relative `urlEquals` value (`"."`, `"orders?id=3"`, `"/login"`) is resolved
against the run's base URL (`--base-url`, normalised with a trailing slash)
with standard URL parsing, then compared strictly. That is what lets the check
replay on another host or port; resolving writes it in that form. An empty or
blank value is never resolved (it would become the base itself) and fails. An
absolute value is compared as is. Without a base (mobile, or `runScenario`
called without `baseUrl`) the value is compared raw, and a relative one cannot
pass — the failure says so. `urlContains` stays a raw substring; an empty
value fails, since every URL contains it.

The comparison is **strict**: neither trailing slash, nor query string, nor
fragment is normalised away. Erasing them would make a redirect to
`/login?next=/admin` look like a redirect to `/login`, when that difference is
precisely what an access-rights journey sets out to prove. `urlContains` covers
the common case where only the path matters.

The value accepts `{{capture}}`, which allows asserting an address built at the
previous step — `/students/{{id}}` after creating a record.

Like any assertion, a URL check is re-evaluated within the `assertTimeout`
window: a redirect that arrives after the settle is seen.

## What the application did, not only what it displays

The driver passively listens to the network and the console during each step.
Nothing is blocked or altered: `drainObservations()` returns what has piled up
and empties the buffer, which slices the observation per step without the
driver having to know what a step is. The buffer is read once the window
closes, after the step's last settle, which on the web waits for the requests
in flight until at least 5 s after the step's settle began, each for at most
5 s from its own start: a request that ends within both belongs to the step.
One that ends later, or that a timer fires after that settle returned,
belongs to the next step. Past 200 entries per kind, the buffer drops
successful responses and console warnings first: a failed request or a
console error stays until its step reads it.

**A verification-only step reads what the previous gesture caused.** It has
no gesture of its own, and the step before it already took that gesture's
requests from the buffer: reading only its own buffer, `noFailedRequests` would
pass for having looked at nothing. Its observation checks read everything since
the last step that acted. Watchdogs still read each step's own observations,
so nothing is reported twice.

This information is the only thing separating two identical screens: a list
empty because there is nothing to show, and a list empty because the call that
fills it returned 500. Without it, the report says "element not found" where
the cause lies elsewhere.

Failed requests and console errors appear in the report **only on a broken or
flagged step** — anywhere else they would inflate the report without teaching
anything.

### Two levels, both optional

**Step assertion**, declared like any other:

```json
{ "check": "noFailedRequests", "allow": ["/api/telemetry"] }
{ "check": "noConsoleErrors" }
```

**Suite watchdog**, in `qai.config.json`:

```json
"watchdogs": { "consoleErrors": "warn", "requestFailures": "fail", "allow": ["/analytics"] }
```

The default is `off` on both. This is not timidity: setting them straight to
`fail` would break whole suites on the day of the upgrade, on pre-existing
errors. The climb happens in two steps — `warn`, then `fail` once the known
noise is written into `allow`.

A `warn` does not change the verdict, which is the whole point — so it only
ever lands on a step that stayed green. Every format shows it there: the text
report expands that one step and stops printing `All green.`, the pull request
comment gives the journey a section and titles itself *green, with warnings*,
and JUnit emits a `<system-err>`. A level nobody can see is a level nobody can
act on, and the climb would never happen.

`allow` exists for the same reason: a noisy third-party integration must not
teach the team to switch the watchdog off, which would cost more than never
having set it. A fragment every entry holds — blank, or for the requests a
piece of the scheme such as `/`, `http` or `https://` — would do exactly that
while the level still reads `fail`: `qai.config.json` refuses it (see
[configuration.md](configuration.md#the-watchdogs)), and the engine ignores it
in a `watchdogs` object built in code, as it does in a step's own `allow`.

**These checks stay out of the re-evaluation window.** A console error does not
become false by waiting, and leaving them in would make every noisy step wait
out the whole assertion timeout: a step whose observation check or `fail`
watchdog already caught something ends at once. A clean one is a negative
check, confirmed like `absent` (see
[Negative checks must hold twice](#negative-checks-must-hold-twice)) before
the observations are read.

## The safety boundary, made structural

The engine calls the healer **only** on a target resolution failure. A false
assertion never triggers it, and this is not a configuration option: the code
offers no path to do it. A test verifies this explicitly.

The exact order before tier 2:

1. `resolve()` — the cache is enough, continue.
2. Non-ambiguous failure (`no-match`, `not-visible`): `settle()`, then
   `resolve()` again every 100 ms for up to 2 s (`resolveTimeoutMs` in
   `runScenario`). The settle covers what a request announces; the polling
   covers what nothing announces — a timer, a transition, an animation. Only
   the failure path pays it: a target found at once is acted on at once. A
   hidden target the gesture accepts (`upload`) is not polled.
3. Still not found: call the healer, within budget.
4. False assertion: **failure**, no matter what.

An ambiguous target is handled separately and **is not retried**, and the
polling stops the moment a lookup turns ambiguous: two matching
elements will not collapse into one over time. The cache is under-specified and
must be regenerated.

## The three-state report

`passed` / `healed` / `failed`. Healed is not a silent success — it means the
journey works but the cache changed, and that change awaits human review.

After a failure, the remaining steps are marked `skipped` rather than executed:
application state has diverged; continuing would only produce noise.

### When a step cannot be completed

A driver talks to a browser or a device that can crash, or drop its
connection, at any call. An exception thrown while a step is played — by the
driver during a target lookup, a settle or a look, or by the engine itself —
is the failure of that step, not of the run:

- the step is `failed`, with no assertion failure and the error
  `the step could not be completed: <the error's message>`;
- the steps played before it keep their reports and their warnings, and the
  repairs they made stay in `heals`: reported, not written, since
  `qai run --heal` writes only a journey that ends healed (see
  [repairing.md](repairing.md#a-repair-is-written-only-when-the-journey-ends-healed)).
  A repair made in the step that could not be completed is dropped with it:
  it is not in `heals`, and it is counted in `healCount` like any repair
  tried in a journey that failed;
- the steps after it are `skipped`: none of them calls the driver;
- `runScenario` resolves to that report. No screenshot is attempted, since
  the driver just failed. The step carries the failed requests and console
  errors it had already read (a step with a negative check reads them inside
  its assertion window), then those the driver's buffer still holds when they
  can still be read, all redacted, and the warnings of its gestures.

A gesture that throws was already the error of its step, in the driver's own
words and without that prefix: it still is.

The message is made fit for a report as a healer's is (see
[repairing.md](repairing.md#when-the-healer-or-its-provider-fails)): redacted
with the secrets of the run, put on one line, cut to 300 characters and never
inside a `[secret]` mask. The fixed wording `the step could not be
completed:` is never redacted, so a consumer can match it even when a value
of the journey is one of its words. A message over 256 KiB is not shown, and
the error gives its length. An error whose message is empty is reported by its
name, its `code` and the first message found among the errors it holds or in
its cause; when nothing can be read, the error ends with
`the driver or the engine failed without a readable message`.

Nothing is retried, and a driver call that never returns is not bounded here.

What happens before the first step describes no step, and is still the error
of the journey, which has no report (`report: null` and `error` in a
`SuiteEntry`): a resolution `runScenario` refuses, which it throws, and in a
suite a `launch()` that fails, a state that cannot be prepared or applied.
A `dispose()` that throws still rejects `runSuite`, as in 0.6.0: the
built-in drivers close a lost browser or session without throwing, and a
driver of your own should do the same.

For a driver that fails in the middle of a journey, 0.6.0 let the exception
cross the journey:

| | 0.6.0 | now |
|---|---|---|
| Exit code of `qai run` | 1 | 1 |
| `--json`, and `SuiteEntry` | `report: null`, the message in `error` | `report` set, no `error`, the message in the failed step's `error` |
| `--format junit` | one test case for the journey, `<failure type="error">` | one test case per step, `<failure type="assertion">` on the failed one |
| Text and markdown | `ERROR`, `execution error` | `FAILED`, `failed`, with the step that failed |
| `runScenario` (Node API) | rejects with the driver's error | resolves to a failed report |

## The consistency check

`checkConsistency()` compares a scenario and its resolution before running
anything. It catches silent drift: a step added without regenerating the cache,
a reworded assertion whose machine form still points at the old text, an
orphan resolution left behind by a deleted step, a step with an intent but no
actions, a verification-only step whose cache still carries actions, a step
that neither acts nor verifies on that platform, and a `{{env.NAME}}` the
scenario does not name where the file uses it (`unnamed-env`, see
[resolving.md](resolving.md#loading-a-resolution)). `runScenario` refuses a
step with an intent but no actions, a verification-only step that carries
actions, and a step that neither acts nor verifies, on its own, so an embedding
harness that skips the check does not replay stale gestures. It also refuses,
before the first gesture and with a `ResolutionError`, a resolution the loader
would refuse and an unnamed `{{env.NAME}}`.

A file that is not a valid resolution never reaches this check: `qai check`
lists its problems, goes on with the other journeys, and exits 1.

None of the drifts breaks at runtime — they produce false greens, which is
worse. Run the check in CI before replay.

## The other tiers

The healer exists ([repairing.md](repairing.md)), resolving exists
([resolving.md](resolving.md)), CI integration exists ([ci.md](ci.md)).
Without a healer supplied, a missing target is simply a failure.

An experimental iOS driver exists, never yet run on a device — see
[driver.md](driver.md#ios-driver--experimental). Android remains to be written.
