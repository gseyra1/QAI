# Resolving

`qai resolve` takes a hand-written scenario and produces its resolution. This is
tier 3 — the product's entry point, and the only moment a test is created.

```bash
npm run qai -- resolve my-journey.qai.yaml \
  --base-url http://localhost:3000 \
  --provider ./my-provider.mts \
  --max-cost 2
```

## What makes the loop reliable

A free-running agent drifts. This one is not free: **every proposal is checked
against the real application before being accepted**, and failure comes back to
the model in the vocabulary it just used.

Each step goes through two verification phases.

**Phase A — actions, before acting.** Every proposed target goes through
`driver.resolve()`. Three possible refusals, each with its message:

| Refusal | What the model gets back |
|---|---|
| No match | "no element matches this target" |
| Multiple matches | "ambiguous target, N elements match — disambiguate with `within` or `nth`" |
| Only the technical fallback worked | "the semantic targeting is wrong" |
| The fallback names another element | "fallback "x" is the identifier of another element" |
| The fallback names nothing | "fallback "x" designates no element on this screen" |

A target that only works through its `data-testid` is not portable to mobile.
It is refused at resolving time rather than discovered in phase 2.

**A fallback must designate the element the primary locator found.** Its
`testId`/`accessibilityId` is compared with that element's own identifier. A
fallback is only used the day the primary stops matching; pointing at a
neighbour — the cell around a button, seen with a real model on iOS — the
gesture would then land elsewhere with no error, and the next check could
still pass. Repairs go through the same check. `fallback.selector` is not
checked.

**Phase B — captures and assertions, after acting.** A capture must match
exactly one element and extract a readable value. An assertion must **pass on
the resulting screen**:

> We are recording a known-good state. An assertion false at resolving time is
> a test false forever.

This is the strongest ground truth in the system, and it costs nothing: the
assertion engine already exists and is reused as is.

Invented assertions are also refused. The model may only emit keys present in
the scenario, copied exactly — otherwise the file fills up with checks nobody
asked for.

## When the screen contradicts an expectation

"True on the resulting screen" has a flip side: an expectation that is false
there must not be rewritten until it passes. A refused check goes back to the
model with what the screen showed ("expected at least 2, observed 1"), and
nothing used to stop the answer `countAtLeast 1`: true on the screen, written,
and green on the broken application from then on. So an expectation can end
**contradicted**, and a contradicted expectation is never written as a passing
check.

It ends that way in two cases:

