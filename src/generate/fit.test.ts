import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Action, Capabilities, Driver, Observations, ResolveOutcome, UINode, UISnapshot } from '../driver/types.ts';
import { node } from '../engine/fixtures.ts';
import type { ModelProvider, ModelRequest, ModelResponse } from '../model/types.ts';
import type { Check } from '../resolution/types.ts';
import { parseScenario } from '../scenario/load.ts';
// Checked against the published schema on every call: see conformance.ts.
import { generateResolution } from './conformance.ts';
import { FitWatch, refusalOf } from './fit.ts';
import { retryMessage, systemPrompt } from './prompt.ts';
import { speaksOfObservations } from './proposal.ts';
import { checksProposalSchema, stepProposalSchema } from './schema.ts';

const OPEN = node('button', 'Basket');

/**
 * A blank screen until a gesture is played, then `after`: nothing holds before
 * the gesture, so no "already true before" question is asked here.
 */
class FakeDriver implements Driver {
  readonly platform = 'web' as const;
  readonly capabilities: Capabilities = { hover: true, swipe: false, navigateByUrl: true, deepLink: true, dialogs: true };
  readonly acted: Action[] = [];
  readonly #after: () => UINode;
  /** Present only on a driver that reports network and console activity. */
  drainObservations?: () => Observations;

  constructor(after: UINode | (() => UINode), observable = false) {
    this.#after = typeof after === 'function' ? after : () => after;
    if (observable) this.drainObservations = () => ({ network: [], console: [] });
  }

  async launch(): Promise<void> {}
  async applyState(): Promise<void> {}
  async observe(): Promise<UISnapshot> {
    const blank = this.acted.length === 0;
    return {
      platform: 'web',
      at: new Date().toISOString(),
      location: 'http://app.test/',
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
      root: blank ? node('group', '', [OPEN]) : this.#after(),
    };
  }
  async resolve(): Promise<ResolveOutcome> {
    return { found: true, node: OPEN, usedFallback: false };
  }
  async act(action: Action): Promise<void> {
    this.acted.push(action);
  }
  async settle(): Promise<void> {}
  async dispose(): Promise<void> {}
}

/** Returns the scripted outputs in order, and keeps every request. */
class ScriptedProvider implements ModelProvider {
  readonly name = 'scripted';
  readonly requests: ModelRequest[] = [];
  readonly #outputs: unknown[];
  readonly #onRequest: ((count: number) => void) | undefined;

  constructor(outputs: unknown[], onRequest?: (count: number) => void) {
    this.#outputs = outputs;
    this.#onRequest = onRequest;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    this.#onRequest?.(this.requests.length);
    const output = this.#outputs[this.requests.length - 1];
    assert.ok(output !== undefined, `response ${this.requests.length} not scripted`);
    return { output, usage: { inputTokens: 10, outputTokens: 10 } };
  }
}

const CLICK: Action = { kind: 'click', target: { primary: { role: 'button', name: 'Basket' } } };

