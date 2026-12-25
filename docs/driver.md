# The driver contract

A driver is the only place in the system that knows which platform it runs on.
Everything above it — replay engine, repair stage, assertion evaluation —
neither knows nor cares whether it drives a browser or an iOS simulator. That
boundary is what makes "one scenario, two platforms" hold.

## Four responsibilities, not five

| Method | Role |
|---|---|
| `observe()` | render the current screen as a normalized tree, plus a capture on demand |
| `resolve()` | translate a cached target into a concrete element, or say precisely why it fails |
| `act()` | execute an action |
| `settle()` | wait for what the last gesture started, then quiet, before observing or declaring a failure |

**Assertion evaluation is deliberately absent.** It lives in the engine,
applied to a `UISnapshot`. If each driver implemented its own assertions, web
and mobile would drift apart on what "the total equals 42" means, and
portability would silently break.

`settle()` belongs in the contract rather than being improvised in the engine:
it is the anti-flakiness filter placed **before** the repair stage. Without it,
every not-yet-rendered element would trigger a model call and pollute the
repair history with timing noise.

### What `settle(timeoutMs)` must guarantee

Once it returns, what the last gesture started has had its effect. It returns
within `timeoutMs` (5000 by default) plus one last look, and **never throws on
the bound**: the engine goes on and lets its checks decide. The engine calls it
after each step's gestures, before retrying a missing target, and once more
before the look that confirms a negative check — so a short bound is a real
bound, never "no limit". The signature is the one of 0.6.0: a driver that
wraps or extends the web driver keeps its guarantees by calling its `settle`.

