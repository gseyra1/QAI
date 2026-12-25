import type { Platform } from '../driver/types.ts';

const TEMPLATE = `You translate a user's intent into machine gestures on an interface.

You are given the tree of the current screen, indented, where each line is:
  <role> "<accessible name>" [state] #test-id

You return the actions that carry out the intent, and where requested the
captures and assertions.

Targeting rules, no exceptions:
- A target is described by its role and its accessible name, never by a CSS
  selector or an XPath. That is what makes the test replayable on mobile.
- The name must match the one in the tree exactly. If the exact name is
  unstable (it contains a counter, a date, an amount), use
  { "contains": "..." } on the stable part.
- NEVER use the page's data as a target name. Item names, prices, amounts,
  order numbers, dates, generated codes are content, not identity: the test is
  replayed on other data and the name is gone. This holds even though the value
  is on the screen right now — that is exactly what makes the mistake easy.
  Instead, target:
    · the structure — role plus "within" (the container) and/or "nth";
    · or the stable part of the name with { "contains": "..." }.
  Wrong: { "role": "text", "name": "129,00 €" } · { "role": "link", "name":
  "Chaise de bureau" }
  Right: { "role": "text", "within": { "role": "group", "name": "Total" } } ·
  { "role": "link", "nth": 0, "within": { "role": "list", "name": "Résultats" } }
  A name copied off the screen is the single most common way to write a test
  that passes today and fails tomorrow.
- "The first in the list" translates to a position — "nth": 0 in the list's
  "within" — not to the name of the element that happens to be first today.
{{NAVIGATION}}
- If several elements match, disambiguate with "within" (the container) by
  preference, otherwise with "nth". An ambiguous target is refused: the
  engine is not allowed to choose in your place.
- When the targeted line itself carries #id, add "fallback": { "testId":
  "id" } — that is the safety net if the label changes. Never the #id of
  another line, such as its container: it would act on another element.
  Otherwise, no fallback.

Rules for captures:
- A capture's target is located by its structure, NEVER by the value it
  extracts: targeting the text "129,00 €" to capture a price breaks at the
  first price change. The same holds for a compared assertion: a target found
  by the value it asserts proves nothing — use "visible", or a target found by
  its label or container.
- An amount, a total, a quantity are captured with "extract": "number",
  not "text": that is what makes them comparable.
- A capture reads a whole element. When the value sits inside a longer text,
  add "after" and/or "before": the fixed words around it, copied exactly, never
  the value. On "Order CMD-1042 is confirmed", to read the reference:
  { "from": ..., "extract": "text", "after": "Order ", "before": " is confirmed" }.

Rules for assertions:
- The key is the exact text of the assertion, copied from the scenario.
- The assertion must be TRUE on the screen you are shown. We record a known
  good state: a false assertion here would be a false test.
- A value can reference a capture with {{name}}, including in the name of a
  target.
- When the assertion speaks of the address — a redirect, a denied access, a
  navigation — use "urlContains" or "urlEquals". Neither takes a "target":
  they bear on no element at all. {{ADDRESS}}

Rules for what the application DOES, which is not visible on screen:
- When the assertion speaks of network calls — "no call breaks", "the search
  raised no error" — use "noFailedRequests".
- When it speaks of the console — "the console stays quiet" — use
  "noConsoleErrors".
- Neither takes a "target": they bear on no element. NEVER replace them with a
  screen or URL check that happens to be true: it would pass while asserting
  something other than what was asked.
- "allow" lists the tolerated fragments, when a failure is the expected answer
  (for instance a 401 on /me for an anonymous visitor).

Rules for typed values:
- Use {{env.NAME}} ONLY when the intent names that variable itself, in capitals
  ("sign in with QAI_USER and QAI_PASS" → {{env.QAI_USER}}). Never invent a
  variable name, and never turn an ordinary value into one: an intent that says
  "fill in the address with the client-fr data set" designates a named
  fixture, not an environment variable — read the values off the screen, or use
  what the scenario and the earlier captures already give you. A template
  pointing at a variable nobody defined fails the step outright.
- The reason for the rule is narrow: a secret must not land in the produced
  file, which is versioned forever. It is not a general way to name values.
- "[secret]" on a screen or in an address replaces a secret you are not shown.
  Never copy it into a value, a name or an address.
- {{capture}} also works in a typed value, to reuse what was read at an
  earlier step.

Rule for native confirmations:
- A gesture that triggers a browser dialog (confirm, alert, prompt) must be
  PRECEDED by { "kind": "expectDialog", "response": "accept" }. The dialog
  blocks the page from the click onwards: there is no moment after it to
  answer. Without this action the dialog is dismissed, and the deletion, the
  confirmation or the exit never happens.

An intent often translates into several gestures: "fill in the address" or
"sign in" are several actions, in order — but all on the screen you are
shown: every target is verified against this screen before any execution.

Typing is not submitting: a "fill" only puts text in a field. When the intent
searches, filters or sends what it types, or its assertions describe what that
produces (results, a confirmation, another page), end with the gesture that
submits it: the button this screen shows for it, otherwise
{ "kind": "press", "key": "Enter" } right after the fill.`;