function scenarioWith(expectation: string, intent = 'open the basket'): ReturnType<typeof parseScenario> {
  return parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: ${JSON.stringify(intent)}
    expect: ${JSON.stringify(expectation)}
`);
}

function list(name: string, entries: string[]): UINode {
  return node('list', name, entries.map((entry) => node('listitem', entry)));
}

function items(within: string, value: number): Check {
  return { check: 'countAtLeast', target: { role: 'listitem', within: { role: 'list', name: within } }, value };
}

function textOfRequest(request: ModelRequest | undefined): string {
  const part = request?.messages.at(-1)?.content[0];
  return part?.type === 'text' ? part.text : '';
}

/** The page after the gesture: the basket holds one article. */
const ONE = node('group', '', [OPEN, list('Basket', ['Chair'])]);

/** French, with the number in words: nothing in it states a digit. */
const TWO_ARTICLES = 'le panier contient au moins deux articles';

const BADGE = { role: 'text', within: { role: 'group', name: 'Unread' } } as const;

function badge(shown: string): UINode {
  return node('group', '', [OPEN, node('group', 'Unread', [node('text', shown)])]);
}

describe('an expectation fitted to the screen', () => {
  /**
   * "At least two" written on a page showing one. Refused with "observed 1",
   * the model answered countAtLeast 1, accepted with no warning, and green on
   * the broken application forever.
   */
  it('ends as contradicted when a refused count is revised to the observed one, and writes nothing', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'incomplete');
    assert.equal(result.resolution.steps['s1'], undefined);
    const [step] = result.steps;
    assert.equal(step?.status, 'failed');
    assert.equal(step?.contradicted?.length, 1);
    assert.match(step?.contradicted?.[0] ?? '', /^expectation contradicted by the screen: expected "le panier contient au moins deux articles", observed: expected at least 2, observed 1/);
    assert.match(step?.contradicted?.[0] ?? '', /countAtLeast 2 became countAtLeast 1/);
    // No further turn: the step ends on the fit.
    assert.equal(provider.requests.length, 2);
  });

  it('refuses a count an empty placeholder would reach, and ends as contradicted when it is lowered to the shown one', async () => {
    // The driver prunes nothing: the placeholder is in the tree the model reads.
    const placeholder = node('group', '', [OPEN, node('list', 'Basket', [node('listitem', 'Chair'), node('listitem', '')])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(placeholder), provider });

    assert.equal(result.status, 'incomplete');
    assert.equal(result.resolution.steps['s1'], undefined);
    const told = 'expected at least 2, observed 1; 1 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)';
    assert.ok(textOfRequest(provider.requests[1]).includes(`false on this screen: ${told}`), textOfRequest(provider.requests[1]));
    assert.ok((result.steps[0]?.contradicted?.[0] ?? '').includes(`observed: ${told}; then countAtLeast 2 became countAtLeast 1`));
  });

  it('ends as contradicted when a count of two that found nothing is lowered on the list the screen shows', async () => {
    // Phase A guessed the list's name before seeing it: "observed 0".
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Recent purchases', 2) } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: expected at least 2, observed 0/);
  });

  it('ends as contradicted when a refused number is revised to the observed one', async () => {
    const expectation = 'the unread badge shows 5';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '5' } } },
      { assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '3' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('3')), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: expected 5, observed 3/);
  });

  it('keeps a number the expectation states, even after a refusal that found nothing', async () => {
    const expectation = 'the unread badge shows 5';
    const missing = { role: 'text', within: { role: 'group', name: 'Unread count' } } as const;
    for (const revision of [
      { check: 'numberEquals', target: BADGE, value: '3' },
      { check: 'visible', target: BADGE },
    ] as Check[]) {
      const provider = new ScriptedProvider([
        { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: missing, value: '5' } } },
        { assertions: { [expectation]: revision } },
      ]);

      const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('3')), provider });

      assert.equal(result.status, 'incomplete', revision.check);
      assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: no element matches the target/, revision.check);
    }
  });

  it('ends as contradicted when a number that read no digit gives way to a check without a number', async () => {
    // No digit stated: only the digit-less reading makes the first check count.
    const expectation = 'the unread badge shows the count';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '5' } } },
      { assertions: { [expectation]: { check: 'visible', target: BADGE } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('No unread')), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /non-numeric value/);
  });

  it('ends as contradicted when a found number gives way to a check without a number, with no digit stated', async () => {
    const expectation = 'the unread badge shows the total';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '5' } } },
      { assertions: { [expectation]: { check: 'visible', target: BADGE } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('3')), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /numberEquals "5" became visible/);
  });

  it('judges a count written as a short text like a number', async () => {
    const expectation = 'the basket badge shows 2';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'textEquals', target: BADGE, value: '2' } } },
      { assertions: { [expectation]: { check: 'textEquals', target: BADGE, value: '1' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('1')), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /textEquals "2" became textEquals "1"/);
  });

  it('ends as contradicted when a count is lowered past the observed one', async () => {
    const expectation = 'le panier contient au moins trois articles';
    const two = node('group', '', [OPEN, list('Basket', ['Chair', 'Lamp'])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Basket', 3) } },
      { assertions: { [expectation]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(two), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /countAtLeast 3 became countAtLeast 1/);
  });

  /** The intent describes the gesture, and its small numbers are the very values a fit lands on. */
  it('does not take a digit of the intent for a number the expectation states', async () => {
    for (const [expectation, refused, fitted] of [
      ['the basket holds at least two chairs', items('Basket', 2), items('Basket', 1)],
      [
        'the basket badge shows 2',
        { check: 'numberEquals', target: BADGE, value: '2' },
        { check: 'numberEquals', target: BADGE, value: '1' },
      ],
    ] as [string, Check, Check][]) {
      const provider = new ScriptedProvider([
        { actions: [CLICK], assertions: { [expectation]: refused } },
        { assertions: { [expectation]: fitted } },
      ]);
      const after = node('group', '', [OPEN, list('Basket', ['Chair']), node('group', 'Unread', [node('text', '1')])]);

      const result = await generateResolution({
        scenario: scenarioWith(expectation, 'add 1 more chair to the basket'),
        driver: new FakeDriver(after),
        provider,
      });

      assert.equal(result.status, 'incomplete', expectation);
      assert.equal(result.steps[0]?.contradicted?.length, 1, expectation);
    }
  });

  it('ends as contradicted when a text check holds the observed number beside a stated one', async () => {
    const expectation = 'the basket holds at least 2 articles';
    const after = node('group', '', [OPEN, list('Basket', ['Chair']), node('text', 'Showing 1 of 2')]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Basket', 2) } },
      { assertions: { [expectation]: { check: 'textContains', target: { role: 'text', name: { contains: 'Showing' } }, value: 'Showing 1 of 2' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'incomplete');
  });

  it('judges a refused capture the expectation does not name like a literal', async () => {
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: open the basket
    capture:
      total: the unread total in the header
    expect: the header is shown
  - id: s2
    expect: the badge shows 5 unread
`);
    const header = { role: 'text', name: { contains: 'Unread:' } } as const;
    const after = node('group', '', [OPEN, node('text', 'Unread: 5'), node('group', 'Unread', [node('text', '3')])]);
    const provider = new ScriptedProvider([
      {
        actions: [CLICK],
        captures: { total: { from: header, extract: 'number' } },
        assertions: { 'the header is shown': { check: 'visible', target: header } },
      },
      { captures: {}, assertions: { 'the badge shows 5 unread': { check: 'numberEquals', target: BADGE, value: '{{total}}' } } },
      { captures: {}, assertions: { 'the badge shows 5 unread': { check: 'numberEquals', target: BADGE, value: '3' } } },
    ]);

    const result = await generateResolution({ scenario, driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'incomplete');
    assert.equal(result.resolution.steps['s2'], undefined);
    assert.match(result.steps[1]?.contradicted?.[0] ?? '', /observed: expected 5, observed 3/);
  });

  it('ends as contradicted when a count gives way to a weaker check', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { assertions: { [TWO_ARTICLES]: { check: 'visible', target: { role: 'list', name: 'Basket' } } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /countAtLeast 2 became visible/);
  });

  it('ends as contradicted when a count of two that found nothing gives way to a check without a number', async () => {
    const empty = node('group', '', [OPEN, list('Basket', [])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { assertions: { [TWO_ARTICLES]: { check: 'visible', target: { role: 'list', name: 'Basket' } } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(empty), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: expected at least 2, observed 0/);
  });

  it('ends as contradicted when a count stated beside a named capture gives way to a check on the capture alone', async () => {
    const expectation = 'the basket lists 3 items for {{customer}}';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: open the basket
    capture:
      customer: the customer name in the header
    expect: ${JSON.stringify(expectation)}
`);
    const header = { role: 'heading', name: { contains: 'Customer' } } as const;
    const basket = { role: 'list', name: { contains: 'Basket' } } as const;
    const captures = { customer: { from: header, extract: 'text', after: 'Customer ' } };
    const after = node('group', '', [OPEN, node('heading', 'Customer Ada'), node('list', 'Basket of Ada', [node('listitem', 'Chair')])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], captures, assertions: { [expectation]: { check: 'countAtLeast', target: { role: 'listitem', within: basket }, value: 3 } } },
      { captures, assertions: { [expectation]: { check: 'textContains', target: basket, value: '{{customer}}' } } },
    ]);

    const result = await generateResolution({ scenario, driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'incomplete');
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: expected at least 3, observed 1/);
  });

  it('ends as contradicted when a capture of this step, refused as a template, is swapped for the observed literal', async () => {
    const expectation = 'the badge shows {{total}}';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: open the basket
    capture:
      total: the unread total in the header
    expect: ${JSON.stringify(expectation)}
`);
    const header = { role: 'text', name: { contains: 'Unread:' } } as const;
    const captures = { total: { from: header, extract: 'number' } };
    const after = node('group', '', [OPEN, node('text', 'Unread: 5'), node('group', 'Unread', [node('text', '3')])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], captures, assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '{{total}}' } } },
      { captures, assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '3' } } },
    ]);

    const result = await generateResolution({ scenario, driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'incomplete');
    assert.equal(result.resolution.steps['s1'], undefined);
    assert.match(result.steps[0]?.contradicted?.[0] ?? '', /observed: expected 5, observed 3/);
  });

  it('ends as contradicted when a count gives way to a check that keeps only another stated number', async () => {
    for (const [expectation, name] of [
      ['order 1042 lists at least 2 items', 'Order 1042'],
      ['the Week 3 board shows at least two tasks', 'Week 3'],
    ] as [string, string][]) {
      const target = { role: 'listitem', within: { role: 'list', name } } as const;
      const after = node('group', '', [OPEN, list(name, ['Chair'])]);
      const provider = new ScriptedProvider([
        { actions: [CLICK], assertions: { [expectation]: { check: 'countAtLeast', target, value: 2 } } },
        { assertions: { [expectation]: { check: 'visible', target } } },
      ]);

      const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

      assert.equal(result.status, 'incomplete', expectation);
      assert.match(result.steps[0]?.contradicted?.[0] ?? '', /countAtLeast 2 became visible/, expectation);
    }
  });

  it('ends as contradicted when a stated number written among words is replaced by another', async () => {
    const expectation = 'the cart indicator shows 1 item';
    const indicator = { role: 'text', within: { role: 'group', name: 'Cart' } } as const;
    const after = node('group', '', [OPEN, node('group', 'Cart', [node('text', 'Cart 2')])]);
    for (const revision of [
      { check: 'textEquals', target: indicator, value: 'Cart 2' },
      { check: 'textContains', target: indicator, value: '2' },
      { check: 'numberEquals', target: indicator, value: '2' },
    ] as Check[]) {
      const provider = new ScriptedProvider([
        { actions: [CLICK], assertions: { [expectation]: { check: 'textEquals', target: indicator, value: 'Cart 1' } } },
        { assertions: { [expectation]: revision } },
      ]);

      const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

      assert.equal(result.status, 'incomplete', JSON.stringify(revision));
      assert.match(result.steps[0]?.contradicted?.[0] ?? '', /textEquals "Cart 1" became/, JSON.stringify(revision));
    }
  });

  it('lets the model declare an expectation contradicted, and writes nothing', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { contradicted: { [TWO_ARTICLES]: 'one article' } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'incomplete');
    assert.equal(result.resolution.steps['s1'], undefined);
    assert.deepEqual(result.steps[0]?.contradicted, [
      'expectation contradicted by the screen: expected "le panier contient au moins deux articles", observed: "one article" (declared by the model)',
    ]);
    // The turn that shows the resulting screen offers the field, and says when to use it.
    const offered = provider.requests[1]?.responseSchema['properties'] as Record<string, unknown>;
    assert.ok('contradicted' in offered);
    assert.match(textOfRequest(provider.requests[1]), /put it under "contradicted"/);
    assert.equal(provider.requests.length, 2);
  });

  it('refuses a declared contradiction for an assertion the scenario does not hold', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      { contradicted: { 'two articles': 'one' } },
      { contradicted: { [TWO_ARTICLES]: 'one article' } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'incomplete');
    assert.ok(result.steps[0]?.rejections.some((rejection) => /contradicted "two articles" is not an assertion of the scenario/.test(rejection)));
    assert.equal(result.steps[0]?.contradicted?.length, 1);
  });
});