**On the web**, settled means no request started by the page is in flight
(`request` → `requestfinished` / `requestfailed`), then a quiet window of
150 ms with nothing in flight, started or finished, counted from the call at
the earliest — the request event of a fetch the click fired may still be on its
way. After a new document (a page load, not a same-document route change) the
window is 500 ms, the quiet period `networkidle` demanded: a freshly loaded
application starts its requests from scripts, with gaps a shorter window could
fall into. A document still loading is awaited (`load`). "The page" is the
page under test and every other page of the browser context opened during
the current step, or whose main frame started navigating to a new document
while a gesture of the step that can reach another window ran (any gesture but
`navigate`, `expectDialog` and `scrollTo`: a `window.open` or a link in a click
handler), each for at most 5 s from then. A same-document route change does
not count, nor does a navigation that starts once the gesture returned (a form
submitted into a named window, a `window.open` after an answer: that window
stays an earlier step's tab), nor a reload or redirect a tab starts on its own
outside such a gesture (one that happens to coincide with a click of a later
step does count for that step): a popup or
a new tab a gesture of the step opened is awaited from its navigation request
on, before Chromium even creates its page (it does so
at the first response), and its document must load too. A tab an earlier step
opened is no longer awaited (a page that polls, or never fires `load`, would
hold every later settle to its bound), and neither is a new tab whose
navigation turned into a download (it is left without a document). The web
driver takes a step to begin at the first resolution or gesture after the
engine's `takePendingDialogs()`, which the engine calls at most once per step,
during a replay and during `qai resolve`, once the step's gestures have
settled: a look between
two gestures of one step (a target reached through its fallback, a repair, a
healer) does not end the step, and a step without gestures keeps awaiting the
pages of the step before it, within their 5 s. Requests a service worker makes
are not counted, as up to 0.6.0. Then Playwright's `networkidle` is awaited on
the page under test, within the bound, as every settle did in 0.6.0: it
returns at once on a page that reached it since its document loaded, and
costs the bound on one that never does. Such a page may deliver the outcome
of a gesture through a channel the gesture did not open — an answer pushed
through a long-poll, a status poll that turns to "failed" — so no look comes
earlier than 0.6.0's after the same gesture. Then two animation frames.

- **Not `networkidle` alone.** Up to 0.6.0, `settle` waited for Playwright's
  `networkidle` only, which resolves at once when the page already reached it
  since its last navigation: after a click that starts a fetch, it returned
  before the answer, and an error the answer rendered after the assertions ran
  left `absent` green.
- **Streams are never awaited as requests.** An `eventsource` request never
  finishes; WebSockets are not requests. Known noise (`data:`, `blob:`,
  `favicon.ico`) is ignored as in the observations.
- **A request is awaited at most the bound (5 s at least) from its own
  start.** On a page that reached network idle, a request a gesture left
  hanging holds one settle, then no longer: older than the bound, it is not
  something the last gesture started. On a page that never reached it (a
  long-poll, polling with gaps under 500 ms, a request left hanging since the
  load), every settle costs its bound anyway, as in 0.6.0.
- **Polling that starts later.** Polling started after the page reached
  network idle (on opening a live view, after a login), which `networkidle`
  ignored once reached, now counts: what matters is the gap between the end of
  one request and the start of the next. Polls that leave 150 ms with nothing
  in flight settle between two polls; polls that do not cost the bound on
  every settle. No rule tells such a poll from the request a gesture fired to
  the same address, so none is guessed.

**On iOS**, see [below](#actions): two identical consecutive trees.

## What `resolve()` must distinguish

Its result decides what the repair stage does next:

| Result | Meaning | Next |
|---|---|---|
| `found`, `usedFallback: false` | cache valid | replay, zero cost |
| `found`, `usedFallback: true` | semantic locator failed, fallback worked | works, but the app's accessibility has degraded — report it |
| `no-match` | nothing matches | tier 2: the model relocates |
| `ambiguous` | several legitimate candidates | **do not act** — the cache is under-specified, regenerate it |
| `not-visible` | found but off-screen or hidden | scroll, then retry |

`ambiguous` tempts you to pick the first element. Don't: the day the app adds
a second "Valider" button, a test that "passes" by silently clicking the wrong
one is worse than no test at all. The driver refuses to choose and reports the
match count.

## What `visible` means

`state.visible` is what the user can see once the page is scrolled to it:
**rendered**, even below the fold. `visible` and `absent` checks read it, the
tree shown to the model leaves out every invisible node with its whole
subtree, and `resolve()` answers `not-visible` on it — judging the target of
an action as Playwright acts on it (below).

QAI 0.5.0 judged each element on its own box: visible when the box is not
empty, and its own style is neither `display:none`, `visibility:hidden` nor
`opacity:0`. An empty box alone decides nothing, though:

| Page | Empty box | Its content |
|---|---|---|
| `display:contents` wrapper | yes, no box at all | visible: the wrapper is visible through it |
| container holding only floats | zero height, `overflow:visible` | visible, and so is the container |
| `height:0; overflow-x:clip; overflow-y:visible` | zero height, does not clip vertically | visible |
| collapsed accordion, `height:0; overflow:hidden` | zero height, clips | hidden: the children keep their own box, the ancestor decides |

Since observation 5, three rules correct 0.5.0's judgment, each only where the
path between the element and what decides it is **plain** for that rule.
Everywhere else the element keeps 0.5.0's verdict, true or false. Emulating how
the browser paints every CSS property does not converge; an allowlist does.

- **Hidden by an empty box that clips**: a block, flow-root, list-item,
  inline-block, flex or grid box whose padding box (borders excluded) is empty
  on an axis where `overflow` is `hidden`, `clip`, `auto` or `scroll`, with no
  `overflow-clip-margin`, hides its descendants — when every element from the
  descendant up to that box, both included, is plain. Nothing on such a path
  can carry content out of the box, so the box clips all of it. The root never
  clips, and neither does `body` while the root leaves its own overflow
  `visible`: it is propagated to the viewport. A `fieldset`, which paints its
  legend outside its own clipping, is not such a box. Nor is a box while it or
  its parent has an animation or a transition of its own running, pending or
  paused (`getAnimations()`): a delayed entrance by `max-height`, or by the
  parent grid's `grid-template-rows`, may still open it.
- **Hidden by opacity, or skipped**: an HTML element with `opacity:0` is
  hidden, whatever it holds. So are its descendants when it is at rest where
  the user already looks: its whole border box inside the viewport and inside
  the padding box of every ancestor whose `overflow` is not `visible` (an inner
  scroll container), its top edge in the upper three quarters of the
  viewport's height unless it is `fixed` (a scroll does not move it), no
  animation or transition of its own running, pending or paused
  (`getAnimations()`), and no gesture rule that may lift it: no style rule
  under `:hover`, `:focus`, `:focus-within`, `:focus-visible` or `:active`
  that sets `opacity`, an animation, or a custom property, and whose selector,
  that pseudo-class read as always true, matches the element (or, for a custom
  property, which is inherited, the element or an ancestor). Playwright
  hovers its target before clicking it, so a layer revealed on hover (a quick
  view over a product card, `opacity-0 group-hover:opacity-100`, a CSS-only
  menu, the actions of a table row) shows what it holds. Anywhere else a
  scroll, a delay an animation or a transition exposes, or a gesture may
  still reveal it — a section revealed on scroll (AOS, Framer Motion
  `whileInView`, an IntersectionObserver, `animation-timeline: view()`),
  whether below the fold, scrolled past, beside the viewport, too tall to fit
  in it, just entering it or outside what an inner scroll container shows, an
  item a staggered entrance has not reached, a layer a hover or a focus
  reveals —, and its descendants keep 0.5.0's verdict: the user sees them once
  there. The root and `body` are never at rest, whatever their geometry: a
  transparent root or `body` is a page waiting to show itself (an A/B-testing
  prehiding or anti-flicker snippet, such as `body { opacity: 0 !important }`
  or the `.async-hide` class on the root, a page fade-in), and what it holds
  keeps 0.5.0's verdict. Every style sheet of the document is
  read for this, `@media`, `@supports`, `@layer` and `@import` included, and
  the sheets the document adopts. When one cannot be read (from another
  origin without CORS, a font service's included, or an `@import` still
  loading), a gesture rule is nested in another rule or in `@scope`, its
  selector depending on its parent, or a gesture sits in a `:not()` other than
  a lone `:not(:hover)` (a list, `:not(:hover, :focus-within)`, or an `:is()`
  or a `:where()` inside it), no transparent element of the page is at
  rest. Nor is one in a shadow root, or in what a host slots, whose sheets the
  page cannot read. Under an element at rest, the descendants are hidden
  unless the descendant, or an element in between, is in the top layer (a
  modal `<dialog>`, an open popover, the fullscreen element, or one of them
  still painted there during its exit transition, which Chromium reports as
  `overlay: auto`) or is displayed as a ruby annotation (`display: ruby-text`,
  as an `rt` is by default): the top layer escapes its ancestors' opacity, and
  Chromium paints an annotation under a transparent inline ancestor; an `rt`
  displayed otherwise is not. Positioning or transforms do not escape it; SVG
  content keeps 0.5.0's verdict, since what Chromium paints of it there varies
  with the platform.
  `opacity` does not apply to a `display:contents` element, which has no box.
  Content Chromium skips is hidden too, as `checkVisibility()` reports it,
  through any element: under `content-visibility:hidden` where it applies (not
  on a `display:contents` element, an inline box, a table row or an SVG group),
  or in a closed `<details>` unless a style sheet shows its
  `::details-content`.
- **Shown by a descendant**: an element 0.5.0 judged hidden for its empty box
  or its `visibility:hidden` (a `display:contents` wrapper, a container holding
  only floats, a parent whose child sets `visibility:visible` again, bare text
  in a box-less element) is visible when a descendant paints by these rules,
  every element from the root down to that descendant is plain and none of them
  is transparent (an HTML element with a box and `opacity:0`, at rest or not:
  bare text under it is never painted, even where a scroll may still reveal
  it), and the descendant's box (or the text's line) lies, in part at least,
  inside the padding box of every ancestor whose `overflow` is not `visible`
  and after the origin of the page, where a scroll can bring it. A box 0.5.0
  judged visible counts only if its `visibility` is `visible`, no ancestor in
  Chromium's flat tree has a computed `opacity` of 0 (`checkVisibility()`,
  which also counts a `display:contents` ancestor), and it certainly paints: a
  background color that is not transparent, under its whole box
  (`background-clip: border-box`), a visible border with no border image, bare
  text of its own, or a descendant that paints in turn. An image, a background
  or border image, a `video`, a `canvas`, an `iframe` or a form control count
  only by their own background color or border, as a text field drawn with its
  default border does: an image may fail to load or be transparent, and a field
  with neither paints only its value. A shadow or an outline alone does not
  count. Bare text counts only if its `color` and `-webkit-text-fill-color` are
  not transparent. Never through a descendant that kept 0.5.0's verdict, nor
  through content a box clips away, shifted out of it or scrolled out of view.

