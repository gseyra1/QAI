# A journey's starting state

A scenario does not build its context with clicks: it **declares** it.

```yaml
given:
  state: client-connecte
  fixtures: [catalogue-standard]
```

Logging in through the form at the start of every journey would be slow, fragile, and would test the login page fifty times instead of the journey itself.

## You provide the translation

QAI knows nothing about your authentication or test data. You implement `StateProvider` — one method — and QAI installs the result in the browser before the first step.

```ts
export default {
  async prepare(request: StateRequest): Promise<PreparedState> {
    if (request.given.state === 'client-connecte') {
      const { token } = await creerSessionDeTest(request.baseUrl);
      return { cookies: [{ name: 'session', value: token }] };
    }
    return {};
  },
} satisfies StateProvider;
```

```bash
npm run qai -- run qa/ --base-url $URL --states ./qa/states.mts
```

Start from [examples/states-example.ts](../examples/states-example.ts).

The module is loaded as **ESM**: name it `.mts` or `.mjs`, or set
`"type": "module"` in its `package.json`. A `.ts`/`.mts` module needs
Node ≥ 22.18.

## What you can return

| Field | Effect on web | Effect on iOS (experimental) |
|---|---|---|
| `cookies` | set on the browser context | refused when non-empty |
| `cookies[].secure` · `.sameSite` | attributes of the cookie | — |
| `storage` | written to `localStorage`, before and after navigation, on documents of these origins only: the base URL's, the one launch landed on after redirects (http to https, apex to www, but also a sign-in page on another site the base URL redirects to), and the entry's; never a frame or a tab on any other origin | refused when non-empty |
| `entry` | forced entry point | opened as a deep link |

On iOS there is no cookie jar or local storage to write: a session must come
from a deep link your app understands. Refusing beats ignoring — a journey
that believes it is logged in but is not fails far from the cause.

This is why the contract's top level says **prepared state**, not "cookies": the vocabulary must stay expressible on mobile.

## Cross-site sessions

If the app under test and its API are not same-site — a front on `localhost:3000` against a deployed API, the common development case — the session only installs with both attributes:

```ts
return {
  cookies: [{
    name: 'session', value: token,
    domain: '.exemple.com', path: '/',
    secure: true, sameSite: 'None',
  }],
};
```

Omit `sameSite` and the browser defaults the cookie to `Lax`, then refuses to send it on requests to the API. Nothing signals this: the journey starts anonymous and fails several steps later, on an unrelated assertion. A `SameSite=None` cookie must also be `Secure` — a browser requirement.

Both fields are **omitted** from the call when you leave them unset: the browser then applies its own defaults.

## Two rules

**An unknown named state must throw**, not return an empty state. A journey that believes it is logged in but is not fails incomprehensibly six steps later.

**State is reinstalled for every journey.** Each scenario gets a fresh browser, so nothing leaks between them — a test verifies this explicitly.

## Secrets: `{{env.NAME}}`

A prepared state avoids most form logins. But when the form itself is what you want to prove, a password has to be typed — and the resolution file lives in git.

An action's value can therefore reference the environment:

```json
{ "kind": "fill", "target": { … }, "value": "{{env.QAI_PASS}}" }
```

The file holds only the **template**. The value is read from `process.env` at the moment of acting, at replay as at generation, and is never written back into a file. A missing variable stops the step and names it — filling a password field with an empty string would fail further on, on a message that says nothing about the cause.

Anything that comes from `env.` is treated as a secret: failure reports replace it with `[secret]`, including when the message comes from the driver, and a final pass over every assertion reason catches what an individual check forgot to mask. A test report ends up in a CI's logs, which are archived and usually readable by the whole organisation.

At generation time, phrase the intent by naming the variable — "sign in with QAI_USER and QAI_PASS" — and the model emits the template rather than an invented value. This is enforced, not merely advised: a typed `{{env.NAME}}` (a `fill` value or a `select` option) whose NAME the step's intent does not mention, as a whole word, is rejected, because the failure mode is silent (see [resolving.md](resolving.md)). A template in an assertion's value or locator, or in a capture's locator, is compared inside the engine, never sent: any text of the scenario may name it, so "the header shows the signed-in email" may assert `{{env.QAI_USER}}` after the sign-in step. Those are the only places a template is substituted. A capture's bounds and an `allow` fragment are literals, matched braces included; a template there is judged by the same rule all the same. In a gesture's target, a `navigate` address, a dialog's prompt text, a key or a file path it is passed on literally, braces included, and not judged. Wherever it sits, its value is only learned to be masked in reports, never typed, sent or compared. The same rule holds for the file: `qai check` reports a template the scenario does not name there and `qai run` refuses it before playing anything, so an edited resolution cannot make replay type a variable the step does not ask for.

An error your `prepare` throws is the error of a journey that could not start, and every report shows it: text, markdown, JUnit, JSON. `qai resolve` ends on it. It is masked with the values QAI knows at that point: those the journey's steps name ("sign in with QAI_PASS" in an intent, an expectation or a capture; `given` and `title` are not read), every `{{env.NAME}}` of its resolution on replay, and what the journeys picked up before it in the same command learned. An error your states module raises while it loads comes before any journey and is printed as it was thrown. A value your provider reads from the environment on its own, such as the token of your seeding API, is named by no scenario: QAI does not know it, and it appears as it is if your error message carries it. Throw a message that names the state and the cause, not the credentials.

Redaction has limits worth knowing before relying on it — reformatted values, values too short to mask, secrets QAI was never told about: [model.md](model.md).

The same mechanism makes `{{capture}}` usable in a typed value: writing into a field what an earlier step read on screen.

## Fixtures

`given.fixtures` is passed as-is to your `prepare`: answer it with a call to your seeding API. QAI does not manage your test data; it only tells you which data the scenario requests.