describe('a declared contradiction that is no evidence', () => {
  const TWO_LISTS = node('group', '', [OPEN, list('Recent', ['Chair']), list('Basket', ['Chair', 'Lamp'])]);

  it('is refused, not final, when it says nothing of what the screen shows', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Recent', 2) } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 2) }, contradicted: { [TWO_ARTICLES]: '' } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(TWO_LISTS), provider });

    assert.equal(result.status, 'complete');
    assert.ok(result.steps[0]?.rejections.some((rejection) => /says nothing of what the screen shows/.test(rejection)));
  });

  it('is refused when the screen changed since, and the refused check now holds', async () => {
    // The basket is still filling on the first look after the gesture: one
    // article is found, so the declaration is evidence, but stale.
    let filled = false;
    const provider = new ScriptedProvider(
      [
        { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
        { contradicted: { [TWO_ARTICLES]: 'one article' } },
        { assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
      ],
      (count) => {
        if (count >= 2) filled = true;
      },
    );
    const driver = new FakeDriver(() => node('group', '', [OPEN, list('Basket', filled ? ['Chair', 'Lamp'] : ['Chair'])]));

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver, provider });

    assert.equal(result.status, 'complete');
    assert.equal(result.steps[0]?.contradicted, undefined);
    assert.ok(result.steps[0]?.rejections.some((rejection) => /now holds, the screen changed since/.test(rejection)));
  });
});