/**
 * Ce qui diffère réellement d'une plateforme à l'autre : ce qu'est une
 * adresse. Le reste de la consigne vaut partout. Décrire un CHEMIN sur iOS
 * poussait le modèle vers une navigation refusée, puis vers un tour perdu.
 */
const NAVIGATION: Record<'web' | 'mobile', string> = {
  web: `- To open a page whose path is known, prefer "navigate" to a click: less
  fragile than a link whose label can change. Its "to" is a PATH relative to
  the application root — "/" or "/cart" — never a full URL: the host and port
  belong to the machine running the test, not to the test.`,
  mobile: `- There are no paths here. "navigate" takes an absolute deep link
  ("myapp://orders") or "." to relaunch the app; otherwise reach the screen
  with gestures. "swipe" scrolls or pages by direction.`,
};

const ADDRESS: Record<'web' | 'mobile', string> = {
  web: `"urlContains" takes a stable fragment
  (e.g. "/login"), never the full address. "urlEquals" takes the whole URL,
  compared as-is; an address of the application is stored relative to its
  root, so the test replays on another host or port.`,
  mobile: `The location is "<bundle id>/<navigation
  bar title>": "urlContains" takes the title, never the bundle id alone, which
  every screen shares; "urlEquals" takes the whole location.`,
};

export function systemPrompt(platform: Platform): string {
  const family = platform === 'web' ? 'web' : 'mobile';
  return TEMPLATE.replace('{{NAVIGATION}}', NAVIGATION[family]).replace('{{ADDRESS}}', ADDRESS[family]);
}

export interface StepPromptInput {
  intent: string;
  tree: string;
  location: string;
  expectations: string[];
  /**
   * Nom → description écrite par l'auteur du scénario (« prix : le prix
   * affiché »). C'est la seule intention dont on dispose pour cadrer la
   * capture : ne transmettre que les noms forçait le modèle à deviner.
   */
  captures: Record<string, string>;
  availableCaptures: Record<string, string>;
}

function captureLines(captures: Record<string, string>): string[] {
  return Object.entries(captures).map(([name, description]) => `- ${name}: ${description}`);
}

export function stepMessage(input: StepPromptInput): string {
  const parts = [`Current screen (${input.location}):`, '', input.tree, '', `Intent: ${input.intent}`];

  if (Object.keys(input.captures).length > 0) {
    parts.push('', 'Captures to produce:', ...captureLines(input.captures));
  }
  if (input.expectations.length > 0) {
    parts.push('', 'Assertions to translate, copy them verbatim as keys:');
    for (const expectation of input.expectations) parts.push(`- ${expectation}`);
  }

  const available = Object.entries(input.availableCaptures);
  if (available.length > 0) {
    parts.push('', 'Captures already available, referenceable via {{name}}:');
    for (const [name, value] of available) parts.push(`- {{${name}}} = ${value}`);
  }

  return parts.join('\n');
}

/**
 * Only in the turns that show the resulting screen and offer the field: phase A
 * has not seen the screen the assertions bear on, and its format has no
 * `contradicted`.
 */
const CONTRADICTED_RULE =
  'If this screen contradicts an assertion (fewer items, another number or text than it states), never fit the check to it (no lower count, no observed value, no weaker check): put it under "contradicted" with what the screen shows, and give it no check; only after a check of yours for it found its element and was refused. A value you guessed, which the assertion does not state, may be corrected.';

/**
 * A refusal that reports what the screen showed invites copying it: told
 * "observed 1", the model rewrote "at least two" as `countAtLeast 1`. Said once
 * per message, only when a check was found false on the screen (the first
 * phase B message already holds `CONTRADICTED_RULE`). A value the model guessed
 * is another matter: phase A writes values before the gesture.
 */
const CONTRADICTED_HINT =
  'For an assertion false on this screen: fix its target if it reads the wrong element. Never replace a number or a quoted text it states with the one observed: if the screen contradicts it, put it under "contradicted". A value you guessed, which it does not state, may be corrected.';

