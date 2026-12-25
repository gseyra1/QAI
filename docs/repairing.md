# Self-repair

When a target no longer resolves, `qai run --heal` asks the model to relocate
it, **verifies the proposal against the application**, then, once the journey
has ended healed, rewrites the resolution file. The developer reviews the diff
and merges.

```bash
npm run qai -- run my-journey.qai.yaml \
  --base-url https://preview-42.mon-app.dev \
  --heal --provider ./my-provider.mts --max-cost 1
```

Same loop as resolving, applied to a single target — observe, propose, verify
with `resolve()`, retry on failure.

## The non-negotiable rule, enforced twice

The healer cannot touch assertions. Two independent barriers:

1. **The engine** invokes it only on a *target resolution* failure. A failing
   assertion never triggers it — that is a regression.
2. **Its output schema** exposes only `target` and `note`. Even invoked by
   mistake, it could return nothing else.

A healer allowed to edit assertions would learn to make bugs pass. That is the
only thing separating a testing tool from a lying one.

## Two contexts, two behaviors

| Situation | Repair | On failure |
|---|---|---|
| Target not found, no fallback | mandatory | the step fails |
| Target reached only through its technical fallback | opportunistic | the journey continues, with a warning (the step fails when the healer or its provider [failed](#when-the-healer-or-its-provider-fails)) |

The second case: when semantic targeting dies but the `data-testid` still
holds, the journey works — failing would be crying wolf. But staying silent
would let every locator quietly degrade to a technical id, and **mobile
portability die unnoticed**. So QAI repairs to restore semantic targeting, and
warns when it cannot:

```
⚠ "Ajouter au panier" was only reached through its technical fallback:
  the application's accessibility has degraded and this targeting will
  not survive the mobile port
```

On iOS the run is already on mobile, so the last line reads "this targeting
now rests on a technical identifier alone".

The warning is for a healer that answered and found nothing the application
confirms, for a run without `--heal`, and for a journey whose repair budget is
spent. A healer that could not answer is another matter: see
[When the healer or its provider fails](#when-the-healer-or-its-provider-fails).

## The diff is the whole argument

Repairing a label produces exactly this:

```diff
-          "target": { "primary": { "role": "button", "name": "Commander en tant qu'invité" } }
+          "target": { "primary": { "role": "button", "name": "Continuer sans compte" } }
-      "healedAt": null
+      "healedAt": "2026-08-23T21:12:09.114Z",
+      "healNote": "The guest checkout button label changed from 'Commander en tant qu'invité' to 'Continuer sans compte'."
```

Four lines, reason attached. Not cosmetic: if a one-word repair produced three
hundred lines of diff, nobody would review it, and "repairs are auditable"
would be an empty slogan. The file is therefore printed as compact JSON —
small objects on one line — and a test verifies a repair never exceeds six
diff lines.

Unlike tools that repair silently in their cloud, the full history of
adaptations lives in your repo, reviewable and revertible.

## A repair is written only when the journey ends healed

`qai run --heal` rewrites a resolution file when its journey ends `healed`:
every step went green, some of them with a repair. A journey that ends
`failed` leaves its file untouched, byte for byte, whatever it repaired on the
way:

- the repaired step then fails its own check. The proposal was verified
  against the application, the gesture went through, and the screen it led to
  is not the one the step expects: nothing says the repair found the right
  element;
- a later step fails, on a check or on a repair that could not be made. The
  earlier repair may be right, but the run that would vouch for it is red.

The repair stays in the report, on the step that made it (`healed: …`), and
the report counts it apart:

```
1 repair(s) tried in a journey that failed: not written.
```

The markdown comment says the same, next to the count of the repairs that were
written. The count takes in a repair made in a step that then gave up on a
later gesture, which the report does not list. `--format json` lists the
repairs of a journey in `heals` whatever its status, and JUnit carries the
note of a step that passed with a repair whatever became of the journey:
neither says anything of the file. Read the journey's `status` to know whether
its repairs were written.

A journey that ends red therefore leaves no diff. The rule is per journey, not
per command: in the same run, every journey that ends healed is rewritten,
whether the command exits 0 or 1 (another journey failed, or `--strict`). A
red command can leave rewritten files to commit.

When a regression of the application made the journey fail, fix it and run
again: the repair is tried again then, and written when the journey ends
healed. That has a cost: while the journey stays red, each run with `--heal`
pays the model call of that repair again, and that call counts against
`--max-cost` on every run. Under a tight cap it can take the calls the other
journeys need, whose repairs then fail on the cap run after run: leave the red
journey out of the `--heal` run (`--tags`, or the paths you pass) or raise the
cap until it is fixed.

With `--strict` a journey that ends healed makes the command exit 1, and its
repairs are written all the same: the exit code blocks the merge, the diff is
there to be reviewed.

### A journey that cannot end healed

Running again does not help a journey whose repairs cannot all be made in one
run. A journey is given three repairs, opportunistic ones included (see
[Guardrails](#guardrails); the CLI has no setting for it). One that needs a
fourth, on a target nothing else reaches, stops there and ends failed,
although nothing is wrong in the application:

```
    ✖ s4   confirm the order
          target not found — heal budget exhausted (3)

1 journey(s) failed.
3 repair(s) tried in a journey that failed: not written.
```

Nothing is written, so the next run starts from the same file, makes the same
three repairs, pays for them and stops at the same place. The same holds when
`--max-cost` allows fewer model calls than the journey needs. 0.6.0 wrote the
three repairs from the red run and a second run finished the job; that no
longer happens. Regenerate such a journey with `qai resolve`, or raise the
spend cap when the cap is what stopped it. With the Node API, `runScenario`
and `runSuite` take a `healBudget`.

### From code

`applyHeals(resolution, report.heals)` returns the repaired resolution and
does not look at the report's status: apply it only to a report whose `status`
is `healed`. `formatReport`, `formatSuite` and `formatMarkdown` state the rule
of `qai run` whoever writes the files (`tried in a journey that failed: not
written`): a harness that writes resolutions itself should write only for
`healed` reports, or its report contradicts what it wrote.

## Guardrails

- **A settle, then lookups every 100 ms for up to 2 s** (`resolveTimeoutMs`)
  precede any repair: render flakiness must not cost a model call.
- **An ambiguous target is never retried**, and the lookups stop as soon as
  one turns ambiguous — two matches will not collapse into one over time. It goes straight to repair: the healer receives the
  ambiguity and must resolve it with `within` or `nth`.
- **The budget is bounded** — three repairs per journey by default, plus the
  provider's spend cap. Massive drift is not a stale test; it is an
  application that changed nature. A journey that stops on the budget ends
  failed and writes nothing, so running again does not finish the repair:
  [regenerate it](#a-journey-that-cannot-end-healed).
- **A repair can neither add nor remove a step.** Working around what no
  longer passes is the definition of a false negative.

## When the healer or its provider fails

A repair calls your model provider, and a provider can fail: an outage, a
rate limit, a timeout, the spend cap reached (`--max-cost`). The call is not
tried again. The first error ends the repair, the step that needed it fails,
and the journey ends there **with its report**.

Where the repair was mandatory, `qai run` prints:

```
1 journey(s) — FAILED   4.3 s

  ✖ checkout-guest         FAILED  3.8 s
    ✖ s6   lancer la commande en tant qu'invité
          target not found — could not repair: 503 Service Unavailable

1 journey(s) failed.
```

Where the target is still reached through its technical fallback, the step
fails too, before its gesture:

```
    ✖ s4   ajouter l'article au panier
          "Ajouter au panier" is only reached through its technical fallback — could not repair: 503 Service Unavailable
```

Nothing was learned about that target: the healer did not look and find
nothing, it could not be asked. The warning of the opportunistic case is kept
for a healer that answered. A provider that is down, a revoked key or a spend
cap reached does not turn into a passing run.

The text output lists the steps that failed, were repaired or carry a
warning. The steps that passed before, the ones skipped after, and the
repairs made in the earlier steps of the journey are in the report, which
`--format json` and `--format junit` print whole. The failed step carries
what any failed step carries: its screenshot, and the failed requests and
console errors of the step.

A repair made in an earlier step of the same journey is in the report, and
is not written to the resolution file: the journey ends failed, and
[a repair is written only when the journey ends healed](#a-repair-is-written-only-when-the-journey-ends-healed).
A repair made earlier in the step that fails is not listed in `heals` either:
a step that gives up on a gesture is reported without its repairs.

The error's message is redacted with the secrets of the run, put on one line
and cut to 300 characters: a gateway that answers with an HTML page does not
bury the step's error. The cut never falls inside a `[secret]` mask, which is
kept whole. A message longer than 256 KiB is not shown at all, since it would
have to be redacted whole before it is cut: the reason then gives its length
alone. The redaction knows the values the run read from the environment, not
what a provider's own error text may carry, such as an internal host name.

An error whose message is empty is reported by what it still carries: its
name, its `code`, and the first message found among the errors it holds or
in its cause. Node rejects a refused connection to a host that has two
addresses that way, which reads `could not repair: AggregateError
(ECONNREFUSED): connect ECONNREFUSED ::1:8080`. A message that says
something is printed alone, without its cause. When nothing can be read, the
reason is `the healer failed without a readable message`.

A spend cap reached is not specific to one step. Every later repair of the
command fails the same way, each in its own journey report, and the journeys
that need no repair still replay.

### Exit codes, and what differs from 0.6.0

`qai run` exits 1 in all of these cases, with and without `--strict`, as
0.6.0 did. What 0.6.0 did not keep is the report: the error crossed the
journey, which was listed with that error alone.

| | 0.6.0 | now |
|---|---|---|
| Exit code of `qai run` | 1 | 1 |
| The journey in the report | an error, no steps | failed, with every step |
| A repair made in an earlier step of the same journey | lost with the report, file untouched | reported, file untouched |
| `--format junit` | one test case for the journey, `<failure type="error">` | one test case per step, `<failure type="assertion">` on the failed one |
| Text and markdown | `ERROR`, `execution error` | `FAILED`, `failed` |
| `runScenario` (Node API) | rejects with the provider's error | resolves to a failed report |

With the Node API, a harness that caught `BudgetExceededError`, or any
provider error, around `runScenario` or in `SuiteEntry.error` now reads it in
the failed step's `error`: `… — could not repair: budget exhausted (maxCost)
— 3 calls, cost 1.0200`. It reads it as text only: the error object, and the
`limit` and `spend` of a `BudgetExceededError`, are not carried, so read the
figures from `BudgetedProvider.spend`. Where the repair was mandatory, an
outage and a healer that found nothing share the form `… — could not repair:
<text>`: a harness that retried a job on a provider error has to match the
text. `ModelHealer.heal` called directly still rejects when its provider
fails.

A `Healer` of your own is taken the same way when it throws. It is also
taken that way when it resolves to something that is not a result: nothing
at all, a `healed` that is neither `true` nor `false`, `healed: true` without
a `target` object and a `note` string, `healed: false` without a `reason`
string. The step fails, in both contexts, and such a result is never read as
a repair. 0.6.0 read any truthy `healed` as a repair, and on a target its
fallback still reaches it read a result without one as "found nothing".

## Remaining work

The loop is verified end to end against a real application, with a scripted
model. The quality of a real model's proposals is not measured — it depends
on the model you plug in.