describe('a declared contradiction with no check that found its target', () => {
  const RESULTS = 'the result list holds at least one item';
  /** The search ran, but phase A guessed the list's name: its check matched nothing. */
  const SEARCHED = node('group', '', [OPEN, list('Search results', ['Office chair', 'Desk chair'])]);

  /**
   * A real model declared "the screen shows no result list at all" after its
   * own check matched nothing, and the journey ended on a working page.
   */
  it('is refused after a check that matched nothing, and the fixed check completes the step', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [RESULTS]: items('Results', 1) } },
      { contradicted: { [RESULTS]: 'the screen shows no result list at all' } },
      { assertions: { [RESULTS]: items('Search results', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(RESULTS, 'search for office chair'), driver: new FakeDriver(SEARCHED), provider });

    assert.equal(result.status, 'complete');
    assert.equal(result.steps[0]?.contradicted, undefined);
    assert.ok(result.steps[0]?.rejections.some((rejection) => /nothing matched your check \(expected at least 1, observed 0\)/.test(rejection)));
    assert.deepEqual(result.resolution.steps['s1']?.assertions, { [RESULTS]: items('Search results', 1) });
  });

  it('is refused after a number check that found its target but read no number', async () => {
    const expectation = 'the unread badge shows 5';
    const after = node('group', '', [OPEN, node('group', 'Unread', [node('text', 'Reference')]), node('group', 'Count', [node('text', '5')])]);
    const count = { role: 'text', within: { role: 'group', name: 'Count' } } as const;
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '5' } } },
      { contradicted: { [expectation]: 'the badge reads Reference' } },
      { assertions: { [expectation]: { check: 'numberEquals', target: count, value: '5' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'complete');
    assert.ok(result.steps[0]?.rejections.some((rejection) => /nothing matched your check/.test(rejection)));
  });

  it('is refused on a verification-only step before any check was refused', async () => {
    const expectation = 'the basket holds at least 1 article';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: open the basket
    expect: the basket is shown
  - id: s2
    expect: ${JSON.stringify(expectation)}
`);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { 'the basket is shown': { check: 'visible', target: { role: 'list', name: 'Basket' } } } },
      { contradicted: { [expectation]: 'an empty basket' } },
      { assertions: { [expectation]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario, driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'complete');
    assert.ok(result.steps[1]?.rejections.some((rejection) => /no check of yours for it was refused yet/.test(rejection)));
  });
});

/** The retry hint each refusal wording brings: the contradiction one, or the gestures one. */
const CONTRADICTION_HINT = /For an assertion false on this screen: .*Never replace a number/;
const GESTURES_HINT = /For an assertion that matched nothing on this screen: first fix its target\. .*the gestures are at fault, not the application/;

describe('the retry after a refused check', () => {
  /**
   * A check that matched nothing proves nothing about the screen: told it was
   * "false", a real model declared the result list absent on a working page.
   */
  it('words a check that matched nothing apart, and steers its retry to the gestures, not to a contradiction', async () => {
    const expectation = 'the result list holds at least one item';
    const searched = node('group', '', [OPEN, list('Search results', ['Office chair', 'Desk chair'])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Results', 1) } },
      { assertions: { [expectation]: items('Results', 1) } },
      { assertions: { [expectation]: items('Search results', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation, 'search for office chair'), driver: new FakeDriver(searched), provider });

    assert.equal(result.status, 'complete');
    assert.match(result.steps[0]?.rejections[0] ?? '', /matched nothing on this screen: expected at least 1, observed 0/);
    assert.ok(result.steps[0]?.rejections.every((rejection) => !rejection.includes('false on this screen')));
    const retry = textOfRequest(provider.requests[2]);
    assert.match(retry, /matched nothing on this screen: expected at least 1, observed 0/);
    assert.match(retry, GESTURES_HINT);
    assert.doesNotMatch(retry, CONTRADICTION_HINT);
    assert.deepEqual(result.resolution.steps['s1']?.assertions, { [expectation]: items('Search results', 1) });
  });

  it('keeps "false on this screen" and the contradiction hint for a check that found its target', async () => {
    const expectation = 'the basket holds several items';
    const twoLists = node('group', '', [OPEN, list('Recent', ['Chair']), list('Basket', ['Chair', 'Lamp'])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Recent', 5) } },
      { assertions: { [expectation]: items('Recent', 5) } },
      { assertions: { [expectation]: items('Basket', 2) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(twoLists), provider });

    assert.equal(result.status, 'complete');
    const retry = textOfRequest(provider.requests[2]);
    assert.match(retry, /false on this screen: expected at least 5, observed 1/);
    assert.match(retry, CONTRADICTION_HINT);
    assert.doesNotMatch(retry, GESTURES_HINT);
  });

  it('gives each hint only for its own wording, once per message', () => {
    const occurrences = (text: string, pattern: RegExp): number => text.split('\n').filter((line) => pattern.test(line)).length;
    const contradicted = 'assertion "a" false on this screen: expected at least 2, observed 1';
    const nothing = 'assertion "b" matched nothing on this screen: expected at least 1, observed 0';

    const onlyFalse = retryMessage([contradicted, contradicted]);
    assert.equal(occurrences(onlyFalse, CONTRADICTION_HINT), 1);
    assert.equal(occurrences(onlyFalse, GESTURES_HINT), 0);

    const onlyNothing = retryMessage([nothing, nothing]);
    assert.equal(occurrences(onlyNothing, GESTURES_HINT), 1);
    assert.equal(occurrences(onlyNothing, CONTRADICTION_HINT), 0);

    const both = retryMessage([contradicted, nothing]);
    assert.equal(occurrences(both, CONTRADICTION_HINT), 1);
    assert.equal(occurrences(both, GESTURES_HINT), 1);
  });
});

describe('a legitimate revision after a refusal', () => {
  /** Two lists: the model first counts the wrong one. */
  const TWO_LISTS = node('group', '', [OPEN, list('Recent', ['Chair']), list('Basket', ['Chair', 'Lamp'])]);

  it('is accepted when a wrong locator is fixed and the value kept', async () => {
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [TWO_ARTICLES]: items('Recent', 2) } },
      { assertions: { [TWO_ARTICLES]: items('Basket', 2) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(TWO_ARTICLES), driver: new FakeDriver(TWO_LISTS), provider });

    assert.equal(result.status, 'complete');
    assert.equal(result.steps[0]?.contradicted, undefined);
    assert.deepEqual(result.resolution.steps['s1']?.assertions, { [TWO_ARTICLES]: items('Basket', 2) });
  });

  it('is accepted when a stated number that found nothing is kept on the right element', async () => {
    const expectation = 'the unread badge shows 5';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'numberEquals', target: { role: 'text', within: { role: 'group', name: 'Count' } }, value: '5' } } },
      { assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '5' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(badge('5')), provider });

    assert.equal(result.status, 'complete');
  });

  it('is accepted when a count of one that found nothing gives way to a check on the right element', async () => {
    const expectation = 'the basket is shown';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Cart', 1) } },
      { assertions: { [expectation]: { check: 'visible', target: { role: 'list', name: 'Basket' } } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(TWO_LISTS), provider });

    assert.equal(result.status, 'complete');
  });

  it('is accepted when a count that found nothing gives way to a check whose target names the stated number', async () => {
    const expectation = 'the basket shows 2 items';
    const after = node('group', '', [OPEN, node('heading', 'Basket: 2 items')]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Cart', 2) } },
      { assertions: { [expectation]: { check: 'visible', target: { role: 'heading', name: { contains: '2 items' } } } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'complete');
  });

  it('is accepted when the new value is not the observed one', async () => {
    const expectation = 'the basket holds several items';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Recent', 5) } },
      { assertions: { [expectation]: items('Basket', 2) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(TWO_LISTS), provider });

    assert.equal(result.status, 'complete');
    assert.deepEqual(result.resolution.steps['s1']?.assertions, { [expectation]: items('Basket', 2) });
  });

  it('is accepted when the observed value is the one the expectation states in digits', async () => {
    const expectation = 'the basket holds at least 1 article';
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: items('Basket', 2) } },
      { assertions: { [expectation]: items('Basket', 1) } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(ONE), provider });

    assert.equal(result.status, 'complete');
    assert.deepEqual(result.resolution.steps['s1']?.assertions, { [expectation]: items('Basket', 1) });
  });

  /**
   * Phase A writes a text before the gesture, without seeing what it produces:
   * correcting a guessed text the expectation never wrote is ordinary.
   */
  it('is accepted when a guessed text the expectation does not write is corrected, and the retry says so', async () => {
    const expectation = 'a confirmation is shown';
    const message = { role: 'text', within: { role: 'group', name: 'Confirmation' } } as const;
    const after = node('group', '', [OPEN, node('group', 'Confirmation', [node('text', 'Thank you for your order')])]);
    const provider = new ScriptedProvider([
      { actions: [CLICK], assertions: { [expectation]: { check: 'textEquals', target: message, value: 'Order confirmed' } } },
      { assertions: { [expectation]: { check: 'textEquals', target: message, value: 'Thank you for your order' } } },
    ]);

    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'complete');
    // Told never to copy the observed value, a compliant model could not fix its guess.
    assert.match(textOfRequest(provider.requests[1]), /A value you guessed, which the assertion does not state, may be corrected/);
    assert.match(textOfRequest(provider.requests[1]), /put it under "contradicted"/);
  });

  it('is accepted when a capture of this step is fixed and its template kept', async () => {
    const expectation = 'the badge shows {{total}}';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: open the basket
    capture:
      total: the unread total in the header
    expect: ${JSON.stringify(expectation)}
`);
    const after = node('group', '', [OPEN, node('text', 'Unread: 3'), node('text', 'Pages: 5'), node('group', 'Unread', [node('text', '3')])]);
    const provider = new ScriptedProvider([
      {
        actions: [CLICK],
        captures: { total: { from: { role: 'text', name: { contains: 'Pages:' } }, extract: 'number' } },
        assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '{{total}}' } },
      },
      {
        captures: { total: { from: { role: 'text', name: { contains: 'Unread:' } }, extract: 'number' } },
        assertions: { [expectation]: { check: 'numberEquals', target: BADGE, value: '{{total}}' } },
      },
    ]);

    const result = await generateResolution({ scenario, driver: new FakeDriver(after), provider });

    assert.equal(result.status, 'complete');
  });
});