An element is **plain** when it is an HTML element (not SVG) with `position`
`static` or `relative` (`static` only, on a `display:contents` element; the top
layer is always positioned), no `transform`, `translate`, `rotate`, `scale`,
`perspective` or `transform-style: preserve-3d`, no `filter` or
`backdrop-filter`, `contain: none`, `container-type: normal`,
`will-change: auto`, `offset-path: none`, `content-visibility: visible`, no
`clip-path`, `mask-image` or `-webkit-mask-box-image` (mask border),
`overlay: none`, `zoom: 1`, and clips no empty axis unless it is a clipping box
as above. When unsure, it is not plain.

A shadow root is a boundary. The children of a host — slotted, or the top of
its shadow root — are painted through a tree the walk does not see: nothing
their ancestors decide applies to them, and nothing is shown through them. Only
`checkVisibility()`, native, crosses it. A host is an element with an open
shadow root, an element with a closed one, or an element Chromium renders
through a user-agent shadow root that places its children, whose parts a style
sheet can move or hide (`::details-content`, `::picker(select)`): `details`,
`select`, `optgroup`, `option`, `marquee`, `object`, `embed`.

A closed shadow root, declarative or not, on any element, cannot be seen from
the page. Chromium lists them: whenever a verdict differs from 0.5.0's, the
driver asks it for every closed root of the page over the DevTools protocol
(`DOM.describeNode`), marks in the page each host it has not marked there yet,
and reads the page again if a new host turns up. Knowing one more host can only
bring verdicts back to 0.5.0's, so a read in which every verdict is 0.5.0's
needs no list. Without the list — a browser other
than Chromium, or a protocol error —, every element that can carry a shadow
root counts as a host: a custom element, `article`, `aside`, `blockquote`,
`body`, `div`, `footer`, `h1` to `h6`, `header`, `main`, `nav`, `p`, `section`
and `span`. Since `body` is one, nearly every element then keeps 0.5.0's
verdict.

**Where a rule's path is not plain, QAI keeps 0.5.0's verdict for that rule.**
None of these reads differently from 0.5.0:

- for the clipping rule, an `absolute`, `fixed` or `sticky` element under a
  clipping box, whether the box clips it or not (visible, as in 0.5.0), and
  anything under a transformed, filtered, contained, masked, `clip-path`,
  `content-visibility:auto`, SVG or top-layer element between it and the
  clipping box;
- what a clipping box that is not plain holds: a transformed box (a rotation
  swaps its axes), `contain: paint`, `content-visibility:auto` (on screen or
  far from it), an `overflow-clip-margin`, a `fieldset` (its legend and its
  content alike), a box that it or its parent animates;
- for opacity, a modal, a popover or the fullscreen element under a
  transparent ancestor, and what they hold; a ruby annotation and what it
  holds, under any transparent ancestor (Chromium hides it under a block one);
  whatever a transparent element that is not at rest in the viewport holds
  (below the fold, above it after a scroll, beside it, taller than it, its top
  in the lowest quarter of the viewport unless `fixed`, wholly or partly
  outside what an inner scroll container shows, with an animation or a
  transition of its own under way, or a gesture rule that may lift it: a
  layer revealed on hover, a menu, row actions, suggestions shown on focus), a
  transparent toast inside a `fixed` toaster near the bottom of the viewport
  included; whatever a transparent root or `body` holds, whatever its
  geometry (an A/B-testing prehiding or anti-flicker snippet, a page
  fade-in); what every transparent element of a page holds when one of its
  style sheets cannot be read or is still loading, a gesture rule is nested or
  in `@scope`, or a gesture sits in a `:not()` list or behind an `:is()` or a
  `:where()` in one; and what a transparent element holds in a shadow root or
  in what a host slots;
- for the shown-by-a-descendant rule, a wrapper whose path, from the root to
  the descendant that would show it, is not plain, or whose content a box clips
  away: a container of floats under a transform, a `display:contents` element
  under a positioned one, a button painted by an SVG icon, a wrapper inside a
  popover or a modal, the box-less wrapper of a modal, a wrapper whose content
  is shifted or scrolled out of an `overflow` box or lies before the page
  origin, a wrapper whose content sits under a transparent ancestor, at rest in
  the viewport or not (bare text in a box-less element, or overflowing a
  zero-height block, included), or under a transparent `display:contents` one,
  a wrapper whose content paints nothing QAI reads (an empty box,
  transparent text, a shadow, a pseudo-element) or may paint nothing (an image,
  loaded or not, a background or border image, a form control with neither
  background color nor border, a color clipped to the padding box or the
  text);
- what lies behind a shadow boundary, open or closed: a clipping box or
  `opacity:0` inside or above a shadow root hides nothing across it, a modal,
  a popover, a `fixed` or an `absolute` element inside one stays visible, and a
  host with no box is not shown through what it slots.

On such a path a visible element can sit under an invisible one, as in 0.5.0:
the full tree's render leaves it out with its ancestor, while the pruned tree
the model receives keeps it whenever the invisible wrappers above it are
anonymous and hold only it.

`resolve()` describes one element without walking the page, so it judges its
ancestors first: an element is judged the same way in the full tree and alone.
Elements with `aria-hidden` stay out of the tree, but a wrapper with no box
still counts them when deciding whether it is shown. The tags the tree never
renders (`script`, `style`, `link`…) never count.

**The target of an action.** `resolve()` serves only the targets of actions
(click, hover, fill, select, upload, scroll), and judges them as Playwright
acts on them. Two rules then keep 0.5.0's verdict:

- the opacity rule does not reach a target from a transparent ancestor.
  Playwright hovers its target before acting, and a script may lift the
  ancestor's opacity then: row actions revealed by a class or a data attribute
  set on `mouseenter` or `pointerenter` (AG Grid's `ag-row-hover`, React Aria's
  `data-hovered`, Headless UI's `data-hover`) or by an inline `opacity`
  (Framer Motion's `whileHover`), none of which a style rule shows. A banner a
  timer is about to fade in is acted on as in 0.5.0 too, and so is a button in
  a transparent toast at rest that nothing reveals: Playwright clicks it.
  The target's own `opacity:0`, an empty clipping box and skipped content
  still make it `not-visible`;
- a target 0.5.0 judged hidden for its empty box or its `visibility:hidden` is
  shown by a descendant only through `display:contents`: Playwright acts on a
  box, or through `display:contents`, and waits 30 seconds on anything else (a
  link that holds only floats, a `visibility:hidden` element whose child is
  visible again). `resolve()` answers `not-visible` there, as in 0.5.0, so the
  repair stage can run, although the tree shows the element.

`observe()`, which the checks and the model read, is not affected.

Not covered, as in 0.5.0: content clipped by `clip`, `clip-path`, a `mask` or a
box of 1×1 pixel (the usual "visually hidden" class), content covered by
another element, content scrolled out of an inner scroll container. These read
as visible, and so does the content of a transparent element that lies, even
in part, outside what an inner scroll container shows.

Two costs of the closed-root list, known limits. The list is asked for again on
every look where a verdict differs from 0.5.0's, even if the page has not
changed, and one `display:contents` wrapper, collapsed accordion or container
of floats is enough: measured on ordinary pages of 400 to 1,700 elements with
one such wrapper, each `observe()` takes 10 to 50 ms longer, a third to a half
more than with 0.5.0. And Chromium fails to list the closed roots of a page
whose tree, counted through shadow roots and same-process iframes, is deeper
than about 150 levels (`DOM.describeNode` hits its nesting limit): every look
on such a page then falls back to counting every element that can carry a
shadow root as a host, so nearly every verdict is 0.5.0's again, the collapsed
accordion and the transparent toast at rest included, and pays the failed list
each time. A third cost: when a transparent element that has element children
is at rest in the viewport (its geometry and its animations alone decide
this), every rule of every style sheet of the page is read on each look, for
gesture rules: about 10 ms for 5,000 rules in the collector, 10 to 15 ms for a
whole `observe()`. A transparent element with no element child (the hidden
native input of a styled checkbox, a bare text) never makes it read them.

Wrong under the opacity rule, a known limit: the descendants of a transparent
element at rest in the viewport as above read as hidden even when a reveal is
still to come — one that waits until its element is past three quarters of the
viewport (a GSAP ScrollTrigger `start: "top center"`), a staggered entrance
driven by script frame by frame (GSAP's `stagger`, which writes an inline
`opacity` and exposes no animation), a reveal a script plays on a pointer or
focus event (a `mouseenter` handler that sets a class or an inline `opacity`),
which no style rule shows, or a reveal a timer plays (a class or an inline
`opacity` set by script after a delay: a delayed banner, a promo bar, a
newsletter prompt), which exposes no animation until it starts. Scrolling a
little further, waiting or hovering shows them; until then `visible` fails and
`absent` passes on them, and the tree shown to the model leaves them out, so
generation cannot pick a control only such a script reveals. `resolve()` still
finds them as the target of an action, as above, so a click 0.5.0 replayed
through a script-driven hover replays the same.

Wrong under the clipping rule, a known limit: only the clipping box's own
animations and its parent's are read. A delayed entrance that animates
another ancestor (a grandparent's grid track), or an element in a shadow root
above it, leaves the box clipping: its content reads as hidden until it
opens, as it is at that instant.

## What the web driver does not observe

The walk reads the light DOM of one document: the page under test, the one
opened at launch. Four things stay out of the tree:

- **the content of a shadow root**, open or closed. What a host slots from
  its light children is read, as before; what the shadow root holds of its
  own is not;
- **the content of a frame**: `iframe`, `frame`, and an `object` or `embed`
  with a source, same-origin or not;
- **another page**: a popup or a new tab. The page under test never switches;
  what a new tab shows is not read, even when it comes to the front;
- **content outside `<body>`**: the walk starts at the body, so an element a
  script appends to the document element after it is in no node.

Content inside an `aria-hidden="true"` subtree is not read either, as in the
light DOM: it is not in the accessibility tree.

What the application *does* is observed across the whole context: requests,
console errors, uncaught page errors and native dialogs of the page under
test and of every page of the current step (a popup or a new tab a gesture
of the step opened, even a window that opened and closed within it, or a
named window whose main frame started navigating while a gesture of the step
ran, as a `window.open` or a link in a click handler does) count for the step
during which they happen. A tab an earlier step left open is no longer
listened to, though it stays a zone, even when it reloads or redirects
itself outside a gesture, or when a form submitted into it or a navigation it
starts once an answer came loads it again (its requests, console messages and
dialogs are then not counted, as in 0.6.0): a page that fails on a timer (a
third-party widget retrying, a meta refresh) must not fail later steps that
never touched it, unless its reload happens to start during a click, a fill or
another gesture that can reach it (never during a `navigate`), and its dialogs
are dismissed, as 0.6.0 dismissed every dialog outside the page under test. A step without gestures keeps the pages of the step
before it. Frames were already covered. A
request the browser cancels (`net::ERR_ABORTED`) outside the page under test
is not a failure of the application and is not recorded: a new tab whose
navigation turned into a download, a popup that closed itself with a request
in flight. A response the server refused, or a network error, still is. A
dialog a popup of the step opens consumes the policy `expectDialog` armed.
The requests a service worker makes itself are not counted, and its console
messages reach the page under test and count, both as in 0.6.0, so
`noFailedRequests` and `noConsoleErrors` judge what they judged in 0.6.0
plus what the other pages of the current step did. A network or console entry from another page than
the page under test carries that page's address in `page`.

### Unobserved zones: the contract

A driver that knows what it cannot read says so, so that the engine never
proves `absent` over it. The fields are optional and additive:

```ts
interface ObserveOptions { zones?: boolean }   // the engine asks for zones on this look
interface UINode { unobserved?: string }       // on the anchor: why its content is not read
interface UISnapshot { unobserved?: string[] } // with no anchor: another page, a failed listing
```

- Reasons are **free text**, meant for a person; the engine lists them, never
  parses them.
- Report zones **only when `zones` is asked**. Without it, the tree must be
  exactly the one read without zones: the engine asks for them only on the
  looks of a step holding an `absent` or a `countAtLeast` check, and on every
  look of `qai resolve`, because finding them may cost more than the look
  itself.
- Mark an anchor **only if it could be rendered**. A zone whose anchor is
  provably hidden shows nothing, and marking it would fail strict runs for
  nothing. When in doubt, mark it: refusing beats passing.
- An anchor is kept in the tree with its own `state.visible`, which zones do
  not change. One that is neither visible nor a parent only marks its zone,
  and so does an invisible node whose every child only marks a zone (the
  wrapper an anchor keeps in the tree): no check, capture or `within` matches
  them, so every check matches what it matched without zones. Remove the
  marks and those nodes, and the tree is the one read without zones. One
  check reads the marks themselves: `countAtLeast` counts a matched element
  that is an anchor, or holds one, where the same element read without zones
  may have no name and no content, and is left out
  ([engine.md](engine.md#what-a-count-counts)). That is why a step holding a
  count asks for zones.
- Under `interactiveOnly`, **never prune or flatten a node carrying
  `unobserved`**: `qai resolve` judges zones on the pruned tree when the
  driver gives one, and pruning must not remove a zone. The web driver never
  flattens an anchor, so the pruned trees differ in shape, not in what
  matches.
- A driver that reports nothing behaves exactly as before. The iOS driver
  reports nothing: what it reads is the whole accessibility tree of the
  app.

What the engine does with zones is described in
[the engine](engine.md#what-qai-does-not-observe).

### What the web driver marks

| Zone | Anchor | Reason |
|---|---|---|
| an open shadow root holding content of its own: an element other than a style or a script, text, or the fallback of a slot nothing is assigned to | the host | `open shadow root of x-tag` |
| a closed shadow root, listed through the Chrome DevTools Protocol | the host | `closed shadow root of x-tag` |
| a frame owner whose v0.6.0 verdict is visible, `visibility: visible`, with a non-empty box inside its borders, not wholly before the origin of the page | the owner | `frame content of iframe <address>` |
| another page of the context, still open and holding a document, whenever it was opened (an earlier step, a named window a gesture navigated again) | none | `other page open: <address>` |
| a popup whose navigation request has no page yet | none | `a page is still opening: <address>` |
| an element of the document element other than its head and body, not `display: none` | none | `content outside the body element` |
| the closed shadow roots could not be listed (no DevTools session, a protocol error) | none | `closed shadow roots not enumerable: <reason>` |

A shadow host counts unless `display: none` sits on it or on an ancestor.
Nothing else proves its content hidden: a fixed-position or top-layer element
inside the shadow root escapes a clipping or transparent ancestor, and a
`display: contents` host has no box and still shows its content. A frame
shows its document inside its own box only, so the v0.6.0 verdict of the
owner decides: hidden, transparent, zero-size, collapsed or undisplayed
frames are not zones. An open shadow root that is empty or only slots the
host's children (a `<slot>` and its styles) is not a zone either: everything
it shows is read. A closed shadow root always is, whatever it holds: its
content cannot be read.

An address in a reason is its origin and path: the query and the fragment,
where signed tokens and OAuth codes travel, are left out. A tab stays a zone
as long as it is open: QAI never closes tabs, so after a step opens one, every
later `absent` check warns, or fails under strict mode. A new tab whose
navigation turned into a download holds no document and is no zone.

Listing closed shadow roots walks the whole DOM through Chromium. It is done
on the looks that ask for zones only, as it is otherwise done only when a
visibility verdict needs it.

## Uploading a file

```json
{ "kind": "upload", "target": { … }, "files": ["fixtures/statement.csv"] }
```

The paths are **relative to the scenario file**, and it is the engine that makes
them absolute just before acting — at generation and at replay alike, from the
same base. The resolution file is versioned: writing an absolute path into it
would produce a cache that only replays on the machine that wrote it.

**A path that leaves the scenario directory is refused**, absolute paths and
`..` included, and nothing is sent. Actions are not always written by hand:
they come from a model reading the screen, and a screen is untrusted input. An
upload the engine did not frame would let a scenario hand the application under
test any file on the machine — a private key, a `.env`. The refusal names the
expected directory so it can be corrected.

The target is the `input[type=file]` itself, almost always hidden behind a
styled button. `setInputFiles` accepts it where a click would fail. An input
with no accessible name has nothing to target semantically: the resolution will
go through its technical fallback, and this is the case where that fallback is
legitimate rather than a sign of degradation.

## Native dialogs are declared before the gesture

Playwright **auto-dismisses** `confirm()`, `alert()` and `prompt()` as long as
nobody is listening. A "delete then confirm" journey therefore ran without any
error and without deleting anything: the worst case, a green that proves
nothing.

`expectDialog` arms the answer to the **next** dialog, once only:

```json
[
  { "kind": "expectDialog", "response": "accept" },
  { "kind": "click", "target": { "primary": { "role": "button", "name": "Delete" } } }
]
```

The order is not negotiable. The dialog blocks the page from the click onwards:
there is no instant *after* the gesture where one could still answer.

With no policy armed, the driver dismisses — the previous behaviour, so that
existing resolutions do not change meaning. A dialog from the page under
test or from a page of the current step (a popup or tab one of its gestures
opened, or a named window whose navigation started while one of its gestures
ran; not one a form submitted into it after the click) consumes the armed policy; one
from a tab an earlier step left open is dismissed, as 0.6.0 dismissed every
dialog outside the page under test. A confirmation a popup asks is answered as
one the page asks, and so is one asked once a request the click started has
answered. Once the gestures have returned, an `alert` (which has nothing to
accept or decline) no longer consumes it: an informational alert after a
server's answer must not hide that the confirmation itself disappeared. A
confirmation a timer asks more than the quiet window after the click, with no
request in between, is still answered by the default dismissal. A policy armed
that nobody consumed once the step's gestures have settled becomes a step
**warning**: the click succeeded but the expected
dialog never appeared, which almost always means the confirmation disappeared
from the application.

`expectDialog` exists for dialogs outside the page tree. On iOS an app alert
is in the tree, so it is clicked by label instead; see the iOS section.

## `select` targets the label, not the value

Playwright's `selectOption("std")` matches the option's **value** — a technical
detail the user never sees. An intent-based tool must target what is displayed:
the driver therefore tries the label first ("Standard delivery"), and falls back
to the value if no label matches.

The options are read in one go before choosing, rather than trying and catching
the error: a failed `selectOption` burns a full timeout — thirty seconds per
`select` on resolutions written by value.

The iOS driver applies the same rule to its native picker: what is targeted is
the label read on screen (see `select` below).

## Role mapping

This table decides whether portability is real. QAI's vocabulary is the
intersection of what the three platforms expose natively.

| QAI | Web (ARIA) | iOS (XCUIElementType) | Android |
|---|---|---|---|
| `button` | `button` | `.button` | `Button` |
| `link` | `link` | `.link` | `TextView` + `URLSpan` |
| `text` | text content | `.staticText` | `TextView` |
| `heading` | `heading` | `.staticText` + `header` trait | `AccessibilityHeading` |
| `image` | `img` | `.image`, `.icon` | `ImageView` |
| `textbox` | `textbox` | `.textField`, `.secureTextField`, `.textView` | `EditText` |
| `searchbox` | `searchbox` | `.searchField` | `SearchView` |
| `combobox` | `combobox` | `.pickerWheel` | `Spinner` |
| `checkbox` | `checkbox` | `.checkBox` | `CheckBox` |
| `radio` | `radio` | `.radioButton` | `RadioButton` |
| `switch` | `switch` | `.switch`, `.toggle` | `Switch` |
| `slider` | `slider` | `.slider` | `SeekBar` |
| `list` | `list` | `.table`, `.collectionView` | `RecyclerView` |
| `listitem` | `listitem` | `.cell` | direct child of the list |
| `table` / `row` / `cell` | same | — (a `.table` is a `list`) | `GridView` |
| `tab` / `tablist` | same | `.button` inside `.tabBar` / `.tabBar` | `TabLayout.Tab` |
| `dialog` | `dialog` | `.alert`, `.sheet` (action sheet) | `AlertDialog` |
| `menu` / `menuitem` | same | `.menu` / `.menuItem` | `Menu` / `MenuItem` |
| `progressbar` | `progressbar` | `.progressIndicator`, `.activityIndicator` | `ProgressBar` |
| `alert` | `alert` | — (an `.alert` is modal: `dialog`) | `Toast`, `Snackbar` |
| `group` | `group` | `.other`, and any type not listed | `ViewGroup` |

The accessible name follows the same principle: `aria-label` and accname
computation on the web, `accessibilityLabel` on iOS, `contentDescription` then
`text` on Android. The same scenario finds "Ajouter au panier" on all three.

Two mappings are imperfect: `link` has no native equivalent on mobile, and
`heading` exists on iOS only as a trait on a `staticText`. Not blocking,
because **portability lives in the scenario, not in the locator**: the intent
"open the cart" produces a `link` resolution on the web and a `button`
resolution on iOS, in two separate files. The vocabulary only needs to be
expressible on both sides, not identical.

## The honest mobile limit

Semantic resolution assumes the app under test is properly accessible. On the
web, that failure is visible and fixable. On mobile, an app without
`accessibilityLabel` or `contentDescription` degrades resolution to the
accessibility identifier, then to the vision fallback.

This is the real porting difficulty, and it is as much product as technical:
either help customers label their apps correctly — valuable in itself, as
accessibility regulation tightens — or accept a more expensive vision tier on
mobile. Decide before promising price parity between the two platforms.

## iOS driver — EXPERIMENTAL

`IosDriver` (`src/driver/ios/`) drives an iOS app through an
[Appium](https://appium.io) server running the XCUITest driver, over the W3C
WebDriver protocol. **Status: experimental — not yet validated on a device.**
It was written against the documented protocol and is tested against a fake
Appium server that checks every HTTP call; expect rough edges on a real app.

### Prerequisites

None of these is a QAI dependency — like a browser for the web driver:

- macOS with Xcode and an iOS simulator (or a provisioned device);
- Appium 2 or 3: `npm i -g appium`;
- the XCUITest driver, 4.17 or later: `appium driver install xcuitest`;
- a running server: `appium` (default `http://127.0.0.1:4723`);
- for deep links (`navigate` to a URL, a StateProvider `entry`): iOS 16.4+ and
  Xcode 14.3+, as `mobile: deepLink` requires.

```bash
qai run qa/ --platform ios --app com.example.app --device "iPhone 16"
qai resolve qa/login.qai.yaml --platform ios --app build/Acme.app --provider ./qa/provider.mts
```

Resolutions land in `.qai/resolutions/<id>.ios.json`, next to the web ones. A
resolution written for another platform is refused by `check` and `run`. One
device plays one journey at a time: `--workers` must be 1 (a `workers` value
from `qai.config.json` is brought down to 1). `--headed` is refused.

`qai resolve` on iOS is as experimental as the driver. The model's
instructions follow the platform: `navigate` takes a deep link, or `"."` to
relaunch the app; the location is `"<bundle id>/<navigation bar title>"`; `swipe`
is offered. A relative `navigate`, a `hover` or an `expectDialog` is still
rejected before any gesture and the model retries. So is a `urlContains` that
only names the app (`com.example.app`): every location starts with it, so it
would be true on every screen. A step with no intent on
iOS (verification only) is resolved and replayed with no gesture, as on the web.

A journey with no step for iOS (`platforms: [web]`, or `only: [web]` on every
step) is skipped by `resolve`, `check` and `run`, with a line on stderr; it is
never reported as passed, and a selection left with no journey fails.
`runScenario` and `generateResolution` refuse it, and `runScenario` refuses a
resolution written for another platform, before any gesture.

### Session

`--app` is a bundle id (`appium:bundleId`, app already installed) or a path to
a `.app`, `.ipa` or zipped `.app` (`appium:app`, installed by Appium). Appium
reads that path **on the server host**: a relative path is resolved from the
current directory, and refused when `--appium-url` is not on this machine — pass
an absolute path on the server host, or a URL. After an install, the bundle id
is read from `mobile: activeAppInfo`; SpringBoard in the foreground is refused.
`--device` is a UDID (`appium:udid`) or a device name (`appium:deviceName`).
`--platform-version` sets `appium:platformVersion`. The session uses
`platformName: iOS` and `appium:automationName: XCUITest`.

`--capabilities '<json>'` (or `capabilities` in `qai.config.json`, merged key
by key, the flag winning) adds what QAI cannot guess:

```bash
qai run qa/ --platform ios --app com.example.app --device <udid> \
  --capabilities '{"appium:xcodeOrgId":"TEAMID","appium:xcodeSigningId":"Apple Development","appium:noReset":true}'
```

- a real device needs WebDriverAgent signed: `appium:xcodeOrgId` and
  `appium:xcodeSigningId`, or a preinstalled WDA;
- `appium:noReset` defaults to `false`: the app's data is wiped at every
  session, so a logged-in state must come from a deep-link `entry`;
- `appium:newCommandTimeout` (60 s by default) can end the session while a
  slow model answers during `resolve`.

Keys QAI sets itself are refused rather than overridden — `platformName`,
`automationName`, `app`, `bundleId`, `udid`, `deviceName`, `platformVersion`,
prefixed or not, and inside `appium:options`. `IosDriver` refuses them too
(`IosDriverError`, code `invalid-capabilities`).
`dispose()` deletes the session and never throws on a session already gone.

### What is observed

`GET /session/:id/source` (the XCUITest XML page source) is parsed into the
normalized tree with the role table above, and:

- **name** — the accessibility label; for an empty text field, its
  placeholder; then the `name` attribute (identifier, else label);
- **testId** — the accessibility identifier, when it differs from the label.
  Never on a navigation bar: UIKit gives it the screen title as identifier,
  which is displayed text, not a stable id.
  `fallback.accessibilityId` and `fallback.testId` both target it, and are
  counted like the primary locator: an identifier carried by several elements
  is ambiguous. `fallback.selector` is web-only and ignored;
- **heading** — a `StaticText` (or `Other`) carrying the `Header` trait;
- **state** — `visible` means **rendered**, as on the web: present with a
  non-empty frame, even below the fold, as in 0.5.0, corrected only where the
  source leaves no doubt. XCUITest's own `visible` attribute means on screen; it
  decides whether `scrollTo` must scroll, and two things more. A zero-frame
  element holding a descendant XCUITest reports on screen is rendered (a
  zero-frame SwiftUI container shows its children); a descendant that is only
  rendered, below the fold, proves nothing, since the empty frame might clip
  it. The source carries no `clipsToBounds`, so under an ancestor with an empty
  frame, an element XCUITest reports off screen although a part of its frame of
  non-zero area lies inside what all its non-empty ancestors show is read as
  clipped — a collapsed container — and is not rendered, with its descendants
  XCUITest also reports off screen, as long as every element in between is
  read as clipped too: below a zero-frame element inside the clipped one, a
  descendant outside what its non-empty ancestors show keeps 0.5.0's verdict.
  Only with complete frames (an element missing one keeps 0.5.0's verdict, and
  nothing is inferred below it, at any depth), with no non-empty frame XCUITest
  reports on screen in between (that frame proves the empty one does not clip),
  and never from an overlap of zero area: outside what a non-empty ancestor shows, the element was scrolled or
  moved away, not clipped. A row an inner list scrolled out of its bounds stays
  rendered, and so does text a text view scrolled. A descendant XCUITest
  reports on screen keeps its ancestors rendered. Without the `visible` attribute in the source, the
  0.5.0 judgment applies. Hidden and transparent views need no rule, UIKit
  already leaves them out of the accessibility tree. `enabled`, switch value
  `1`/`0` as `checked`, the `Selected` trait as `selected`;
- **value** — never the value of a `SecureTextField`, as `type=password` on
  the web. A text field whose value equals its placeholder is empty;
- **location** — `<bundle id>/<on-screen navigation bar title>`, or the bundle
  id alone without a navigation bar. iOS has no URL: `urlContains` and
  `urlEquals` compare against this string as written — no base, so a relative
  value is never resolved;
- the keyboard and the status bar are left out: keys are pressed with `press`,
  and the clock would keep the screen from ever settling.

`resolve()` counts matches on the same tree `observe()` returns, so `nth` means
the same element to the model and to the driver.

### Actions

| Action | Protocol |
|---|---|
| `click` | find the node by XPath, then W3C Element Click |
| `fill` | find the node by XPath, then element click, clear, send keys |
| `select` | send the **displayed label** to the `PickerWheel` (XCTest `adjustToPickerWheelValue`) |
| `press` | send `Enter`/`Return`, `Tab`, `Backspace`/`Delete`, `Space` or one character to the active element; `Backspace`/`Delete` send `\u0008\u007F`, the sequence WebDriverAgent itself types to delete |
| `swipe` | `mobile: swipe` with the direction |
| `scrollTo` | `mobile: scrollToElement` on the node when it is off screen, then a re-read: still off screen fails |
| `navigate` | an absolute URL opens as `mobile: deepLink` into the app; `.` and `/` relaunch it (`mobile: terminateApp` + `mobile: launchApp`); any other path — and `host:port` without a scheme — is refused, at `check` time too |
| `hover`, `upload`, `expectDialog` | refused — at planning, from `capabilities` (`hover: false`, `dialogs: false`) |

The XPath is the node's position in the source **plus its identity**
(`[@name="…"]`, else `[@label="…"]`): WebDriverAgent evaluates it on a fresh
snapshot, so a reloaded list cannot slip another row under the gesture. Nothing
is tapped by coordinates: Element Click lets XCTest compute a reachable point,
scroll to the element and fail if something — the keyboard — covers it.

**Alerts.** An app alert or action sheet (`UIAlertController`) is part of the
app's tree: it is observed as a `dialog`, its text is assertable, and it is
answered by clicking its button by label, in a step of its own. The driver
**never** calls `/alert/accept` or `/alert/dismiss`: WebDriverAgent picks the
button by position (the last button of an alert is "Cancel" when there are
three; a sheet is reported as an alert on iPhone), so no answer chosen blindly
is safe. While an app alert is open, a gesture aimed outside it is refused,
naming the alert. An alert **outside the app** (system permission prompt) is
not in the app's tree: the gesture that raised it, or the next one, fails
naming it — grant permissions before the run.

**`settle()`** polls the page source until two consecutive projected trees are
identical, or the timeout (5 s by default) runs out. iOS exposes no in-flight
requests: a tree that stops changing is the only observable sign of rest.

**`applyState()`** — there are no cookies or local storage to install:
non-empty `cookies` or `storage` are refused with an explicit error. `entry` is
opened as a deep link.

**Network and console** are not observed (no `drainObservations`).
`noFailedRequests` and `noConsoleErrors` therefore **fail** on iOS with "not
observable", are rejected during generation, and active `watchdogs` are refused
by the CLI — they would otherwise pass without having looked.

### First session on a device

Every check below is one the fake Appium server cannot answer. Go through them
once, in order, before trusting a green on iOS.

**Setup**

- [ ] For the deep-link checks below: Xcode 14.3+ and iOS 16.4+ on the device
  or simulator (see Prerequisites).
- [ ] `appium driver list --installed` shows `xcuitest` 4.17 or later.
- [ ] Real device: `--device <UDID>` (`xcrun xctrace list devices`), and
  WebDriverAgent signed through
  `--capabilities '{"appium:xcodeOrgId":"<TEAMID>","appium:xcodeSigningId":"Apple Development"}'`.

**Session start**

- [ ] `appium:noReset` defaults to `false`: the app's data is wiped at every
  session. Keep a signed-in state with `--capabilities '{"appium:noReset":true}'`,
  or open it from a StateProvider deep-link `entry`.
- [ ] With a `.app` path, the run starts in the app: `mobile: activeAppInfo`
  names its bundle id, not SpringBoard.

**Page source.** Open a session by hand and dump the source:

```bash
A=http://127.0.0.1:4723
SID=$(curl -s -X POST $A/session -H 'content-type: application/json' -d '{"capabilities":{"alwaysMatch":{
  "platformName":"iOS","appium:automationName":"XCUITest","appium:noReset":true,
  "appium:bundleId":"com.example.app","appium:udid":"<UDID>"}}}' | node -p 'JSON.parse(require("fs").readFileSync(0)).value.sessionId')
curl -s $A/session/$SID/source | node -p 'JSON.parse(require("fs").readFileSync(0)).value' > screen.xml
grep -c '<XCUIElementType' screen.xml   # node count
```

On real screens covering a navigation bar, a table longer than the screen, a
`SecureTextField`, and at least one SwiftUI view:

- [ ] elements carry `traits`, `placeholderValue` and `visible`;
- [ ] cells below the fold have a non-zero `width` and `height` — QAI reads a
  zero frame with no descendant on screen as not rendered;
- [ ] in a collapsed container (zero height, `clipsToBounds`), the children
  report `visible="false"` — QAI relies on it to hide them; if they report
  `true`, collapsed content reads as visible;
- [ ] the dump looks like `fixtures/ios/*.xml`, which the driver is tested
  against. Any difference is a finding.

**XPath round-trip.** QAI targets an element by
`//XCUIElementTypeApplication[1]/…/<tag>[<rank>][@name="…"]`: each step is the
tag and its rank among same-tag siblings in the source; the last one carries
`name`, else `label`. Build it by hand from the dump:

```bash
time curl -s -X POST $A/session/$SID/elements -H 'content-type: application/json' \
  -d '{"using":"xpath","value":"//XCUIElementTypeApplication[1]/…"}' \
  | node -p 'JSON.parse(require("fs").readFileSync(0)).value.length'
curl -s -X DELETE $A/session/$SID
```

- [ ] a table cell and an alert button each return exactly `1`;
- [ ] note the latency on a screen of more than 300 nodes.

**Gestures.** One small scenario per check, through `qai resolve` then `qai run`:

- [ ] `click` on a button below the fold: XCTest scrolls to it and taps it;
- [ ] `click` on a button under the keyboard: the step fails — no key is typed
  into the focused field;
- [ ] `fill` on a `TextField` and a `SecureTextField`: the value is in the next
  source; the password is in no report (text, JSON, markdown) and the source
  shows it masked;
- [ ] `press` Enter submits the form; Backspace deletes exactly one character;
- [ ] a real `UIAlertController` with three buttons stays in the tree as a
  `dialog`, and each button is clickable by its label;
- [ ] `navigate` to a deep link opens its screen; `navigate` to `.` relaunches
  the app on its first screen.

**Report back** in an [issue](https://github.com/gseyra1/QAI/issues): device
model or simulator, iOS, Xcode, Appium and xcuitest versions; each check passed
or failed, with the error line; the source dumps, personal data removed;
the XPath latency with its node count.

## Writing a new driver

Implement `Driver` from `src/driver/types.ts`, then pass the same test suite
as the web driver: `src/driver/web/PlaywrightWebDriver.test.ts` covers
normalization, geometry, exclusion of hidden nodes, states, resolution,
ambiguity, fallback, observable action, refused capability,
`src/driver/web/PlaywrightWebDriver.settle.test.ts` what `settle` waits for
and that it always ends,
`src/driver/web/PlaywrightWebDriver.observation.test.ts` what is observed
beyond the page under test and what is marked as unobserved, and
`src/driver/web/visibility.test.ts` what [`visible` means](#what-visible-means),
checked against what Chromium paints on the pages of `fixtures/visibility/`.
They are the de facto conformance test of the contract.