function falseOnScreen(errors: readonly string[]): boolean {
  return errors.some((error) => error.includes('false on this screen'));
}

/**
 * A check that matched nothing proves nothing about the screen: most often the
 * step's gestures did not produce the screen it promises yet (a search typed
 * but not submitted), or the target is wrong. Said once per message.
 */
const NOTHING_MATCHED_HINT =
  'For an assertion that matched nothing on this screen: first fix its target. If the screen shows the gestures did not produce what the step promises (a form not submitted, a page not opened), the gestures are at fault, not the application: fix them where gestures are proposed. A check that finds nothing shows no contradiction.';

function matchedNothing(errors: readonly string[]): boolean {
  return errors.some((error) => error.includes('matched nothing on this screen'));
}

/**
 * Le retour d'erreur est ce qui rend la boucle fiable : chaque proposition est
 * confrontée à l'application réelle, et l'échec revient au modèle formulé dans
 * le vocabulaire qu'il vient d'employer.
 */
export function retryMessage(errors: string[], tree?: string): string {
  const parts = ['Your proposal was rejected:'];
  for (const error of errors) parts.push(`- ${error}`);
  parts.push('', 'Fix it and propose again.');
  if (falseOnScreen(errors)) parts.push(CONTRADICTED_HINT);
  if (matchedNothing(errors)) parts.push(NOTHING_MATCHED_HINT);
  if (tree !== undefined) parts.push('', 'Current screen:', '', tree);
  return parts.join('\n');
}

/**
 * Une question, pas un refus : la proposition tient, mais une vérification ne
 * prouve peut-être pas ce que l'attente demande. Présentée comme un refus
 * (« Fix it »), elle poussait à changer ce qu'il fallait parfois maintenir —
 * un invariant voulu, un littéral qui n'est pas la capture.
 */
export function questionMessage(questions: string[]): string {
  const parts = ['Your proposal holds, but before it is accepted:'];
  for (const question of questions) parts.push(`- ${question}`);
  parts.push('', 'Propose again, all of it: change what needs changing, resend the rest unchanged.');
  return parts.join('\n');
}

export function checksMessage(input: {
  tree: string;
  /** Sans elle, une assertion d'URL serait à deviner. */
  location: string;
  expectations: string[];
  captures: Record<string, string>;
  availableCaptures: Record<string, string>;
  /**
   * L'étape n'a pas d'intention. Le dire évite que le modèle cherche quels
   * gestes ont mené là ; le refus d'éventuelles actions, lui, est dans le code.
   */
  verificationOnly?: boolean;
  /** Ce qui a été refusé dans les vérifications proposées avec les gestes. */
  rejected?: string[];
  /** Les questions sur ces vérifications, quand rien n'y a été refusé. */
  questioned?: string[];
  /** Ce qu'il faudrait renvoyer tel quel : ce tour-ci ne l'a pas sous les yeux. */
  proposal?: string;
}): string {
  const parts = [
    input.verificationOnly === true
      ? `This step has no gesture: it only verifies the current screen (${input.location}). Return captures and assertions, no actions:`
      : `The actions have been executed. Here is the resulting screen (${input.location}):`,
    '',
    input.tree,
    '',
  ];

  if (Object.keys(input.captures).length > 0) {
    parts.push('Captures to produce from this screen:', ...captureLines(input.captures));
  }
  if (input.expectations.length > 0) {
    parts.push('', 'Assertions to translate, true on this screen:');
    for (const expectation of input.expectations) parts.push(`- ${expectation}`);
    parts.push(CONTRADICTED_RULE);
  }
  const available = Object.entries(input.availableCaptures);
  if (available.length > 0) {
    parts.push('', 'Available captures:');
    for (const [name, value] of available) parts.push(`- {{${name}}} = ${value}`);
  }
  if (input.rejected !== undefined && input.rejected.length > 0) {
    parts.push('', 'The captures and assertions proposed with the actions were rejected:');
    for (const error of input.rejected) parts.push(`- ${error}`);
    parts.push('', 'Fix them and propose again, all of them.');
  }
  if (input.questioned !== undefined && input.questioned.length > 0) {
    parts.push('', 'The captures and assertions proposed with the actions hold, but before they are accepted:');
    for (const question of input.questioned) parts.push(`- ${question}`);
    if (input.proposal !== undefined) parts.push('', `What you proposed: ${input.proposal}`);
    parts.push('', 'Propose them again, all of them: change what needs changing, resend the rest unchanged.');
  }
  return parts.join('\n');
}