describe('a network or console check', () => {
  async function resolveAs(expectation: string, check: Check): Promise<string[]> {
    const provider = new ScriptedProvider([{ actions: [CLICK], assertions: { [expectation]: check } }]);
    const result = await generateResolution({ scenario: scenarioWith(expectation), driver: new FakeDriver(ONE, true), provider });
    assert.equal(result.status, 'complete');
    return result.steps[0]?.warnings ?? [];
  }

  it('is accepted silently when the expectation speaks of requests or errors', async () => {
    assert.deepEqual(await resolveAs('aucune requête n\'échoue', { check: 'noFailedRequests' }), []);
    assert.deepEqual(await resolveAs('the console shows no error', { check: 'noConsoleErrors' }), []);
  });

  it('is warned about when the expectation speaks of the screen, so --strict writes nothing', async () => {
    for (const expectation of ['the list shows the article', 'no error message is displayed']) {
      const warnings = await resolveAs(expectation, { check: 'noConsoleErrors' });
      assert.equal(warnings.length, 1, expectation);
      assert.match(warnings[0] ?? '', /is written as noConsoleErrors, but it says nothing of requests, errors or the console/);
    }
  });
});

describe('speaksOfObservations', () => {
  it('recognises requests, the network, errors, the console and failures, in English and French', () => {
    for (const text of [
      'no call breaks',
      'the search raised no error',
      'the console stays quiet',
      'no request fails',
      'the page loads without bugs',
      'no JavaScript exception',
      'aucune requête n\'échoue',
      'la recherche ne lève aucune erreur',
      'aucun appel réseau en échec',
      'rien ne casse',
      'l\'API répond',
      'aucune erreur dans la console n\'est affichée',
    ]) {
      assert.equal(speaksOfObservations(text), true, text);
    }
  });

  it('does not take a stem or a word for part of a screen word', () => {
    for (const text of [
      'the cart shows 1 item',
      'la casserole est ajoutée',
      'la page est rapide',
      'le panier affiche 1 article',
      'le panneau latéral affiche 3 filtres',
      'l\'offre exceptionnelle est affichée',
      'the breakfast menu is listed',
      'the price breakdown lists the shipping fee',
      'the call-to-action button is visible',
      'the footer links to our social networks',
      'les liens vers les réseaux sociaux sont affichés',
      'the page links to https://example.com/help',
    ]) {
      assert.equal(speaksOfObservations(text), false, text);
    }
  });

  it('takes an error shown on the screen for the screen, not the console', () => {
    for (const text of ['no error message is displayed', 'aucun message d\'erreur n\'est affiché', 'the error banner is not shown']) {
      assert.equal(speaksOfObservations(text), false, text);
    }
  });
});