- **The model declares it.** The phase B response format has a `contradicted`
  field: key = the expectation, copied exactly; value = what the screen shows
  instead. The first phase B message, the one that shows the resulting screen,
  tells the model never to fit a check to what it sees (no lower count, no
  observed value, no weaker check) and to use that field, only after a check
  of its own for that expectation found its element and was refused, while a
  value it guessed and the expectation does not state may be corrected. A refusal
  reporting a check false on the screen repeats it, once per message. A refused
  check that shows nothing of its target (no element found, a count none of
  whose matches [shows something](engine.md#what-a-count-counts), no number
  read, or a check with no target, such as a URL check) is worded "matched
  nothing on this screen" instead: its retry points to the step's gestures or
  the check's target rather than to `contradicted`, once per message. The
  system prompt and the phase A format say nothing of it: phase A has not seen
  the screen the assertions bear on yet. A key the scenario does not hold, or
  a declaration that says nothing of what the screen shows (an empty value),
  is refused and costs a turn. So is a declaration without evidence: it stands
  only on the last check refused for that expectation earlier in the step,
  read again on the screen at that moment, still false there, with its target
  found (a count with at least one match that is counted, that is one that
  shows something, a `numberEquals` that read a number). A check that matched
  nothing says the step's gestures or the locator produced nothing, not that
  the application is wrong: "nothing matched your check", and the model must
  fix it first. A count whose matches all show nothing is one of them, with
  the built-in drivers as with any other: on a list still made of skeleton
  rows, three rows match, none is counted, and the reason reads `expected at
  least 2, observed 0; 3 more match but show nothing (…)` under both
  wordings. A declaration with no refused check before it (a
  verification-only step answering with one at once) is sent back to propose
  a check, and a screen still filling after settling sends it back too ("the
  check refused earlier now holds").
- **A revision follows the screen.** Within one step, every check found false
  on the screen is kept, per expectation, with what the screen showed. A later
  check for the same expectation is judged against them, whether or not it
  holds.

  A number is **stated** when the expectation writes it in digits, as a number
  of its own (the 1 of "user1" or "H1" does not count), or when it is the value
  of a capture the expectation names, or the revision is a template naming
  one. The step's intent is not read: it describes the gesture ("add 1 more
  chair"), and its small numbers are the very values a fit lands on. Compared
  numbers are the threshold of `countAtLeast`, the operand of `numberEquals`,
  and a `textEquals` or `textContains` value that is a single number (`"2"`,
  a count written as text).

  | Refused check | Revision ending the expectation as contradicted |
  |---|---|
  | `countAtLeast` or `numberEquals` whose target was found, with a number read | a compared number, not stated, on an observed one, or past it (on the other side from the refused number): `countAtLeast 2` refused with 1 observed, then `countAtLeast 1` |
  | any number check whose number is stated, found or not | a compared number that is not stated: "the badge shows 5", `numberEquals "5"` on a wrong element, then `numberEquals "3"` |
  | `countAtLeast` of 2 or more that found nothing | a lower compared number, not stated: the list phase A guessed blind was not the one on screen, and the lower number is taken for what the one on screen holds (what the revised target holds is not checked) |
  | a number check that stated its number, counted 2 or more, or found its target and read anything but a stated number (another number, or no digit at all: "No unread", "—") | a check that compares no number (`visible`, `absent`, a text…), unless its value or its target's names still write the refused number, or a stated number the screen showed, and no unstated number the screen showed ("Showing 1 of 2" does not keep "at least 2", and "Order 1042" in the container's name does not keep "order 1042 lists at least 2 items"); a template counts by what it reads (`"{{customer}}"` writes no number) |
  | `textEquals` or `textContains` whose value shows one stated number among words (`"Cart 1"`, `"2 items"`, `"130 €"`), found or not | a compared number, or the one number of a text value, that is not stated: "the cart indicator shows 1 item", `textEquals "Cart 1"` refused on "Cart 2", then `textEquals "Cart 2"` or `numberEquals "2"` |

  A number refused in a text check is judged only when the expectation states
  it: "the total is shown" written `textEquals "130"`, corrected to the "129"
  on screen, is an ordinary corrected guess. Texts themselves are not judged
  (see the known limits). A refusal that found no element says the locator
  was wrong, and fixing it is legitimate when nothing above applies (a count
  of 1 that found nothing can become `visible`). A refused `{{capture}}` the
  expectation names, read at an earlier step, says the capture and the screen
  disagree, not the expectation: the literal written in its place keeps its
  own warning (see below). A capture read at the same step has no such
  warning, but can be fixed there, keeping the template; nor has a capture the
  expectation does not name. Both are judged like a literal.

`qai resolve` prints, under the step:

```
expectation contradicted by the screen: expected "le panier contient au moins deux articles", observed: expected at least 2, observed 1; then countAtLeast 2 became countAtLeast 1, following the screen rather than the expectation, so nothing is written for it (if the first check was only a wrong guess, state the expected value in the expectation, in digits)
```

or, for a declaration, `observed: "<what the model saw>" (declared by the
model)`. The step fails at once, with no further attempt, like any step that
cannot be resolved: the remaining steps are skipped, nothing is written for
the journey, with or without `--strict`, and the command exits 1. A questioned
proposal kept from an earlier turn does not replace it. `GenerateStepReport`
carries the messages in `contradicted`. Fix the application, the
expectation, or an earlier step whose gestures did not do what its intent says
(see its warnings, such as "already true before").

Known limits:

- Number words are not parsed, in any language: "deux", "two" or "several"
  state no digit, so a revision to the number they spell ends the expectation
  as contradicted. That fails safe.
- A first number guessed wrong, on an expectation that states no digit, is
  final once its target is found: the only revisions that hold on the screen
  are the observed number or a check without a number, and both end the
  expectation ("the cart badge shows the number of items": `numberEquals "1"`
  refused with 2 observed, then `numberEquals "2"`). So is a count of 2 or more
  that found nothing on a plural expectation ("the results are listed"), when
  it gives way to `visible`, or is lowered on the right list even though that
  list holds more. The message then blames the screen while only the
  guess was wrong: it says to state the value in digits. This fails safe.
- "Past the observed number" compares with what the refused check read, even
  when the revision targets another element: a number guessed on the wrong
  element, then the right number on the right one, can end the expectation
  when it lies on the other side. Only when the expectation states no digit.
- An unrelated digit of the expectation that equals the observed value
  ("step 2 of the wizard shows at least three options", 2 observed) makes the
  fit look stated, and lets it through.
- A number written as text and spelled in words by the expectation ("the badge
  shows two", `textEquals "2"` then `"1"`) is not judged: a text check's number
  counts only when the expectation states it.
- Text fits are not detected: a text the expectation states, quoted or not
  ('the status reads "Paid"'), replaced by the one observed ("Pending"), or
  dropped for a check without it, is accepted. So is a text check whose stated
  number is written among words ("Cart 1") giving way to a check that compares
  no number (`visible`, a text with no digit). Phase A writes texts before the
  gesture, without seeing what it produces, and correcting a guessed text is
  ordinary: telling it from a fit on words alone proved unreliable. The prompt
  is the only guard there: it tells the model never to replace a quoted text
  the expectation states, and to declare the contradiction instead.
- URL checks are not judged. A check that is wrong on its first proposal, with
  no refusal before it (a verification-only step answered `countAtLeast 1` on
  a list of one), is not detected: the prompt is the only guard there. Nor is a
  count kept but moved to a target that matches more (a list's items, then
  every text of the page): telling it from a locator fixed for good is not
  certain. On a step with a gesture, such a check that already held before the
  gesture is still questioned, then warned about.

## Why two phases

Actions change application state; captures and assertions only exist
afterwards. Checking everything before acting is impossible; checking
everything after would make a wrong action unrecoverable. A phase B failure
therefore does not replay the actions: only the checks are retried, against the
screen actually obtained.

So a gesture left out in phase A cannot be added in phase B: a search typed but
not submitted leaves the screen the expectation describes out of reach. The
system prompt says typing is not submitting (end with the submit button the
screen shows, otherwise Enter); that is an instruction, not a guarantee.

## What the model sees

Not JSON. An indented tree, one line per element:

```
group
  link "Boutique"
  link "Panier 1"
    text "1"
  searchbox "Rechercher un produit"
  list "Résultats"
    listitem
      link "Chaise de bureau"
```

Braces, quotes, and repeated field names make up most of a JSON payload's bytes
and carry no information. The tree is paid for on every call: its density is an
architecture decision.

### What the model does not see

The tree holds the light DOM of the page under test only: not the content of
shadow roots, frames or other pages (see
[the driver contract](driver.md#what-the-web-driver-does-not-observe)). Each
look of `qai resolve` asks the driver for unobserved zones; their anchors are
marked `[unobserved]`, and one last line counts them and lists those of the
screen as a whole:

```
group
  heading "Checkout"
  button "Pay"
  group "Payment" [unobserved]
(1 unobserved zone(s): their content is not in this tree, so an absent check cannot be proven over one: scope it with within to a container holding no [unobserved] node)
```

The summary line is sent only on a page that has zones; it tells the model to
scope an `absent` check away from them, and lists the zones of the screen as
a whole (another open page, say), which no scope avoids.

A check whose target is inside a zone is refused, as not on this screen: the
target is not in the tree. An action target is resolved by the driver's own
locator (on the web, Playwright's `getByRole`): that locator reaches into open
shadow roots, not closed ones or frames, so an action target inside an open
shadow root can still be accepted. A proposed
`absent` check with a zone in its scope (see
[the engine](engine.md#what-qai-does-not-observe)) is kept with a step warning,
`cannot prove absence: …`: under `qai resolve --strict`, nothing is written.
Scope the check with `within` to the part of the page it is about. On a page
without zones, the model receives exactly what it received before.

## Two trees must agree

The model is shown the pruned tree. Replay reads the full one, where unnamed
elements (an icon, a spacer, an empty cell) still match a target: judged on the
pruned tree alone, `{ "role": "text" }` was unique while resolving and ambiguous
on replay, on identical data.

With the built-in drivers (web and iOS), each look reads the full tree once and
derives the pruned tree from it by the drivers' own rules (`src/driver/prune.ts`).
It takes each element's `visible` flag from the full tree and never reads the
screen again, so both trees follow the same
[visibility](driver.md#what-visible-means). Tests check that the derived tree,
and the text the model receives, are exactly what
`observe({ interactiveOnly: true })` returns, on every demo page, every iOS
source fixture, the pages of `fixtures/visibility/` and a page and a source that
exercise each visibility rule on a plain path and on one that is not, the
bounds of the opacity rule's rest in the viewport, and one page per condition
under which a rule keeps 0.5.0's verdict (a clipping box that animates, or
whose parent does, a transparent root or `body`, each way a gesture rule cannot
be read, a pending `@import` included) — not every combination of every rule. An
element carries the same id in both trees, and every capture and assertion is
verified on both:

- A capture is judged on the model's tree first, as before, then must find the
  same element on the full tree.
- An assertion must hold on both trees and read the same elements on both: the
  first match for `textEquals`, `numberEquals` and `stateIs`; for `visible` and
  `textContains`, every element it reads on the model's tree must be among those
  it reads on the full tree. `absent` and `countAtLeast` only have to hold on
  both. Only the elements a check reads are compared, never their containers: a
  wrapper that pruning removes shifts a container's position without changing
  what is read.
- Nothing the pruned tree alone would refuse is accepted.

A count judged on the pruned tree holds on the full one by construction,
positions aside. `countAtLeast` counts the matches that show something, on
either tree
([engine.md](engine.md#what-a-count-counts)): the anchor of an unobserved zone,
an element that holds one that counts, or a visible element that is a control,
has a name (a `group` excepted), or has a value. Those are the conditions under
which pruning keeps an element, plus the value, so every match counted on the
pruned tree is counted on the full tree of the same screen: a count accepted
while resolving stays green at replay on that screen, and the empty row a
failed load leaves in a list is an item on neither tree. Up to 0.6.0 replay
counted it, so "at least two items" stayed green on a list left with one item
and a placeholder.

Both trees must be read with zones for that to hold, since an anchor counts by
its mark: `qai resolve` asks for zones on every look, and replay on every look
of a step holding a count. A list of shadow-DOM components or of frames, which
the model's tree shows as `[unobserved]` items, is therefore counted the same
by both commands, whatever else the step checks.

Tests check the property wherever they check the pruning itself: on every
screen of the demo journeys, the pages built on each pruning and visibility
rule, the pages with zones, and every iOS source fixture; on the pages with
zones, a count over each named anchor is also replayed on the page itself. A
pruning rule changed without the counting rule, or the reverse, breaks them.

The two rules differ in three places, none of which lets resolve accept what
replay fails:

- a name made only of characters nobody sees (a zero-width character, the
  whole text of many skeleton rows) keeps an element on the pruned tree, and
  does not make it count, on either tree: the model sees the row, and a count
  that needs it is refused with the number left out;
- an unnamed element that only carries a value (a progress bar with
  `aria-valuenow`) is counted on the full tree and is not on the pruned one;
- an unnamed wrapper that pruning flattens into its only child (an `<li>`
  around an unnamed control, a row with a single cell) is counted at replay
  as a list item or a row, where the model saw only the child.

In the last two the full tree counts more than the model's: replay can stay
green on a screen where resolve would refuse the same count, never the
reverse.

Its limits are those of the tree. On the web a name comes from an element's
text only up to 120 characters, so a list item, a cell or a paragraph that
holds only a longer bare text has no name and is not counted, on either tree;
nor is an image, an icon or a medium with no name, or an item holding nothing
else. An element below the fold counts: what shows is what is rendered, on the
web and on iOS, where an element XCUITest reports off screen counts as long as
the source gives it a non-empty frame. A position still designates another
element on each tree: a count whose target, or its container, carries `nth` is
judged on both trees, and refused when the full tree contradicts it. A
third-party driver's tree may keep elements that show nothing, and the
built-in web driver's keeps the rows named by a character nobody sees: a count
leaves them out while resolving as at replay, and the reason the model reads
says how many. When it leaves out every match, the refusal is worded "matched
nothing on this screen" although elements match, and no declaration stands on
it ([above](#when-the-screen-contradicts-an-expectation)).

A check false on the model's tree gets the usual reason, read on that tree. A
check true there that the full tree contradicts gets one fixed message, which
quotes nothing from the full tree:

> replay would read another element: replay also sees the unnamed and hidden
> elements your tree leaves out. Name the element with { "contains": "..." } on a
> stable part of its name, or put it within a named container, rather than using
> nth.

Measured with DeepSeek: told only to target by name, the model copied the value
into the name. A capture target missing or ambiguous on the model's own tree
keeps the single "target not found or ambiguous" message: splitting the two made
the model copy values.

"Already true before the gesture" (below) counts a check true on either tree, and
the self-comparison warning is computed on both. With these drivers, a
verification-only step does not read the screen before it, since it has no
gesture.

The agreement applies to the built-in drivers only. A third-party driver is
resolved as before: one `interactiveOnly` read per look, and every capture and
assertion judged on that tree alone, with the same messages and warnings. The
warning about a capture an expectation names but its check does not use, and the
question about a capture located by position only (both below), apply to every
driver.

One limit follows: a bare value whose only identity is its position, after an
unnamed element of the same role, has no `nth` that reads it on both trees. It
resolves only if it is the first element of its role in some named container
(or in the page) with no unnamed one before it; a named container that also
holds the unnamed element does not help. Otherwise the step fails at resolving
(it used to resolve, then fail on replay), or the model puts the value in the
name, which is reported as a capture located by its own value.

## What is not left to the prompt

All of these are guaranteed mechanically, because they can be. A rule stated in
the system prompt holds most of the time, which is not the same thing.

**A generated `navigate` is rewritten relative to the base.** The model copies
the URL it sees, development port included. Written as-is into a versioned
file, it replays only on the machine that produced it — and verification cannot
catch that, since the absolute URL works perfectly at resolving time. The path
is made relative to `--base-url`, not to its origin: an application served
under a prefix keeps it, and the relative form follows the base wherever it is
mounted. The rewrite happens **before** the action is executed, so what gets
versioned is what was actually played.

An absolute URL to **another** origin is kept as is. That is a deliberate
navigation out of the application, not an address copied by accident.

Both rewrites are web only. On iOS a `navigate` is a deep link or a relaunch
and a URL check compares the screen identifier: both are kept as written. The
model's instructions follow the platform: on iOS it is told to navigate by deep
link (or `"."` to relaunch) and that the location is
`"<bundle id>/<navigation bar title>"`.

**A generated `urlEquals` is rewritten the same way.** Same bug, same fix, same
rules (shared code): a literal absolute URL on the base origin becomes relative
to the base — `"orders?id=3"`, `"/login"` outside the base path, `"."` for the
base itself. A path-absolute value is rewritten too, as `navigate` is: resolved
at replay against a prefixed base, `"/"` would mean the origin root, not the
app. Generated under `http://host/`, `"/"` becomes `"."` and `"/orders"`
becomes `"orders"`; under `http://host/app/`, `"/app/orders"` becomes
`"orders"` and `"/login"` stays as is. `urlContains` is never rewritten. Replay resolves it against its own base and compares strictly, so
the asserted address is unchanged. Templates (`{{…}}`) and other origins are
kept. The rewrite happens **before** verification, so the stored value is the
one proven against the screen. Without `--base-url` (a harness calling
`generateResolution` without `baseUrl`) the value is kept and a warning is
reported. Repairing never touches checks.

**A `urlContains` holding an absolute address of the application is refused**
back to the model, never rewritten. An absolute substring anchors the origin
and the start of the path; any relative form loses that anchor —
`http://host/orders` turned into `orders` would match `/login?next=/orders`,
the very redirect an access check must catch. The model picks `urlEquals` or a
fragment it stands behind.

So is a `urlContains` that **cannot fail**: one naming the host (`localhost:4173/orders`
pins this host and port), or one contained in the base itself (`""`, `/`,
`localhost`), which every page of the application shares.

**A target located by the value it asserts is reported, not refused.**
`textEquals "1"` on `{ "role": "text", "name": "1" }` compares nothing: once
found, the element's text *is* its name. It still fails when the value changes
(assertion targets are never repaired), but as "no element matches" instead of
"expected 1, observed 2", and today's data is frozen in the file. Applies when
the target's own `name` contains the expected value (or, for `numberEquals`,
the same number); containers' names and fields compared by their value are
exempt.

**A capture located by the value it reads is reported too.** Reading
`{ "role": "text", "name": "39,00 €" }` returns 39,00 € by construction: the
first price change breaks it. Applies when the locator's name fully determines
the value read; a partial label (`contains: "Référence"`) reads something and
is not reported.

Why not refuse: measured with a real model, refusing made things worse. It
dropped the value for a `visible` on a structural target — green when the
displayed status was wrong — captured the wrong element, or stopped converging
within 5 attempts. Both show up as warnings in the `qai resolve` output; the
model never sees them.

**An assertion already true before the gesture is sent back once.** On a step
with an intent, each assertion is also evaluated against the screen the step
started from (with the step's own captures; `noFailedRequests` and
`noConsoleErrors` excepted). True there, it does not depend on the gesture.
Measured with DeepSeek: a step resolved by a `navigate` that reloads the app,
with an assertion true anyway — green, proving nothing. Legitimate invariants
exist ("the header still shows the shop name", "no error is shown" as
`absent`), so it is not refused: it goes back to the model once, before acting
when it can (the only moment the gestures can still be fixed), otherwise after.
The model asserts what the step changes, or resends the check unchanged if it is
a deliberate invariant; then it is accepted with a warning, as is any answer
that still holds before (no second turn). At most one extra turn per assertion;
before acting only when a turn is left after the answer to repair the checks;
never on the last attempt (warning instead), never on a verification-only step.
It is a question, not a rejection: when the answer is refused, the questioned
proposal is kept, with the warning, and the attempts left go to repairing the
checks. An accepted answer is final, because its gestures are played: it can only
fail the step if the model made them worse.

**A network or console check must be about the network or the console.**
`noFailedRequests` and `noConsoleErrors` are never false at generation on a
screen that merely looks wrong, so "the cart shows 1 item" written as
`noConsoleErrors` passes whatever the page shows. Such a check is accepted
silently only for an expectation whose text speaks of requests, the network,
errors, the console or failures, compared without case or accents; otherwise
it is accepted with a warning, so `--strict` writes nothing:

- from the start of a word: in English request, network, error, console,
  fail, crash, fetch, xhr, timeout, status code; in French requête, réseau,
  erreur, échec, échou- (échoue, échoué…), plantage;
- as whole words only, so that "panneau", "breakfast", "rapide" or
  "casserole" do not count: in English api, call(s), break(s), broke(n),
  exception(s), bug(s), javascript, js, devtools, server(s); in French
  appel(s), panne(s), plante(nt), casse (casse, cassent, cassée…), bogue(s),
  serveur(s);
- "call to action", "social networks" and "réseaux sociaux" are screen
  phrases, not observation words;
- an expectation with an observation word (error, failure, crash, break…)
  and, anywhere in it, a screen word (message, banner, bandeau, toast, popup,
  alert, affiché, display, shown, visible, screen, écran) but no technical
  word (console, request, network, api, fetch, xhr, call, server,
  javascript…) speaks of the screen, which `noConsoleErrors` never reads: "no
  error message is displayed" gets the warning, and so does "nothing breaks
  when the popup is displayed".

Otherwise the step gets a warning, so `--strict` writes nothing. Another
language, or another wording ("no 500", "keine Fehler"), gets the warning too:
the list is short on purpose, and the warning is the safe side. The other way
round, a screen expectation that happens to hold one of these words ("the
server name is shown", "the call button is shown", "the timeout field shows
30") is accepted silently, as every expectation was in 0.6.0. An `allow`
fragment that every entry holds is refused separately (see the shape rules
below).

**A capture the expectation names is not frozen as a literal.** "the loan list
contains the reference "{{reference}}"" came back as `textContains "EMP-4418"`:
today's value, which keeps passing at replay whatever the capture reads. When
the expectation names `{{name}}` and the check's value does not use it:

| The check's value | Outcome |
|---|---|
| equals the capture's current value (as a number for `numberEquals`) | rewritten to `{{name}}`, note |
| equals it, under 3 characters, or equals two captures at once | asked once: `{{name}}`, or resent unchanged; kept as is with a warning |
| contains it | refused, with the exact rewrite: `write {{reference}} in place of "EMP-4418": "{{reference}} — en cours"` |
| is only part of it (the capture read `Référence EMP-4418`) | warning: the fix belongs to the capture, with `after`/`before`, at a step already resolved |

The target gets the same treatment: "the list contains {{reference}}" written as
`visible` on `{ "contains": "CMD-7797" }` is green at resolving and red on the
next order. A name holding the captured value is rewritten to `{{name}}`, every
named capture included, even when the check's value already uses it. A name that
is only part of the capture, or holds one too short or numeric to rewrite, is a
warning. A capture's `from` holding a capture its description names gets the same
treatment. A rewrite is a `note` in the output: it was fixed and checked again, so
`--strict` does not stop on it. A check comparing a capture with the element it was
just read from cannot fail, and is always a warning.

Containment counts on word boundaries only, and from 3 characters: "1" inside
"Livraison en 1 jour" proves nothing, so a shorter value is reported, never
refused. Equality with every named capture is tried before containment, the
longest value first: `EMP-4418` is `{{reference}}`, not `{{prefix}}-4418`.
Values from `{{env.…}}` are masked as `[secret]` in the message.

**A check that does not use a capture of an earlier step, which its expectation
names, is reported.** The expectation names `{{x}}`, `x` was captured at an
earlier step, and the check uses `{{x}}` nowhere: not in its value, not in its
target's name, not in the name of any `within`. The warning names what the check
compares, the capture, and the value read at the step that read it:

```
assertion "le total est égal à {{prix}}" names {{prix}} but its check does not use it: it compares 129; check capture prix (read "0" at step s2)
```

A check without a value says `it compares no value, only visible`. Measured on a
checkout journey: the price capture read the cart badge, "the total equals
{{prix}}" was false, and the model copied 129 from the screen. Refusing that
literal, as an earlier attempt did, left one form that passed: `textContains
"{{prix}}"`, true on "129,00 €" while the capture reads "0", green at every price.
The literal goes red at the first price change, and the warning points at the
capture, the actual fault. So it is a warning, never a refusal, and nothing of it
reaches the model. A capture read at the same step as the check is never
reported: the check may use it through its target, by reading the very element it
was read from, and writing `{{x}}` there would compare the element with itself.

Known limits. A check that does use the capture, by containment, is not judged on
what the capture read: a short, wrong capture searched with `textContains`,
`urlContains` or a `contains` name ("0", read from the cart badge, inside
"129,00 €") passes at resolving and at every price on replay, with no warning, as
in 0.5.0. Telling such a capture from a correct one (the same "129" inside
"129,00 €", a day inside a date) is not certain enough to report. A check that
cannot use the capture is reported all the same: "the cart lists {{quantite}}
items" as `countAtLeast 3`, or "the total is twice {{prix}}" as a literal, so
`--strict` stops on them. A capture read at the same step is not checked at all.

**A value inside a sentence is captured between fixed words.** A capture reads
a whole element, and "Order CMD-1042 is confirmed" is one element. `after` and
`before` keep what stands between two literals:

```json
{ "from": { "role": "text" }, "extract": "text", "after": "Order ", "before": " is confirmed" }
```

`before` is searched after `after`, either one can stand alone, and the result
is trimmed. A bound missing from the text fails the capture rather than
returning the whole sentence, at resolving (the model is shown the text it read)
and at replay. Bounds are literals, not a regular expression: they read well in
a diff, and they do not describe the shape of the data. A bound holding a number
is reported: it may be the data itself.

A capture that reads a whole text of two words or more, or a number out of a text
holding several, is asked about once, with its description: measured with a real
model, it never bounded a value on the prompt alone. "Chaise de bureau" is a whole
text, and the model says so.

This question cannot make a step worse. It comes on top of the attempts, only when
an attempt is left, and costs at most two model calls per step, since a bound
copied wrong gets one correction. Only the bounds of that capture are taken from
the answer, and they must pass every check again. Anything else in the answer is
ignored. A failed call, or bounds refused twice, leaves the capture whole, with a
warning.

**A capture located by position only is asked about once.** Measured with
DeepSeek: on a product page with no named container, the price ended as
`{ "role": "text", "nth": 0 }`, which counts from the top of the page and reads the
cart badge. It is accepted, an element exists, and the error only shows at the
step that compares, where nothing can fix it. So a capture with an `nth` at some
level of its `from` and no non-blank name, neither its own nor any `within`'s
(`{ "contains": "" }` is no name), goes back to the model with what it read,
where, and the model's own tree:

```
- capture "prix" is located by position only, and read "0" from text "0" #cart-count, inside link "Panier 0"; it is meant to hold "le prix affiché": …
```

The question also quotes the capture's description and the asked captures as
proposed. Nothing of the full tree is sent, and secrets are masked as in every
request. A capture located by its role alone, with no `nth` (`{ "role": "heading" }`),
is not asked about: it is only accepted when it is the only element of its role,
on both trees with the built-in drivers.

It is asked last, after everything 0.5.0 does, the whole-text question included:
that question goes out exactly as in 0.5.0, on the same captures, and is never
asked again. A capture that still reads a whole text then is not asked about:
no answer could be adopted (see the last rule below).

The answer is adopted only if all of these hold, and only the asked captures are
taken from it:

- it passes every check again, by the same rule as any proposal (on both trees
  with the built-in drivers), on the same look, with no question raised;
- it has no `nth` anywhere, and a non-blank name, its own or a container's;
- no name in it holds a digit, a value read by a capture of this step (ignoring
  case, before or after the answer), or a part of a known secret (three
  characters or more, or the `[secret]` mask);
- it reads another element than the proposed capture: an answer that reads the
  same element changes nothing today, and a name taken from the data ("Contre"
  for "Contrevent") would find nothing tomorrow;
- nothing the whole-text question settled or reported moves: the step gives
  exactly the warnings it gave before, the answer reads no whole text, and every
  other capture of the step keeps its form, its value, and whether it reads a
  whole text. A capture located through the asked one (`"name": { "contains":
  "{{article}}" }`) would follow it to another element.

An answer that is malformed, leaves out an asked capture, fails a check, or
breaks the second or third rule is shown the refusal once. One that reads the
same element counts as a confirmation. One set aside by the last rule, or for a
question it would raise, is not retried: the model never sees warnings. After a
failed call, a confirmation, or an answer not adopted, the capture stays as
proposed, with a note (not a warning: `--strict` does not stop on it) that it is
located by position only, quoting what it reads once bounded.

So the question never adds a warning, never removes one, and never refuses a
step. It comes on top of the attempts, even on the last one, costs at most two
model calls per step, counted against `--max-cost`, and reads nothing more from
the screen. It applies to every driver, a third-party one included. With the
whole-text question, a step makes at most four model calls beyond its attempts.

Known limits. A positional capture the model confirms stays as it is, with a
note: replay reads whatever stands at that position. So does one that still
reads a whole text after the whole-text question (a title), which is not asked.
An answer that reads another element and names it by data with no digit and no
whole value read at this step is adopted: a product title in a container's name,
or a fragment of a title another capture read ("Fiche Chaise" when "Chaise de
bureau" was read). It finds nothing once that data changes: red on replay, never
green.

**An action target whose name holds a number is reported.** "Panier 1" no longer
exists when the cart changes, and the prompt alone does not stop the copy. "Étape
2" is a real label, so it is a warning, not a refusal. A name with no digit
("Chaise de bureau") is not detected.

A text over 120 characters has no accessible name on the web: observation drops
it to keep the tree small, so it cannot be captured.

**Every proposal is checked key by key against the shape
[schema/resolution.schema.json](../schema/resolution.schema.json) allows.** A
locator takes `role`, `name`, `nth` and `within` only; checks, actions,
gestures and captures take exactly their own fields. A missing field is named
(`textContains needs a "value"`) rather than surfacing later as `"undefined"
not found`. Shapes that prove nothing are refused: a `value` on
`visible`/`absent` (never compared — the reviewer would believe it was),
`countAtLeast` below 1 (0 is true on any screen), a locator with neither a
role nor a non-empty name anywhere in its `within` chain (it matches the whole
screen), a check or capture locator that can match the root of the screen
(`{ "role": "group" }` with no name, no `within` and no `nth` past 0: the page
on the web is an unnamed group, and the app on iOS a group named after the app,
both visible on any screen), a `visible`, `absent` or `countAtLeast` check or a
capture whose `within` chain holds only unnamed groups (`{ "role": "group",
"nth": 1 }`: on the web every element wrapper is one, the first one under the
page wraps an error page as well; on iOS it is the window), and an `allow`
fragment every entry holds (blank, or for `noFailedRequests` a piece of the
scheme such as `/`, `http` or `https://`), a `urlContains` that is blank or
only a piece of the scheme (`/`, `:`, `http`, `https://`) and a blank
`textContains`. Each locator refusal steers the model to the element that
shows what the step states, by its role and its visible name (for a capture,
inside a named container or by the fixed part of its name, never by the value
it reads). At replay, a check or capture that still matches
the root wrapper — the page's `<body>` group, the iOS app node — raises, named
or not, and so does a presence check or a capture on unnamed groups under a
container that is that wrapper; a page whose body holds only text is its own
content, read by a locator that names it. On the web, a `navigate` to anything
but a relative path, an http(s) address or `about:blank` is refused before it
is played: `file:` would show a local file to the model. Under a base URL that
is not http(s), such as a build opened from disk, the web driver replays only
a path under the directory of the entry. These validators are the loader's own: a file that
generation would refuse is refused when it loads (see
[Loading a resolution](#loading-a-resolution)).

**A verification-only step gets no actions; a step with an intent gets at least
one.** For a step with no intent on the platform being resolved, phase A is
skipped: the model is only asked for captures and assertions on the current
screen, and a proposal carrying actions is refused. For a step with an intent,
an empty `actions` list is refused. A step that has no intent there and nothing
to verify fails without a model call. The prompt mentions it; the code enforces
it.

**`{{env.NAME}}` is refused unless the scenario names NAME, as a whole
word.** Replay substitutes a template in two places only. A value a gesture
types into the application — a `fill` value, a `select` option — must be named
by the step's own intent on the platform resolved. An assertion's value or
locator, a capture's locator, may be named by any text of the scenario, which
keeps what QAI 0.6.0 writes: after "sign in with QAI_EMAIL", a later step may
assert `{{env.QAI_EMAIL}}` in the header, where the model sees `[secret]`; an
assertion or a capture compares the value inside the engine and never sends
it. A capture's bounds and an `allow` fragment are literals, matched braces
included, but the rule judges every string of an assertion or a capture, so a
template there needs a name too. Anywhere else — a gesture's target, a
`navigate` address, a dialog's prompt text, a key, a file path — a template is
passed on literally, braces included, and the rule does not judge it.
"QAI_API_KEY" does not name `API_KEY`.
`qai check` and `qai run` apply the same rule to the file.

The model readily generalises the secrets rule to any value it has to type: "fill in the
address with the client-fr data set" came back as `{{env.QAI_USER}}`. The noisy
case — the variable does not exist — fails on its own. The silent case is the
dangerous one: if CI does define `QAI_USER` for the login journey, the login is
typed into the address field with no error, and because the value comes from
the environment the registry masks it as `[secret]` in every report. Wrong value,
and invisible to whoever reviews it.

## Loading a resolution

`qai run`, `qai check` and `loadResolution`/`parseResolution` validate every
file before anything is replayed, with the validators generation applies to the
model. A file is refused whole, with every problem listed by step and field, and
the command exits 1. Refused:

- an unknown gesture, check or locator key, and any field a gesture, check,
  capture or locator does not take — ignored, `"kind": "clik"` played nothing
  and `{ "rol": "listitem" }` matched every node, so both replayed green;
- a locator without a role or a non-empty name anywhere in its `within` chain,
  a check or capture locator that can match the root of the screen, a presence
  check or capture on unnamed groups only, a `within` chain deeper than 32
  levels;
- `countAtLeast` with anything but an integer of at least 1, an `allow`
  fragment every entry holds, a `urlContains` that is blank or only a piece of
  the scheme, a blank `textContains`, a `value` on `visible` or `absent`;
- on the web, a `navigate` whose scheme is not http or https (`about:blank`
  aside); a path relative to the base URL is accepted, an http(s) address on
  another origin too;
- `__proto__` as a step id, a capture name or an assertion key;
- a step or top-level key the format does not have, a non-list `actions`, a
  field of the wrong type.

Each message names the file, the step, the field and the fix:

```
journeys/.qai/resolutions/search.web.json: invalid resolution, 2 problem(s) — correct each field below, or re-run "qai resolve" to regenerate the file:
  • step "s1": actions[0]: unknown gesture "clik" (known: navigate, click, fill, select, press, scrollTo, hover, swipe, upload, expectDialog)
  • step "s1": assertions["the list holds an item"]: target has an unknown key "rol": a locator only takes role, name, nth, within
```

`qai check` reports it with the other inconsistencies and goes on with the next
journey. Then, with the scenario at hand, `qai check` reports a `{{env.NAME}}`
the scenario does not name where replay reads it (see above). An assertion the
scenario no longer holds is not judged: replay never reads it.

`qai run` plays no journey at all while one file of the suite is refused or
inconsistent: it lists the problems and exits 1 before the first gesture. Run
`qai check` before upgrading QAI in CI, and fix or regenerate what it lists.

### Files written by earlier versions

Files QAI 0.5.x and 0.6.0 write load and replay, except these shapes, which
those versions could write. The first five are refused at load, the two
`{{env.NAME}}` cases by `qai check` and `qai run`, and the last one only when
its step is replayed:

- a locator with neither a role nor a non-empty name (`{}`, `{ "nth": 5 }`),
  or a check or capture locator that can match the root of the screen: either
  matched the page itself, so `visible` and `countAtLeast 1` held on any
  screen. A `textContains` on such a locator could still prove something (a
  group's name contains the text): it is refused all the same. Regenerate with
  `qai resolve`;
- a `visible`, `absent` or `countAtLeast` check, or a capture, whose locator
  holds only unnamed groups (`{ "role": "group", "nth": 1 }`, `{ "role":
  "group", "within": { "role": "group" } }`): it designates a layout wrapper
  that an error page has too, and says nothing about the step. Regenerate with
  `qai resolve`;
- on the web, a `navigate` to `file:`, `data:` or another scheme than http(s):
  it never reached the application under test. Regenerate with `qai resolve`;
- an `allow` fragment on `noFailedRequests` or `noConsoleErrors` that every
  entry holds — blank, or for `noFailedRequests` a piece of the scheme such as
  `/`, `http` or `https://` —: it tolerated every failure, so the check could
  not fail. Remove the fragment, or name the path it tolerates;
- a `urlContains` that every address holds (`/`, `:`, `http`, `https://`,
  blank), or a `textContains` whose value is blank: true on any screen.
  Regenerate with `qai resolve`;
- a typed `{{env.NAME}}` whose NAME the step's intent contains only inside a
  longer word (`QAI_API_KEY` for `API_KEY`): the wrong variable was typed.
  Name the variable in the step's `do:`;
- an `{{env.NAME}}` that no text of the scenario names, in an assertion or a
  capture (0.6.0 checked only `fill` values and `select` options). The model
  only learns a name from the scenario, so such a template is a guess that the
  CI happened to define. Name the variable in the scenario — a step's `do:` or
  a capture description keeps the cache, since the cache is keyed by step id
  and expectation text; an expectation text keys its assertion, so rewording
  it needs `qai resolve`;
- a check or capture that matches the root wrapper of the screen by its name
  (on iOS, the app node: `{ "role": "group", "name": "<App>" }`), a
  `visible`, `absent` or `countAtLeast` check or a capture on unnamed groups
  under it (`{ "role": "group", "within": { "name": "<App>" } }`, the
  window), or an unnamed locator matching a page whose body holds only text
  (`{ "role": "text" }`, which reads whatever text such a page shows). Only
  the screen tells, so the file loads and passes `qai check`, then the step
  fails at replay. Regenerate with `qai resolve`.

`qai run` plays nothing while one of the first seven is in the suite (see
above): run `qai check` first.

One reading changed without refusing anything: `countAtLeast` counts only the
matches that show something ([engine.md](engine.md#what-a-count-counts)), where
0.5.x and 0.6.0 counted every match. A file those versions wrote loads as
before, and a count in it that held only by an empty element (no name or a
name nobody sees, no value, nothing named inside, or a hidden leaf) now fails
at replay, with the number of matches left out in its reason. The file's format version did not
rise: nothing it stores changed, and the new reading never counts more than
the old one. Read by 0.6.0 or earlier, a file written now has its counts
judged the old way.

Older files, such as those QAI 0.3.x wrote (its generation checked only gesture
kinds), can be refused for any shape above or for a stray key (a `fallback`
inside an assertion target): regenerate them with `qai resolve`.

## The output file

Serialized with a fixed key order: its diff is what a developer reads when a
repair is proposed. An unstable order would make that diff unreadable and ruin
the trust argument.

Nothing is written if any step fails: a partial resolution would produce greens
that prove nothing.

The file carries a format `version` (up to 4). It went up when the observation
changed (v2; the observation now has its own field, below), and goes up when
the meaning of a stored field changes (v3: relative `urlEquals` values resolved
against the base, empty `actions` for verification-only steps) or when a field
appears that an older QAI must not ignore (v4: `after` and `before` on a
capture). An optional field an older QAI can safely ignore, such as
`observation`, does not raise it. A file is written with the lowest version its
content needs, so a heal does not make it unreadable for a teammate on an older
QAI. A QAI older than the file refuses it.

The file also records the `observation` it was written under: what the screen
tree shows, and under which names. It is not a format version — nothing stored
changes meaning — so a QAI that ignores the field still reads the file: 0.5.x
reads files written today. Observation 5 changed
[visibility](driver.md#what-visible-means). `qai check` and `qai run` warn about
a file observed under an older version, or written before the field existed
(0.5.x and earlier): a `visible` check on something the user cannot see turns
red, which is the fix; regenerate with `qai resolve` if one turns red where the
screen is right. A file that replays green can be kept as is: the next resolve,
or a heal after which every step replays green, records observation 5; a heal
in a journey that ends red writes nothing, so the file keeps the observation
it had, and the warning. A file observed by a newer QAI is read, and reported.
Library code compares `OBSERVATION_VERSION` with `observedUnder(resolution)`,
never with `version`.

`qai resolve --strict` writes nothing when a warning remains, and exits 1.
Without it, warnings are printed and the file is written. It turns every warning
of this page into a stop, including a label that really holds a number, so it
suits a pipeline that resolves unattended better than a first draft. A note (a
rewrite, a capture located by position only) never stops it. It is a flag only:
`strict` in `qai.config.json` speaks of replay (repairs, and `absent` checks
over unobserved zones).

### Visibility under observation 5

What the model is shown and what `visible`, `absent` and `resolve()` read
follow [what `visible` means](driver.md#what-visible-means). QAI 0.5.0 judged
each element on its own box. Observation 5 corrects that judgment by three
rules, each applied only where the path between the element and what decides
it is plain for that rule — an allowlist of CSS that cannot move content out of
an ancestor, clip it or hide it in a way QAI does not read:

- an empty box that clips on its empty axis (a collapsed accordion) hides its
  descendants, through a plain path only, and not while it or its parent has
  an animation or a transition under way (a delayed entrance by `max-height`
  or a grid track);
- an element with `opacity:0` is hidden whatever it holds, and so are its
  descendants when it is at rest wholly inside the viewport and inside what
  its ancestors' `overflow` boxes show — its top in the upper three quarters
  unless `fixed`, no animation or transition of its own under way, no
  `:hover`, `:focus`, `:focus-within`, `:focus-visible` or `:active` rule
  that may lift its opacity, and never the root or `body` —, through anything
  but the top layer (a modal, a
  popover, a fullscreen element, or one of them during its exit transition)
  and a ruby annotation, and never into SVG content, which keeps 0.5.0's
  verdict; content Chromium skips (`content-visibility:hidden`, a
  closed `<details>`) is hidden, through anything, as `checkVisibility()`
  reports it. `resolve()`, which serves only the targets of actions, does not
  apply a transparent ancestor's opacity: Playwright hovers the target before
  acting, and a script may reveal it then (row actions shown by a class or a
  `data-hovered` attribute set on hover, an inline opacity);
- a wrapper 0.5.0 hid for its empty box or its `visibility:hidden` (a
  `display:contents` element, a container of floats) is shown by a descendant
  that certainly paints by these rules — a background color under its whole
  box, a border with no image, its text, or a descendant that paints in turn —,
  through a plain path only, and only if no `overflow` box clips that
  descendant away, it lies after the page origin, no ancestor in Chromium's flat
  tree has `opacity:0` — at rest in the viewport or not —, and its text is not
  transparent. For `resolve()`, only through `display:contents`: Playwright
  does not act on an empty box, so a link holding only floats stays
  `not-visible`, as in 0.5.0.

Where a rule's path is not plain, QAI keeps 0.5.0's verdict for that rule, true
or false: for the clipping rule, an `absolute`, `fixed` or `sticky` element
under a clipping box, anything under a transformed, filtered, contained,
masked, SVG, `content-visibility:auto` or top-layer element between them, a
clipping box that is itself transformed or contained, a `fieldset`, whose
legend Chromium paints outside its clipping; for opacity, the top layer, a
ruby annotation, SVG content, and what a transparent element holds while a scroll, a delay
an animation or a transition exposes, or a gesture may still reveal it (a
section revealed on scroll, outside what an inner scroll container shows
included, a staggered entrance, a layer revealed on hover or a menu, which
Playwright hovers before clicking), what a transparent root or `body` holds (a
page waiting to show itself: an A/B-testing prehiding or anti-flicker snippet,
a page fade-in), what every
transparent element holds on a page with a style sheet it cannot read (from
another origin without CORS, or an `@import` still loading), a gesture rule
nested in another rule, or a gesture in a `:not()` list or behind an `:is()`
or a `:where()` in one, and what one holds in a shadow root or in slotted
content; for a
wrapper, a path that is not plain from the root down to its content, or content
that paints nothing QAI reads or may paint nothing (an image, a background
image, a form control with neither background color nor border). No rule but
`checkVisibility()` crosses a shadow root: an open one, a closed one, which the
page cannot see and Chromium lists for the driver, or a user-agent root that
places its children (`details`, `select`…). Without that list (a browser other
than Chromium), every element that can carry a shadow root counts as a host, so
nearly everything keeps 0.5.0's verdict. Each of these is
listed in [what `visible` means](driver.md#what-visible-means). Tests check, on
Chromium, that every verdict is either 0.5.0's or what the browser paints —
never one that is both new and wrong — and that every element whose rule has a
non-plain path keeps 0.5.0's verdict.

Known limits, listed there too. On the web, a reveal still to come under an
element already at rest in the viewport — one that waits until it is past three
quarters of the viewport, a staggered entrance driven by script frame by
frame, a reveal a script plays on hover or focus (a `mouseenter` handler),
which no style rule shows, or a reveal a timer plays (a class or an inline
opacity set by script after a delay), which exposes no animation until it
starts — reads as hidden until it comes: `visible` fails,
`absent` passes, and the model is not shown what such a script reveals;
`resolve()` still finds it as an action target, so a click 0.5.0 replayed
through such a hover replays the same. A clipping box whose entrance animates
another ancestor than its parent reads as clipping until it opens. On iOS,
below a zero-frame element inside a clipped one,
a descendant outside what its non-empty ancestors show keeps 0.5.0's verdict.
The closed-root list is asked for again on every look where a verdict differs
from 0.5.0's, even on an unchanged page: 10 to 50 ms per `observe()` on an
ordinary page, a third to a half more than with 0.5.0. A transparent element
with element children at rest in the viewport makes each look read every
style sheet rule for gesture rules: 10 to 15 ms per 5,000 rules. On a page
whose tree, through shadow roots and iframes, is deeper than about 150
levels, Chromium cannot list them: every look falls back to 0.5.0's verdicts nearly everywhere,
and pays the failed list.

## The limits, plainly

The loop is verified end to end against a real application, but with a **fake
model** replaying a known resolution. Proven: the sequencing, the verification,
the error feedback, the output file, and that the generated resolution replays
green. Not proven: the quality of a real model's proposals — that depends on
the model you plug in.

Attempts per step are bounded — 5 by default, `--attempts <n>` — and the spend
cap applies to the whole resolving run.

`qai resolve` prints `(N attempts)` beside every step that needed more than
one. Watch that number: a prompt rule that is degrading shows up as a rising
attempt count well before it shows up as a failure, and the budget would
otherwise absorb it in silence.

## And tier 2

Repairing is this same loop applied to a single target instead of a whole
journey: observe, propose, verify with `resolve()`. That is `ModelHealer` —
see [repairing.md](repairing.md).