describe('FitWatch', () => {
  const stated = (expectation: string, bag: Record<string, string> = {}) => ({ expectation, bag });
  const target = { role: 'listitem' } as const;
  const count = (value: number): Check => ({ check: 'countAtLeast', target, value });

  it('ignores a refusal that found no element, when nothing is stated or counted', () => {
    const watch = new FitWatch();
    watch.record('k', { check: count(1), reason: 'expected at least 1, observed 0', found: false });
    assert.equal(watch.fit('k', { check: 'visible', target }, stated('k')), null);
  });

  it('counts a template by the numbers it reads', () => {
    const watch = new FitWatch();
    const key = 'the basket lists 2 items for {{customer}}';
    watch.record(key, { check: count(2), reason: 'expected at least 2, observed 1', observed: 1, found: true });
    const bag = { customer: 'Ada' };
    assert.notEqual(watch.fit(key, { check: 'textContains', target, value: '{{customer}}' }, stated(key, bag)), null);
    assert.equal(watch.fit(key, { check: 'textContains', target, value: '{{customer}}: 2 items' }, stated(key, bag)), null);
  });

  it('accepts a number taken from a capture the expectation names, or a template naming it', () => {
    const watch = new FitWatch();
    const key = 'has {{n}} items';
    watch.record(key, { check: count(2), reason: 'expected at least 2, observed 1', observed: 1, found: true });
    assert.equal(watch.fit(key, count(1), stated(key, { n: '1' })), null);
    assert.notEqual(watch.fit(key, count(1), stated(key, { n: '4' })), null);
    const templated: Check = { check: 'numberEquals', target, value: '{{n}}' };
    assert.equal(watch.fit(key, templated, stated(key, { n: '1' })), null);
  });

  it('does not let a numeric capture of the container keep a refused count', () => {
    const watch = new FitWatch();
    const key = 'the order {{ref}} lists at least 2 items';
    watch.record(key, { check: count(2), reason: 'expected at least 2, observed 1', observed: 1, found: true });
    const bag = { ref: '1042' };
    assert.notEqual(watch.fit(key, { check: 'textContains', target, value: '{{ref}}' }, stated(key, bag)), null);
    assert.notEqual(watch.fit(key, { check: 'visible', target: { role: 'listitem', within: { role: 'list', name: '{{ref}}' } } }, stated(key, bag)), null);
  });

  it('judges a number written among words only against another number', () => {
    const watch = new FitWatch();
    const key = 'the basket badge shows 2 items';
    watch.record(key, { check: { check: 'textContains', target, value: '2 items' }, reason: '"2 items" not found in "1 item"', found: true });
    assert.notEqual(watch.fit(key, { check: 'textContains', target, value: '1 item' }, stated(key)), null);
    assert.equal(watch.fit(key, { check: 'textContains', target, value: '2 articles' }, stated(key)), null);
    // Not stated: a guessed text, corrected.
    const total = 'the total is shown';
    watch.record(total, { check: { check: 'textContains', target, value: 'Total: 130' }, reason: '"Total: 130" not found in "Total: 129"', found: true });
    assert.equal(watch.fit(total, { check: 'textContains', target, value: 'Total: 129' }, stated(total)), null);
  });

  it('judges each key on its own refusals', () => {
    const watch = new FitWatch();
    watch.record('a', { check: count(2), reason: 'r', observed: 1, found: true });
    assert.equal(watch.fit('b', count(1), stated('b')), null);
  });

  it('accepts a weaker check that still writes the stated number, and no observed one', () => {
    const watch = new FitWatch();
    const key = 'the basket holds 2 items';
    watch.record(key, { check: count(2), reason: 'expected at least 2, observed 1', observed: 1, found: true });
    assert.equal(watch.fit(key, { check: 'textContains', target, value: '2 items' }, stated(key)), null);
    assert.notEqual(watch.fit(key, { check: 'textContains', target, value: '1 of 2 items' }, stated(key)), null);
  });

  it('skips a refused capture only when the expectation names it and an earlier step read it', () => {
    const key = 'the badge shows {{n}}';
    const refusal = { check: { check: 'numberEquals', target, value: '{{n}}' } as Check, reason: 'expected 5, observed 3', observed: 3, found: true };
    const earlier = new FitWatch();
    earlier.record(key, refusal);
    assert.equal(earlier.refused(key).length, 0);
    const own = new FitWatch(['n']);
    own.record(key, refusal);
    assert.equal(own.refused(key).length, 1);
    assert.notEqual(own.fit(key, { check: 'numberEquals', target, value: '3' }, stated(key, { n: '5' })), null);
    assert.equal(own.fit(key, { check: 'numberEquals', target, value: '{{n}}' }, stated(key, { n: '3' })), null);
    const other = new FitWatch();
    other.record('the badge shows the total', { check: { check: 'numberEquals', target, value: '{{n}}' }, reason: 'expected 5, observed 3', observed: 3, found: true });
    assert.notEqual(other.fit('the badge shows the total', { check: 'numberEquals', target, value: '3' }, stated('the badge shows the total', { n: '5' })), null);
  });

  it('does not read a digit glued to a word as a stated number', () => {
    const watch = new FitWatch();
    const key = 'the inbox of user1 holds at least two items';
    watch.record(key, { check: count(2), reason: 'expected at least 2, observed 1', observed: 1, found: true });
    assert.notEqual(watch.fit(key, count(1), stated(key)), null);
  });

  it('a refused count reports the number of shown elements', () => {
    // A third-party driver's tree: nothing prunes the leaf without a name.
    const basket = (...entries: UINode[]): UINode => node('group', '', [node('list', 'Basket', entries)]);
    const never = (): boolean => false;
    const reason = 'expected at least 3, observed 1; 1 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)';

    const refusal = refusalOf(items('Basket', 3), reason, basket(node('listitem', 'Chair'), node('listitem', '')), {}, never);
    assert.deepEqual(refusal, { check: items('Basket', 3), reason, observed: 1, found: true });

    // Judged on the number the model read: 1 is the observed one, 2 is not.
    const watch = new FitWatch();
    const key = 'le panier contient au moins trois articles';
    watch.record(key, refusal);
    assert.notEqual(watch.fit(key, items('Basket', 1), stated(key)), null);
    assert.equal(watch.fit(key, items('Basket', 2), stated(key)), null);

    // Elements that all show nothing: the count found nothing.
    const hollow = refusalOf(items('Basket', 2), 'r', basket(node('listitem', ''), node('listitem', '', [node('image', '')])), {}, never);
    assert.deepEqual(hollow, { check: items('Basket', 2), reason: 'r', found: false });
  });

  it('keeps the phase A schema and the system prompt free of the contradicted field', () => {
    assert.equal('contradicted' in (stepProposalSchema('web')['properties'] as object), false);
    assert.equal('contradicted' in (checksProposalSchema('web')['properties'] as object), true);
    assert.equal(systemPrompt('web').includes('contradicted'), false);
  });
});
