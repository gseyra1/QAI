import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type {
  Action,
  Capabilities,
  Driver,
  Observations,
  Platform,
  ResolvedTarget,
  ResolveOutcome,
  UINode,
  UISnapshot,
} from '../driver/types.ts';
import { ModelHealer } from '../heal/ModelHealer.ts';
import type { ModelProvider } from '../model/types.ts';
import type { Check, Resolution } from '../resolution/types.ts';
import type { Scenario } from '../scenario/types.ts';
import { node } from './fixtures.ts';
import type { HealRequest, HealResult, Healer, ScenarioReport } from './run.ts';
import { runScenario } from './run.ts';

const BUTTON = node('button', 'Ajouter au panier');
const COUNT = node('text', '1');
const PRICE = node('text', '129,00 €');
const TREE = node('group', 'page', [BUTTON, COUNT, PRICE]);

const FOUND: ResolveOutcome = { found: true, node: BUTTON, usedFallback: false };
const MISSING: ResolveOutcome = { found: false, reason: 'no-match', matches: 0 };
const AMBIGUOUS: ResolveOutcome = { found: false, reason: 'ambiguous', matches: 2 };

type Resolver = (target: ResolvedTarget, call: number) => ResolveOutcome;

class FakeDriver implements Driver {
  readonly platform: Platform = 'web';
  readonly capabilities: Capabilities = {
    hover: true,
    swipe: false,
    navigateByUrl: true,
    deepLink: true,
    dialogs: true,
  };

  readonly acted: Action[] = [];
  settleCount = 0;
  resolveCalls = 0;

  readonly #root: UINode;
  readonly #resolver: Resolver;

  constructor(root: UINode, resolver: Resolver = () => FOUND) {
    this.#root = root;
    this.#resolver = resolver;
  }

  async launch(): Promise<void> {}

  async applyState(): Promise<void> {}

  async observe(): Promise<UISnapshot> {
    return {
      platform: 'web',
      at: new Date().toISOString(),
      location: 'http://test/',
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
      root: this.#root,
    };
  }

  async resolve(target: ResolvedTarget): Promise<ResolveOutcome> {
    this.resolveCalls += 1;
    return this.#resolver(target, this.resolveCalls);
  }

  async act(action: Action): Promise<void> {
    this.acted.push(action);
  }

  async settle(): Promise<void> {
    this.settleCount += 1;
  }

  async dispose(): Promise<void> {}
}

/**
 * Pilote dont l'arbre change apres un nombre donne d'observations.
 *
 * Reproduit ce qu'aucun arbre fige ne peut montrer : un ecran dont le rendu se
 * termine APRES le repos reseau — module charge a la demande, animation
 * d'entree, scene 3D.
 */
class TardyDriver extends FakeDriver {
  observeCalls = 0;

  readonly #late: UINode;
  readonly #after: number;

  constructor(early: UINode, late: UINode, after: number) {
    super(early);
    this.#late = late;
    this.#after = after;
  }

  override async observe(): Promise<UISnapshot> {
    this.observeCalls += 1;
    const snapshot = await super.observe();
    return this.observeCalls > this.#after ? { ...snapshot, root: this.#late } : snapshot;
  }
}

/** Pilote dont chaque observation rend l'arbre que `frame` donne pour son rang (1, 2…). */
class SequenceDriver extends FakeDriver {
  observeCalls = 0;

  readonly #frame: (call: number) => UINode;

  constructor(frame: (call: number) => UINode) {
    super(frame(1));
    this.#frame = frame;
  }

  override async observe(): Promise<UISnapshot> {
    this.observeCalls += 1;
    return { ...(await super.observe()), root: this.#frame(this.observeCalls) };
  }
}

class SpyHealer implements Healer {
  readonly calls: HealRequest[] = [];
  readonly #result: HealResult;

  constructor(result: HealResult) {
    this.#result = result;
  }

  async heal(request: HealRequest): Promise<HealResult> {
    this.calls.push(request);
    return this.#result;
  }
}

const CLICK: ResolvedTarget = { primary: { role: 'button', name: 'Ajouter au panier' } };

function scenario(steps: Scenario['steps']): Scenario {
  return { id: 'test', title: 'Scénario de test', steps };
}

function resolution(steps: Resolution['steps']): Resolution {
  return { scenario: 'test', platform: 'web', recordedAt: '2026-07-28T00:00:00Z', steps };
}

describe('runScenario', () => {
  it('déroule un parcours nominal', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'ajouter au panier', expect: 'le panier affiche 1' }]),
      resolution: resolution({
        s1: {
          actions: [{ kind: 'click', target: CLICK }],
          assertions: {
            'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
          },
        },
      }),
    });

    assert.equal(report.status, 'passed');
    assert.equal(report.steps[0]?.status, 'passed');
    assert.equal(driver.acted.length, 1);
  });

  it('n\'appelle JAMAIS le réparateur quand une assertion échoue', async () => {
    const driver = new FakeDriver(TREE);
    const healer = new SpyHealer({ healed: true, target: CLICK, note: 'ne doit pas arriver' });

    const report = await runScenario({
      driver,
      healer,
      scenario: scenario([{ id: 's1', do: 'ajouter au panier', expect: 'le panier affiche 3' }]),
      resolution: resolution({
        s1: {
          actions: [{ kind: 'click', target: CLICK }],
          assertions: {
            'le panier affiche 3': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '3' },
          },
        },
      }),
    });

    assert.equal(healer.calls.length, 0, 'une assertion fausse est une régression, pas un test périmé');
    assert.equal(report.status, 'failed');
    assert.equal(report.healCount, 0);
    assert.match(report.steps[0]?.failures[0]?.reason ?? '', /expected "3", observed "1"/);
  });

  /**
   * Un `scrollTo` vers une cible masquée part en réparation, comme tout geste
   * autre qu'`upload`. Sur le web, laisser passer ferait attendre le délai
   * complet de Playwright pour un élément qui ne s'affichera jamais.
   */
  it('envoie un scrollTo vers une cible masquée à la réparation', async () => {
    const hidden: ResolveOutcome = { found: false, reason: 'not-visible', matches: 1 };
    const driver = new FakeDriver(TREE, () => hidden);
    const healer = new SpyHealer({ healed: false, reason: 'rien à proposer' });

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      scenario: scenario([{ id: 's1', do: 'faire défiler jusqu\'au bouton' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'scrollTo', target: CLICK }] } }),
    });

    assert.equal(report.status, 'failed');
    assert.deepEqual(healer.calls.map((call) => call.outcome), [hidden]);
    assert.equal(driver.acted.length, 0);
  });

  it('réessaie après repos avant d\'engager une réparation', async () => {
    const driver = new FakeDriver(TREE, (_target, call) => (call === 1 ? MISSING : FOUND));
    const healer = new SpyHealer({ healed: false, reason: 'ne doit pas arriver' });

    const report = await runScenario({
      driver,
      healer,
      scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
    });

    assert.equal(driver.resolveCalls, 2);
    assert.equal(healer.calls.length, 0, 'le réessai doit absorber l\'instabilité de rendu');
    assert.equal(report.status, 'passed');
  });

  it('répare une cible durablement introuvable et marque le parcours', async () => {
    const healedTarget: ResolvedTarget = { primary: { role: 'button', name: 'Ajouter' } };
    const driver = new FakeDriver(TREE, () => MISSING);
    const healer = new SpyHealer({ healed: true, target: healedTarget, note: 'libellé raccourci' });

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
    });

    assert.equal(healer.calls.length, 1);
    assert.equal(report.status, 'healed');
    assert.equal(report.healCount, 1);
    assert.equal(report.steps[0]?.healNotes?.[0], 'libellé raccourci');
    assert.deepEqual((driver.acted[0] as { target: ResolvedTarget }).target, healedTarget);
  });

  it('ne réessaie pas une cible ambiguë et refuse de choisir', async () => {
    const driver = new FakeDriver(TREE, () => AMBIGUOUS);
    const healer = new SpyHealer({ healed: false, reason: 'x' });

    const report = await runScenario({
      driver,
      healer,
      scenario: scenario([{ id: 's1', do: 'valider' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
    });

    assert.equal(driver.resolveCalls, 1, 'une ambiguïté ne se stabilise pas avec le temps');
    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /ambiguous target: 2 elements/);
  });

  it('s\'arrête quand le budget de réparation est épuisé', async () => {
    const driver = new FakeDriver(TREE, () => MISSING);
    const healer = new SpyHealer({ healed: true, target: CLICK, note: 'réparé' });

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      healBudget: 1,
      scenario: scenario([
        { id: 's1', do: 'première' },
        { id: 's2', do: 'deuxième' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.equal(healer.calls.length, 1);
    assert.equal(report.steps[0]?.status, 'healed');
    assert.equal(report.steps[1]?.status, 'failed');
    assert.match(report.steps[1]?.error ?? '', /heal budget exhausted/);
  });

  /**
   * A healer calls a model provider and may be written by a third party. When
   * it throws, the repair failed, not the run: the rejection used to cross
   * `runScenario`, and the suite was left with no report for the journey.
   */
  const PAY: ResolvedTarget = { primary: { role: 'button', name: 'Pay' } };

  /** Step 1 passes, step 2 needs a repair its target cannot do without, step 3 would pass. */
  async function repairNeeded(healer: Healer): Promise<{ report: ScenarioReport; driver: FakeDriver }> {
    const driver = new FakeDriver(TREE, (target) => (target === PAY ? MISSING : FOUND));
    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'pay' },
        { id: 's3', do: 'add to the cart again' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: { actions: [{ kind: 'click', target: PAY }] },
        s3: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });
    return { report, driver };
  }

  const VIA_FALLBACK: ResolveOutcome = { found: true, node: BUTTON, usedFallback: true };
  const FALLBACK_WARNING = {
    web: '"Ajouter au panier" was only reached through its technical fallback: the application\'s accessibility has degraded and this targeting will not survive the mobile port',
    ios: '"Ajouter au panier" was only reached through its technical fallback: the application\'s accessibility has degraded and this targeting now rests on a technical identifier alone',
  };
  const FALLBACK_FAILURE = '"Ajouter au panier" is only reached through its technical fallback — could not repair: ';

  class IosFakeDriver extends FakeDriver {
    override readonly platform: Platform = 'ios';
  }

  /** Two steps, each on a target its technical fallback alone still reaches. */
  async function reachedThroughFallback(
    healer: Healer | undefined,
    options: { platform?: 'web' | 'ios'; healBudget?: number } = {},
  ): Promise<{ report: ScenarioReport; driver: FakeDriver }> {
    const platform = options.platform ?? 'web';
    const driver = platform === 'ios' ? new IosFakeDriver(TREE, () => VIA_FALLBACK) : new FakeDriver(TREE, () => VIA_FALLBACK);
    const report = await runScenario({
      driver,
      ...(healer !== undefined ? { healer } : {}),
      ...(options.healBudget !== undefined ? { healBudget: options.healBudget } : {}),
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'add to the cart again' },
      ]),
      resolution: {
        ...resolution({
          s1: { actions: [{ kind: 'click', target: CLICK }] },
          s2: { actions: [{ kind: 'click', target: CLICK }] },
        }),
        platform,
      },
    });
    return { report, driver };
  }

  it('a failing healer keeps the steps already played', async () => {
    const calls: HealRequest[] = [];
    const { report, driver } = await repairNeeded({
      async heal(request) {
        calls.push(request);
        throw new Error('503 Service Unavailable');
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['passed', 'failed', 'skipped'],
    );
    assert.match(report.steps[1]?.error ?? '', /^target not found.* — could not repair: 503 Service Unavailable$/);
    assert.equal(report.healCount, 0);
    assert.equal(driver.acted.length, 1, 'nothing is done on a target that was not repaired');
  });

  it('a failing healer keeps the repairs made earlier in the journey', async () => {
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    const driver = new FakeDriver(TREE, (target) => (target === PAY || target === OLD ? MISSING : FOUND));
    let calls = 0;
    const healer: Healer = {
      async heal() {
        calls += 1;
        if (calls === 1) return { healed: true, target: CLICK, note: 'the label changed' };
        throw new Error('503 Service Unavailable');
      },
    };

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'pay' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: OLD }] },
        s2: { actions: [{ kind: 'click', target: PAY }] },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['healed', 'failed'],
    );
    assert.deepEqual(report.heals, [
      { stepId: 's1', actionIndex: 0, target: CLICK, note: 'the label changed', degraded: false },
    ]);
    assert.equal(report.healCount, 1);
  });

  /**
   * On a target its fallback still reaches, the repair is opportunistic, and
   * a healer that looked and found nothing leaves a warning. A healer that
   * throws is another matter: its error used to reject the run there, so the
   * journey ended red. It still does, on that step and before its gesture.
   */
  it('a failing healer on a target reached through its fallback fails the step, before its gesture', async () => {
    for (const platform of ['web', 'ios'] as const) {
      let calls = 0;
      const { report, driver } = await reachedThroughFallback(
        {
          async heal() {
            calls += 1;
            throw new Error('503 Service Unavailable');
          },
        },
        { platform },
      );

      assert.equal(report.status, 'failed', platform);
      assert.deepEqual(
        report.steps.map((step) => step.status),
        ['failed', 'skipped'],
        platform,
      );
      assert.equal(report.steps[0]?.error, `${FALLBACK_FAILURE}503 Service Unavailable`, platform);
      assert.equal(report.steps[0]?.warnings, undefined, platform);
      assert.equal(report.healCount, 0, platform);
      assert.equal(driver.acted.length, 0, 'the gesture is not played on a repair that could not be carried out');
      assert.equal(calls, 1, 'the journey ends there: the next target is not sent to a healer that fails');
    }
  });

  /**
   * Step 1 types the secret, so the run knows it; step 2 needs a repair, and
   * the healer throws. Once where the repair is mandatory, once where the
   * target is still reached through its fallback.
   */
  async function failedRepairsKnowing(secret: string, thrown: unknown): Promise<ScenarioReport[]> {
    process.env['QAI_TEST_PASS'] = secret;
    try {
      const journey = (reached: ResolveOutcome): Promise<ScenarioReport> =>
        runScenario({
          resolveTimeoutMs: 0,
          driver: new FakeDriver(TREE, (target) => (target === PAY ? reached : FOUND)),
          healer: {
            async heal() {
              throw thrown;
            },
          },
          scenario: scenario([
            { id: 's1', do: 'sign in with QAI_TEST_PASS' },
            { id: 's2', do: 'pay' },
          ]),
          resolution: resolution({
            s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_PASS}}' }] },
            s2: { actions: [{ kind: 'click', target: PAY }] },
          }),
        });
      const reports = [await journey(MISSING), await journey(VIA_FALLBACK)];
      for (const report of reports) {
        assert.deepEqual(
          report.steps.map((step) => step.status),
          ['passed', 'failed'],
        );
      }
      return reports;
    } finally {
      delete process.env['QAI_TEST_PASS'];
    }
  }

  const reasonOf = (report: ScenarioReport): string =>
    (report.steps.find((step) => step.status === 'failed')?.error ?? '').split(' — could not repair: ')[1] ?? '';

  it('a failing healer on a target reached through its fallback keeps the steps already played', async () => {
    const driver = new FakeDriver(TREE, (target) => (target === PAY ? VIA_FALLBACK : FOUND));
    const report = await runScenario({
      driver,
      healer: {
        async heal() {
          throw new Error('503 Service Unavailable');
        },
      },
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'pay' },
        { id: 's3', do: 'add to the cart again' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: { actions: [{ kind: 'click', target: PAY }] },
        s3: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['passed', 'failed', 'skipped'],
    );
    assert.equal(
      report.steps[1]?.error,
      '"Pay" is only reached through its technical fallback — could not repair: 503 Service Unavailable',
    );
    assert.deepEqual(driver.acted, [{ kind: 'click', target: CLICK }], 'only the first step was played');
  });

  /**
   * A repair belongs to its step: when a later gesture of the same step
   * fails, the step is reported failed and its repairs go with it, as for any
   * step that fails after a repair of its own. Nothing of it is written.
   */
  it('a failing healer drops the repair made earlier in the same step, with that step', async () => {
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    const driver = new FakeDriver(TREE, (target) => (target === PAY || target === OLD ? MISSING : FOUND));
    let calls = 0;

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer: {
        async heal() {
          calls += 1;
          if (calls === 1) return { healed: true, target: CLICK, note: 'the label changed' };
          throw new Error('429 Too Many Requests');
        },
      },
      scenario: scenario([
        { id: 's1', do: 'add to the cart, then pay' },
        { id: 's2', do: 'add to the cart again' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: OLD }, { kind: 'click', target: PAY }] },
        s2: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.equal(calls, 2);
    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['failed', 'skipped'],
    );
    assert.match(report.steps[0]?.error ?? '', /^target not found.* — could not repair: 429 Too Many Requests$/);
    assert.deepEqual(report.heals, []);
    assert.equal(report.steps[0]?.healNotes, undefined);
  });

  /**
   * `ModelHealer` itself is unchanged: called directly, it still rejects
   * when its provider fails. The run is what turns that into a failed step,
   * and it does so without reading anything from the healer's result: a
   * wrapper that rebuilds the result has nothing to drop.
   */
  it('ModelHealer.heal still rejects when its provider fails, and the run fails the step through any wrapper', async () => {
    const provider: ModelProvider = {
      name: 'down',
      async complete() {
        throw new Error('503 Service Unavailable');
      },
    };
    const inner = new ModelHealer({ driver: new FakeDriver(TREE), provider });

    await assert.rejects(
      inner.heal({
        stepId: 's2',
        actionIndex: 0,
        intent: 'pay',
        target: PAY,
        outcome: { found: false, reason: 'no-match', matches: 0 },
        snapshot: await new FakeDriver(TREE).observe(),
        redact: (text) => text,
      }),
      /^Error: 503 Service Unavailable$/,
    );

    const wrappers: Healer[] = [
      inner,
      { heal: async (request) => ({ ...(await inner.heal(request)) }) },
      { heal: async (request) => JSON.parse(JSON.stringify(await inner.heal(request))) as HealResult },
      {
        async heal(request) {
          const result = await inner.heal(request);
          return result.healed
            ? { healed: true, target: result.target, note: result.note }
            : { healed: false, reason: result.reason };
        },
      },
    ];
    for (const [index, healer] of wrappers.entries()) {
      const mandatory = await repairNeeded(healer);
      assert.deepEqual(
        mandatory.report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
        `wrapper ${index}`,
      );
      assert.match(
        mandatory.report.steps[1]?.error ?? '',
        /^target not found.* — could not repair: 503 Service Unavailable$/,
        `wrapper ${index}`,
      );

      const fallback = await reachedThroughFallback(healer);
      assert.equal(fallback.report.status, 'failed', `wrapper ${index}`);
      assert.equal(fallback.report.steps[0]?.error, `${FALLBACK_FAILURE}503 Service Unavailable`, `wrapper ${index}`);
      assert.equal(fallback.driver.acted.length, 0, `wrapper ${index}`);
    }
  });

  /**
   * The message is redacted whole, then cut. The secret is written twice:
   * once early, and once across the place where the message is cut. Cutting
   * first would leave "hunt" in the report, a prefix no redaction recognises.
   */
  it('redacts a secret from the message of a failing healer', async () => {
    const SECRET = 'hunter2-s3cret';
    const message = `401 for "${SECRET}" ${'x'.repeat(271)}${SECRET} and more`;
    assert.ok(message.indexOf(SECRET, 30) < 300 && message.indexOf(SECRET, 30) + SECRET.length > 300);

    for (const report of await failedRepairsKnowing(SECRET, new Error(message))) {
      assert.match(
        report.steps[1]?.error ?? '',
        /could not repair: 401 for "\[secret\]" x{271}\[secret\] a…$/,
      );
      assert.doesNotMatch(JSON.stringify(report), /hunt/);
    }

    // Read from the error an empty message leaves behind, it is redacted too.
    const inner = new Error('', { cause: new Error(`401 for ${SECRET}`) });
    for (const report of await failedRepairsKnowing(SECRET, inner)) {
      assert.equal(reasonOf(report), '401 for [secret]');
      assert.doesNotMatch(JSON.stringify(report), /hunt/);
    }
  });

  /**
   * Putting the message on one line can join what control characters kept
   * apart: a secret of several words, written with a control character where
   * each space was, only reads as the secret once on the line. It is redacted
   * again there, before the cut, which falls in the middle of it here.
   */
  it('redacts a secret that only reads as one once the message is on one line', async () => {
    const SECRET = 'correct horse battery';
    const message = `${'x'.repeat(290)} correct\u0000horse\u0001battery and more text`;

    for (const report of await failedRepairsKnowing(SECRET, new Error(message))) {
      assert.equal(reasonOf(report), `${'x'.repeat(290)} [secret] …`);
      assert.doesNotMatch(JSON.stringify(report), /correct h/);
    }

    // The other way round: a secret that holds a control character no longer
    // reads as one on the line. It is redacted before that, too.
    const HELD = 'hunter2\u0001s3cret';
    for (const report of await failedRepairsKnowing(HELD, new Error(`401 for ${HELD} at the gateway`))) {
      assert.equal(reasonOf(report), '401 for [secret] at the gateway');
      assert.doesNotMatch(JSON.stringify(report), /hunter2|s3cret/);
    }
  });

  /**
   * The cut never falls inside a mask. "[secr…" no longer says that a secret
   * stood there, and when a value is the word "secret" itself, the report
   * masks a cut "[secret" once more.
   */
  it('never cuts a failure message inside the mask of a secret', async () => {
    for (const secret of ['hunter2-s3cret', 'secret']) {
      for (let before = 291; before <= 300; before += 1) {
        const line = `${'x'.repeat(before)}[secret] and more text`;
        const expected = `${line.slice(0, before >= 300 ? 300 : Math.max(300, before + '[secret]'.length))}…`;
        const label = `${secret} after ${before} characters`;

        for (const report of await failedRepairsKnowing(secret, new Error(`${'x'.repeat(before)}${secret} and more text`))) {
          assert.equal(reasonOf(report), expected, label);
          assert.ok([...reasonOf(report)].length <= 300 + '[secret]'.length, label);
          if (secret !== 'secret') assert.doesNotMatch(JSON.stringify(report), /hunt/, label);
        }
      }
    }
  });

  /**
   * Redacting costs time and memory in proportion to the text, and a message
   * is never cut before it is redacted: megabytes of it are not shown at all.
   */
  it('does not show a failure message too long to be redacted', async () => {
    const SECRET = 'hunter2-s3cret';
    const huge = `${'<p>50%\\ upstream</p>\n'.repeat(50_000)}${SECRET}`;
    assert.ok(huge.length > 1024 * 1024);

    for (const report of await failedRepairsKnowing(SECRET, new Error(huge))) {
      assert.equal(
        reasonOf(report),
        `the healer failed with a message of ${huge.length} characters, too long to be redacted and shown`,
      );
      assert.doesNotMatch(JSON.stringify(report), /hunt|upstream/);
    }

    // The largest message still read, and the first one that is not.
    const LIMIT = 256 * 1024;
    const throwing = (length: number): Healer => ({
      async heal() {
        throw new Error('y'.repeat(length));
      },
    });
    const read = await repairNeeded(throwing(LIMIT));
    assert.equal(reasonOf(read.report), `${'y'.repeat(300)}…`);
    const refused = await repairNeeded(throwing(LIMIT + 1));
    assert.equal(
      reasonOf(refused.report),
      `the healer failed with a message of ${LIMIT + 1} characters, too long to be redacted and shown`,
    );
  });

  /**
   * A gateway answers an outage with a whole HTML page. On one line, and cut
   * at 300 code points: the 300th is an emoji here, two UTF-16 units that a
   * cut on units would split.
   */
  it('keeps a long failure message on one line, and bounded', async () => {
    const head = '<html> <body> 502 Bad Gateway ';
    const page = `<html>\n\t<body>\r\n  502 Bad Gateway\u0085${'a'.repeat(299 - head.length)}😀😀😀${'\n<p>upstream</p>'.repeat(500)}</html>`;
    const failing: Healer = {
      async heal() {
        throw new Error(page);
      },
    };
    const expected = `${head}${'a'.repeat(299 - head.length)}😀…`;

    const mandatory = await repairNeeded(failing);
    const fallback = await reachedThroughFallback(failing);

    assert.match(mandatory.report.steps[1]?.error ?? '', /^target not found.* — could not repair: /);
    assert.equal((mandatory.report.steps[1]?.error ?? '').split(' — could not repair: ')[1], expected);
    assert.equal(fallback.report.steps[0]?.error, `${FALLBACK_FAILURE}${expected}`);
    assert.equal([...expected].length, 301, '300 code points and the ellipsis');
    assert.doesNotMatch(mandatory.report.steps[1]?.error ?? '', /[\r\n\t\u0085]/);
  });

  it('a healer that fails without a readable message still fails the step, with a fixed reason', async () => {
    const unreadable: unknown[] = [
      new Error(''),
      new Error(' \n\t '),
      Object.assign(new Error('hidden'), { message: undefined }),
      '',
      undefined,
      null,
      Object.create(null),
      {
        toString() {
          throw new Error('no string for you');
        },
      },
      Object.defineProperty(new Error('hidden'), 'message', {
        get() {
          throw new Error('no message for you');
        },
      }),
      // Nothing else to read either: no name of its own, no code, no inner error that speaks.
      { status: 429 },
      new Error('', { cause: new Error('') }),
      new Error('', { cause: { status: 500 } }),
      Object.assign(new Error(''), { name: 'Error', code: '', errors: 'not a list' }),
      Object.defineProperty(new Error(''), 'errors', {
        get() {
          throw new Error('no errors for you');
        },
      }),
      Object.defineProperty(new Error(''), 'cause', {
        get() {
          throw new Error('no cause for you');
        },
      }),
    ];

    for (const [index, thrown] of unreadable.entries()) {
      const failing: Healer = {
        async heal() {
          throw thrown;
        },
      };
      const mandatory = await repairNeeded(failing);
      assert.deepEqual(
        mandatory.report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
        `case ${index}`,
      );
      assert.match(
        mandatory.report.steps[1]?.error ?? '',
        /^target not found.* — could not repair: the healer failed without a readable message$/,
        `case ${index}`,
      );

      const fallback = await reachedThroughFallback(failing);
      assert.equal(
        fallback.report.steps[0]?.error,
        `${FALLBACK_FAILURE}the healer failed without a readable message`,
        `case ${index}`,
      );
      assert.equal(fallback.driver.acted.length, 0, `case ${index}`);
    }
  });

  /**
   * Node rejects a refused connection to a host that has two addresses with
   * an `AggregateError` whose message is empty: the code, and the errors it
   * holds, are all there is to read. The same goes for an error that only
   * wraps its cause.
   */
  it('a healer that fails with an empty message is reported by what the error still carries', async () => {
    const refused = Object.assign(
      new AggregateError(
        [new Error('connect ECONNREFUSED ::1:9'), new Error('connect ECONNREFUSED 127.0.0.1:9')],
        '',
      ),
      { code: 'ECONNREFUSED' },
    );
    const carried: [unknown, string][] = [
      [refused, 'AggregateError (ECONNREFUSED): connect ECONNREFUSED ::1:9'],
      [new AggregateError([new Error(''), {}, new Error('second address refused')], ''), 'AggregateError: second address refused'],
      [new Error('', { cause: new Error('socket hang up') }), 'socket hang up'],
      [new Error(' \n ', { cause: 'the gateway closed the connection' }), 'the gateway closed the connection'],
      [Object.assign(new Error(''), { code: 'ETIMEDOUT' }), 'ETIMEDOUT'],
      [Object.assign(new Error(''), { code: 504 }), '504'],
      [new TypeError(''), 'TypeError'],
      [{ name: 'GatewayError', code: 'E_DOWN' }, 'GatewayError (E_DOWN)'],
      [Object.assign(new RangeError('', { cause: new Error('line 1\nline 2') }), { code: 'E_PARSE' }), 'RangeError (E_PARSE): line 1 line 2'],
      // A message that says something is the reason, alone: nothing is added to it.
      [Object.assign(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }), { code: 'UND_ERR' }), 'fetch failed'],
    ];

    for (const [thrown, reason] of carried) {
      const failing: Healer = {
        async heal() {
          throw thrown;
        },
      };

      const mandatory = await repairNeeded(failing);
      assert.deepEqual(
        mandatory.report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
        reason,
      );
      assert.ok(mandatory.report.steps[1]?.error?.endsWith(` — could not repair: ${reason}`), reason);

      const fallback = await reachedThroughFallback(failing);
      assert.equal(fallback.report.steps[0]?.error, `${FALLBACK_FAILURE}${reason}`, reason);
      assert.equal(fallback.driver.acted.length, 0, reason);
    }
  });

  it('a healer that throws something that is not an error fails the step with what was thrown', async () => {
    const thrown: [unknown, string][] = [
      ['rate limited', 'rate limited'],
      [429, '429'],
      // An error object of an SDK's own, or of another realm.
      [{ message: '429 Too Many Requests', status: 429 }, '429 Too Many Requests'],
      // An object that has no message, and says what it is by itself.
      [{ status: 429, toString: () => 'quota exceeded (429)' }, 'quota exceeded (429)'],
    ];

    for (const [value, reason] of thrown) {
      const { report } = await repairNeeded({
        heal() {
          // Not even a promise: thrown before one exists.
          throw value;
        },
      });

      assert.deepEqual(
        report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
        reason,
      );
      assert.ok(report.steps[1]?.error?.endsWith(` — could not repair: ${reason}`), reason);
    }
  });

  it('a healer that is not one fails the step and keeps the report', async () => {
    const { report } = await repairNeeded({} as never);

    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['passed', 'failed', 'skipped'],
    );
    assert.match(report.steps[1]?.error ?? '', /^target not found.* — could not repair: .*heal is not a function$/);
  });

  /**
   * The type promises a result; a healer written in plain JavaScript may
   * resolve to anything. What is not a usable result is a repair that failed
   * on an error, read inside the run: the report is kept, and nothing is ever
   * taken as repaired.
   */
  it('a healer that resolves to no usable result fails the step and keeps the report', async () => {
    const NO_RESULT = 'the healer returned no result';
    const NO_VERDICT = 'the healer returned a result that says neither healed nor not healed';
    const NO_TARGET = 'the healer returned a repair without a target object and a note string';
    const NO_REASON = 'the healer returned a failed repair whose reason is not a string';
    const unusable: [unknown, string][] = [
      [undefined, NO_RESULT],
      [null, NO_RESULT],
      ['healed', NO_RESULT],
      [42, NO_RESULT],
      [{}, NO_VERDICT],
      [{ healed: 'yes', target: CLICK, note: 'a note' }, NO_VERDICT],
      [{ healed: 1, target: CLICK, note: 'a note' }, NO_VERDICT],
      [{ healed: true }, NO_TARGET],
      [{ healed: true, target: CLICK }, NO_TARGET],
      [{ healed: true, note: 'a note' }, NO_TARGET],
      [{ healed: true, target: null, note: 'a note' }, NO_TARGET],
      [{ healed: true, target: 'the button', note: 'a note' }, NO_TARGET],
      [{ healed: true, target: [CLICK], note: 'a note' }, NO_TARGET],
      [{ healed: true, target: CLICK, note: 42 }, NO_TARGET],
      [{ healed: false }, NO_REASON],
      [{ healed: false, reason: 42 }, NO_REASON],
      [{ healed: false, reason: new Error('503 Service Unavailable') }, NO_REASON],
      [
        {
          get healed(): boolean {
            throw new Error('the result cannot be read');
          },
        },
        'the result cannot be read',
      ],
      [
        {
          healed: true,
          note: 'a note',
          get target(): ResolvedTarget {
            throw new Error('the target cannot be read');
          },
        },
        'the target cannot be read',
      ],
    ];

    for (const [index, [result, reason]] of unusable.entries()) {
      const healer: Healer = { heal: async () => result as never };
      const label = `case ${index}: ${reason}`;

      const mandatory = await repairNeeded(healer);
      assert.deepEqual(
        mandatory.report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
        label,
      );
      assert.ok(mandatory.report.steps[1]?.error?.startsWith('target not found'), label);
      assert.ok(mandatory.report.steps[1]?.error?.endsWith(` — could not repair: ${reason}`), label);
      assert.equal(mandatory.report.healCount, 0, label);
      assert.deepEqual(mandatory.report.heals, [], label);
      assert.equal(mandatory.driver.acted.length, 1, label);

      const fallback = await reachedThroughFallback(healer);
      assert.equal(fallback.report.status, 'failed', label);
      assert.deepEqual(
        fallback.report.steps.map((step) => step.status),
        ['failed', 'skipped'],
        label,
      );
      assert.equal(fallback.report.steps[0]?.error, `${FALLBACK_FAILURE}${reason}`, label);
      assert.equal(fallback.report.healCount, 0, label);
      assert.deepEqual(fallback.report.heals, [], label);
      assert.equal(fallback.driver.acted.length, 0, label);
    }
  });

  /**
   * What must not move: a healer that answered and found nothing, no healer,
   * a spent heal budget. The journey goes on, with the sentence 0.6.0 prints.
   */
  it('a healer that found nothing on a target its fallback still reaches leaves the warning unchanged', async () => {
    // Whether a repair failed on an error is the run's own reading, never a
    // field of the result: one named `errored` changes nothing, nor does any
    // other field a healer adds to its answer.
    const answers = [
      { healed: false, reason: 'no element matches the new target' },
      { healed: false, reason: 'no element matches the new target', errored: true, error: new Error('503') },
      { healed: false, reason: '' },
      Object.freeze({ healed: false, reason: 'no element matches\nthe new target '.repeat(40) }),
    ] as HealResult[];

    for (const platform of ['web', 'ios'] as const) {
      for (const [index, answer] of answers.entries()) {
        const label = `${platform}, answer ${index}`;
        const healer = new SpyHealer(answer);
        const { report, driver } = await reachedThroughFallback(healer, { platform });

        assert.equal(report.status, 'passed', label);
        assert.equal(report.healCount, 0, label);
        assert.equal(healer.calls.length, 2, label);
        for (const step of report.steps) {
          assert.equal(step.status, 'passed', label);
          assert.deepEqual(step.warnings, [FALLBACK_WARNING[platform]], label);
        }
        assert.equal(driver.acted.length, 2, label);
        assert.deepEqual((driver.acted[0] as { target: ResolvedTarget }).target, CLICK, 'the cached target is the one played');
      }
    }
  });

  /**
   * And where the repair is mandatory, the reason a healer gives is printed
   * as it is: neither cut nor put on one line, as before.
   */
  it('a healer that found nothing on a target that is gone fails the step with its reason, unchanged', async () => {
    const reason = 'no element matches\nthe new target '.repeat(40);
    const { report } = await repairNeeded(
      new SpyHealer({ healed: false, reason, errored: true } as HealResult),
    );

    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['passed', 'failed', 'skipped'],
    );
    assert.ok(report.steps[1]?.error?.startsWith('target not found'));
    assert.ok(report.steps[1]?.error?.endsWith(` — could not repair: ${reason}`));
  });

  /**
   * A result that is one goes through as before, whatever builds it: a plain
   * object, a frozen one, an instance whose fields are getters, a result with
   * fields of its own. `degraded` is carried when it is `true`, and only then.
   */
  it('a conforming healer result is taken as before', async () => {
    const NEW: ResolvedTarget = { primary: { role: 'button', name: 'Ajouter' } };
    const FROZEN = Object.freeze({ primary: Object.freeze({ role: 'button', name: 'Ajouter' }) }) as ResolvedTarget;
    class Repaired {
      get healed(): true {
        return true;
      }
      get target(): ResolvedTarget {
        return NEW;
      }
      get note(): string {
        return 'the label changed';
      }
      get degraded(): boolean {
        return true;
      }
    }
    const results: [string, unknown, ResolvedTarget, string, boolean][] = [
      ['degraded', { healed: true, target: NEW, note: 'the label changed', degraded: true }, NEW, 'the label changed', true],
      ['not degraded', { healed: true, target: NEW, note: 'the label changed', degraded: false }, NEW, 'the label changed', false],
      ['degraded left out', { healed: true, target: NEW, note: 'the label changed' }, NEW, 'the label changed', false],
      ['degraded that is not a boolean', { healed: true, target: NEW, note: 'the label changed', degraded: 'yes' }, NEW, 'the label changed', false],
      ['fields of its own', { healed: true, target: NEW, note: 'the label changed', degraded: true, confidence: 0.9, errored: true }, NEW, 'the label changed', true],
      ['an instance with getters', new Repaired(), NEW, 'the label changed', true],
      ['frozen', Object.freeze({ healed: true, target: FROZEN, note: 'the label changed', degraded: true }), FROZEN, 'the label changed', true],
      ['an empty note', { healed: true, target: NEW, note: '' }, NEW, '', false],
    ];

    for (const [label, result, target, note, degraded] of results) {
      const healer: Healer = { heal: async () => result as HealResult };

      const mandatory = await repairNeeded(healer);
      assert.equal(mandatory.report.status, 'healed', label);
      assert.deepEqual(
        mandatory.report.steps.map((step) => step.status),
        ['passed', 'healed', 'passed'],
        label,
      );
      assert.deepEqual(mandatory.report.heals, [{ stepId: 's2', actionIndex: 0, target, note, degraded }], label);
      assert.equal(mandatory.report.heals[0]?.target, target, `${label}: the healer's own target`);
      assert.deepEqual(mandatory.driver.acted[1], { kind: 'click', target }, label);

      const fallback = await reachedThroughFallback(healer);
      assert.equal(fallback.report.status, 'healed', label);
      assert.deepEqual(
        fallback.report.heals,
        [
          { stepId: 's1', actionIndex: 0, target, note, degraded },
          { stepId: 's2', actionIndex: 0, target, note, degraded },
        ],
        label,
      );
      for (const step of fallback.report.steps) {
        assert.equal(step.status, 'healed', label);
        assert.equal(step.warnings, undefined, label);
      }
      assert.deepEqual(fallback.driver.acted, [{ kind: 'click', target }, { kind: 'click', target }], label);
    }
  });

  it('without a healer, the fallback warning is unchanged', async () => {
    for (const platform of ['web', 'ios'] as const) {
      const { report, driver } = await reachedThroughFallback(undefined, { platform });

      assert.equal(report.status, 'passed', platform);
      for (const step of report.steps) assert.deepEqual(step.warnings, [FALLBACK_WARNING[platform]], platform);
      assert.equal(driver.acted.length, 2, platform);
    }
  });

  it('a spent heal budget at the opportunistic site leaves the warning unchanged and calls no healer', async () => {
    let calls = 0;
    const failing: Healer = {
      async heal() {
        calls += 1;
        throw new Error('503 Service Unavailable');
      },
    };

    for (const platform of ['web', 'ios'] as const) {
      const { report, driver } = await reachedThroughFallback(failing, { platform, healBudget: 0 });

      assert.equal(report.status, 'passed', platform);
      for (const step of report.steps) assert.deepEqual(step.warnings, [FALLBACK_WARNING[platform]], platform);
      assert.equal(driver.acted.length, 2, platform);
    }
    assert.equal(calls, 0);

    // The budget spent by a repair made earlier in the same journey.
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    const healer: Healer = {
      async heal() {
        calls += 1;
        if (calls === 1) return { healed: true, target: CLICK, note: 'the label changed' };
        throw new Error('503 Service Unavailable');
      },
    };
    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver: new FakeDriver(TREE, (target) => (target === OLD ? MISSING : VIA_FALLBACK)),
      healer,
      healBudget: 1,
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'pay' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: OLD }] },
        s2: { actions: [{ kind: 'click', target: PAY }] },
      }),
    });

    assert.equal(calls, 1);
    assert.equal(report.status, 'healed');
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['healed', 'passed'],
    );
    assert.deepEqual(report.steps[1]?.warnings, [FALLBACK_WARNING.web.replace('Ajouter au panier', 'Pay')]);
  });

  /**
   * A driver talks to a browser or a device that can crash, or drop the
   * connection, at any call. When a call throws while a step is played, that
   * step failed, not the run: the rejection used to cross `runScenario`, and
   * the suite was left with no report for the journey.
   */
  const CLOSED = 'Target page, context or browser has been closed';
  const NOT_COMPLETED = 'the step could not be completed: ';

  type DriverCall = 'resolve' | 'act' | 'settle' | 'observe';

  /** A driver that is lost at a chosen call: that call throws, and so does every call after it. */
  class LostDriver extends FakeDriver {
    lost = false;
    readonly calls: Record<DriverCall, number> = { resolve: 0, act: 0, settle: 0, observe: 0 };

    readonly #at: DriverCall;
    readonly #rank: number;

    constructor(at: DriverCall, rank: number) {
      super(TREE);
      this.#at = at;
      this.#rank = rank;
    }

    #count(call: DriverCall): void {
      this.calls[call] += 1;
      if (call === this.#at && this.calls[call] === this.#rank) this.lost = true;
      if (this.lost) throw new Error(CLOSED);
    }

    override async resolve(target: ResolvedTarget): Promise<ResolveOutcome> {
      this.#count('resolve');
      return super.resolve(target);
    }

    override async act(action: Action): Promise<void> {
      this.#count('act');
      return super.act(action);
    }

    override async settle(): Promise<void> {
      this.#count('settle');
      return super.settle();
    }

    override async observe(): Promise<UISnapshot> {
      this.#count('observe');
      return super.observe();
    }

    drainObservations(): Observations {
      if (this.lost) throw new Error(CLOSED);
      return { network: [], console: [] };
    }
  }

  /** Three steps, each a click on the same button. */
  const threeClicks = (driver: Driver): Promise<ScenarioReport> =>
    runScenario({
      driver,
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'add one more' },
        { id: 's3', do: 'add a third' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: { actions: [{ kind: 'click', target: CLICK }] },
        s3: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

  /** The second step failed on what the driver threw, the first is kept, the third was not played. */
  function assertSecondStepLost(report: ScenarioReport, error: string): void {
    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => [step.stepId, step.status]),
      [
        ['s1', 'passed'],
        ['s2', 'failed'],
        ['s3', 'skipped'],
      ],
    );
    const { durationMs, ...failed } = report.steps[1] as ScenarioReport['steps'][number];
    assert.deepEqual(failed, { stepId: 's2', intent: 'add one more', status: 'failed', failures: [], error });
    assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
  }

  it('a driver that throws in resolve fails the step and keeps the report', async () => {
    const driver = new LostDriver('resolve', 2);
    const report = await threeClicks(driver);

    assertSecondStepLost(report, `${NOT_COMPLETED}${CLOSED}`);
    assert.equal(driver.acted.length, 1, 'no gesture on a target that could not be looked up');
    assert.deepEqual(driver.calls, { resolve: 2, act: 1, settle: 1, observe: 1 }, 'the driver is not called again');
  });

  /**
   * A gesture that throws was already the error of its step. What rejected
   * the run came next: a driver that is gone also throws when the step that
   * failed reads what its buffer holds.
   */
  it('a driver that throws in a gesture fails the step and keeps the report', async () => {
    const driver = new LostDriver('act', 2);
    const report = await threeClicks(driver);

    assertSecondStepLost(report, CLOSED);
    assert.equal(driver.acted.length, 1);
  });

  it('a driver that throws in settle after the gestures fails the step and keeps the report', async () => {
    const driver = new LostDriver('settle', 2);
    const report = await threeClicks(driver);

    assertSecondStepLost(report, `${NOT_COMPLETED}${CLOSED}`);
    assert.equal(driver.acted.length, 2, 'the gesture was made before the driver was lost');
    assert.deepEqual(driver.calls, { resolve: 2, act: 2, settle: 2, observe: 1 }, 'the driver is not called again');
  });

  it('a driver that throws in observe during the assertion window fails the step and keeps the report', async () => {
    // The first look of the step shows 1 where 3 is expected: the window
    // looks again, and the driver is lost on that second look.
    const driver = new LostDriver('observe', 2);
    const report = await runScenario({
      driver,
      assertTimeoutMs: 60_000,
      scenario: scenario([{ id: 's1', do: 'add to the cart', expect: 'the cart shows 3' }, { id: 's2', do: 'pay' }]),
      resolution: resolution({
        s1: {
          actions: [{ kind: 'click', target: CLICK }],
          assertions: { 'the cart shows 3': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '3' } },
        },
        s2: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => [step.stepId, step.status, step.error]),
      [
        ['s1', 'failed', `${NOT_COMPLETED}${CLOSED}`],
        ['s2', 'skipped', undefined],
      ],
    );
    assert.equal(driver.calls.observe, 2, 'the window does not go on looking through a driver that is lost');
  });

  it('a driver that throws: steps after it are skipped, heals applied before it stay in report.heals', async () => {
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    const VIA: ResolvedTarget = { primary: { role: 'button', name: 'Ajouter au panier' }, fallback: { testId: 'add' } };
    const driver = new FakeDriver(TREE, (target) => {
      if (target === PAY) throw new Error(CLOSED);
      return target === OLD ? MISSING : target === VIA ? VIA_FALLBACK : FOUND;
    });
    const healer: Healer = {
      // Nothing better for the target its fallback still reaches: a warning. A repair for the one that is gone.
      heal: async (request) =>
        request.stepId === 's1'
          ? { healed: false, reason: 'nothing better on this screen' }
          : { healed: true, target: CLICK, note: 'the label changed' },
    };

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer,
      scenario: scenario([
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'add one more' },
        { id: 's3', do: 'pay' },
        { id: 's4', do: 'add a third' },
        { id: 's5', do: 'add a fourth' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: VIA }] },
        s2: { actions: [{ kind: 'click', target: OLD }] },
        s3: { actions: [{ kind: 'click', target: PAY }] },
        s4: { actions: [{ kind: 'click', target: CLICK }] },
        s5: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => [step.stepId, step.status]),
      [
        ['s1', 'passed'],
        ['s2', 'healed'],
        ['s3', 'failed'],
        ['s4', 'skipped'],
        ['s5', 'skipped'],
      ],
    );
    assert.equal(report.steps[2]?.error, `${NOT_COMPLETED}${CLOSED}`);
    assert.deepEqual(report.heals, [
      { stepId: 's2', actionIndex: 0, target: CLICK, note: 'the label changed', degraded: false },
    ]);
    assert.equal(report.healCount, 1);
    assert.deepEqual(report.steps[1]?.healNotes, ['the label changed']);
    assert.deepEqual(report.steps[0]?.warnings, [FALLBACK_WARNING.web], 'a warning collected before it is kept');
    assert.equal(driver.acted.length, 2, 'nothing is played after the step that could not be completed');
    for (const skipped of report.steps.slice(3)) {
      assert.deepEqual(skipped, { stepId: skipped.stepId, intent: skipped.intent, status: 'skipped', failures: [], durationMs: 0 });
    }
  });

  /**
   * As for a step whose gestures fail after a repair of its own: the step is
   * reported without it, and the repair, tried and paid, is still counted.
   */
  it('a driver that throws: a repair made in the step that could not be completed is dropped from heals and counted', async () => {
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    class LostAfterTheGesture extends FakeDriver {
      override async settle(): Promise<void> {
        if (this.acted.length > 0) throw new Error(CLOSED);
        return super.settle();
      }
    }
    const driver = new LostAfterTheGesture(TREE, (target) => (target === OLD ? MISSING : FOUND));

    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      healer: new SpyHealer({ healed: true, target: CLICK, note: 'the label changed' }),
      scenario: scenario([{ id: 's1', do: 'add to the cart' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: OLD }] } }),
    });

    assert.equal(driver.acted.length, 1, 'the repaired gesture was made');
    assert.equal(report.status, 'failed');
    assert.equal(report.steps[0]?.error, `${NOT_COMPLETED}${CLOSED}`);
    assert.equal(report.steps[0]?.healNotes, undefined);
    assert.deepEqual(report.heals, []);
    assert.equal(report.healCount, 1, 'the repair was tried, as when a gesture fails after it');
  });

  it('a driver that throws: a secret typed earlier is redacted in the driver\'s message', async () => {
    process.env['QAI_TEST_PASS'] = 'hunter2';
    try {
      /** Loses its session after the second gesture, and says what it had typed. */
      class TellingDriver extends FakeDriver {
        override async settle(): Promise<void> {
          await super.settle();
          if (this.acted.length < 2) return;
          const [typed] = this.acted;
          throw new Error(`session lost\nlast value sent: "${typed?.kind === 'fill' ? typed.value : ''}"`);
        }
      }

      const report = await runScenario({
        driver: new TellingDriver(TREE),
        scenario: scenario([
          { id: 's1', do: 'sign in with QAI_TEST_PASS' },
          { id: 's2', do: 'add to the cart' },
        ]),
        resolution: resolution({
          s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_PASS}}' }] },
          s2: { actions: [{ kind: 'click', target: CLICK }] },
        }),
      });

      assert.equal(report.status, 'failed');
      assert.equal(report.steps[1]?.error, `${NOT_COMPLETED}session lost last value sent: "[secret]"`);
      assert.doesNotMatch(JSON.stringify(report), /hunter2/);
    } finally {
      delete process.env['QAI_TEST_PASS'];
    }
  });

  /** A first step types an environment value, the second loses the driver with `message` after its gesture. */
  const typedThenLost = async (value: string, message: (typed: string) => string): Promise<ScenarioReport> => {
    process.env['QAI_TEST_VALUE'] = value;
    try {
      class TellingDriver extends FakeDriver {
        override async settle(): Promise<void> {
          await super.settle();
          if (this.acted.length < 2) return;
          const [typed] = this.acted;
          throw new Error(message(typed?.kind === 'fill' ? typed.value : ''));
        }
      }
      return await runScenario({
        driver: new TellingDriver(TREE),
        scenario: scenario([
          { id: 's1', do: 'type QAI_TEST_VALUE' },
          { id: 's2', do: 'add to the cart' },
        ]),
        resolution: resolution({
          s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_VALUE}}' }] },
          s2: { actions: [{ kind: 'click', target: CLICK }] },
        }),
      });
    } finally {
      delete process.env['QAI_TEST_VALUE'];
    }
  };

  /**
   * Consumers tell a step that could not be completed by its fixed wording:
   * a value of the journey that is one of its words does not mask it.
   */
  it('a driver that throws: the fixed wording is never masked by a value the journey uses', async () => {
    for (const value of ['completed', 'could not', 'the step']) {
      const report = await typedThenLost(value, () => 'connection lost');
      assert.equal(report.steps[1]?.error, `${NOT_COMPLETED}connection lost`, value);
    }
    const echoed = await typedThenLost('completed', (typed) => `order ${typed} twice`);
    assert.equal(echoed.steps[1]?.error, `${NOT_COMPLETED}order [secret] twice`, 'the message itself is redacted');
  });

  /**
   * The driver's message is redacted before it is cut: a secret where the
   * line reaches 300 characters is masked whole, never left as a prefix.
   */
  it('a driver that throws: a secret is masked whole where the message is cut', async () => {
    const report = await typedThenLost('hunter2', (typed) => `${'a'.repeat(295)}${typed} and more`);
    assert.equal(report.steps[1]?.error, `${NOT_COMPLETED}${'a'.repeat(295)}[secret]…`);
    assert.doesNotMatch(JSON.stringify(report), /hunt/);
  });

  /**
   * The message is made fit for a report as a healer's is: on one line, cut
   * to 300 characters, and worded when nothing can be read from what was
   * thrown. Whatever is thrown, and whichever call throws it.
   */
  it('a driver that throws: the message is bounded, and worded when it cannot be read', async () => {
    const lostWith = async (thrown: unknown): Promise<string | undefined> => {
      class ThrowingDriver extends FakeDriver {
        takePendingDialogs(): number {
          if (this.acted.length === 2) throw thrown;
          return 0;
        }
      }
      const report = await threeClicks(new ThrowingDriver(TREE));
      assert.deepEqual(
        report.steps.map((step) => step.status),
        ['passed', 'failed', 'skipped'],
      );
      return report.steps[1]?.error;
    };

    const long = await lostWith(new Error(`<html>\n${'x'.repeat(5000)}`));
    assert.equal(long, `${NOT_COMPLETED}<html> ${'x'.repeat(293)}…`);

    const unreadable = `${NOT_COMPLETED}the driver or the engine failed without a readable message`;
    assert.equal(await lostWith(new Error('')), unreadable);
    assert.equal(await lostWith(undefined), unreadable);
    assert.equal(await lostWith({}), unreadable);
    assert.equal(await lostWith('disconnected'), `${NOT_COMPLETED}disconnected`);
    assert.equal(
      await lostWith(Object.assign(new Error(''), { code: 'ECONNRESET' })),
      `${NOT_COMPLETED}ECONNRESET`,
    );
    assert.equal(
      await lostWith(new Error('y'.repeat(300 * 1024))),
      `${NOT_COMPLETED}the driver or the engine failed with a message of ${300 * 1024} characters, too long to be redacted and shown`,
    );
  });

  /**
   * Nothing in the engine throws once a step has added its report. Should
   * that ever change, the step must still be reported once, and red: the
   * push of its report is made to throw here, after it has stored the report.
   */
  it('a driver that throws: an error thrown after the step reported itself is not reported twice', async () => {
    /** Runs `run` with the first push of the report of s1 throwing once it has stored it. */
    const lateFailure = async (run: () => Promise<ScenarioReport>): Promise<ScenarioReport> => {
      const push = Array.prototype.push;
      let thrown = 0;
      Array.prototype.push = function (this: unknown[], ...items: unknown[]): number {
        const length = push.apply(this, items);
        const [item] = items;
        const isStepReport =
          typeof item === 'object' && item !== null && 'durationMs' in item && 'stepId' in item && item.stepId === 's1';
        if (isStepReport && thrown === 0) {
          thrown += 1;
          throw new Error('late failure');
        }
        return length;
      };
      try {
        return await run();
      } finally {
        Array.prototype.push = push;
        assert.equal(thrown, 1);
      }
    };

    const report = await lateFailure(() => threeClicks(new FakeDriver(TREE)));
    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.steps.map((step) => [step.stepId, step.status, step.error]),
      [
        ['s1', 'failed', `${NOT_COMPLETED}late failure`],
        ['s2', 'skipped', undefined],
        ['s3', 'skipped', undefined],
      ],
    );

    // A step that had already said why it failed keeps that error first.
    const uncached = await lateFailure(() =>
      runScenario({
        driver: new FakeDriver(TREE),
        scenario: scenario([
          { id: 's1', do: 'add to the cart' },
          { id: 's2', do: 'add one more' },
        ]),
        resolution: resolution({ s2: { actions: [{ kind: 'click', target: CLICK }] } }),
      }),
    );
    assert.deepEqual(
      uncached.steps.map((step) => [step.stepId, step.status, step.error]),
      [
        ['s1', 'failed', `no cached resolution for this step; ${NOT_COMPLETED}late failure`],
        ['s2', 'skipped', undefined],
      ],
    );
  });

  it('a driver that throws: what is refused before the first step still rejects', async () => {
    const driver = new LostDriver('resolve', 1);
    await assert.rejects(
      runScenario({
        driver,
        scenario: scenario([{ id: 's1', do: 'add to the cart' }]),
        resolution: { ...resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }), platform: 'ios' },
      }),
    );
    assert.deepEqual(driver.calls, { resolve: 0, act: 0, settle: 0, observe: 0 });
  });

  /**
   * Wherever the driver is lost, the journey ends red: in a lookup, a
   * gesture, a repair, the step's settle, the confirmation of a negative
   * check, a verification-only step, or the last read of the buffer once
   * every check held. Nothing is played after it but one read of the buffer.
   */
  it('a driver that throws at any call of a journey fails exactly that step', async () => {
    const OLD: ResolvedTarget = { primary: { role: 'button', name: 'Old name' } };
    const calls = ['resolve', 'act', 'settle', 'observe', 'takePendingDialogs', 'drainObservations'] as const;
    type Call = (typeof calls)[number];

    /** Counts every call; throws at call `at` (once, or from there on). */
    class CountingDriver extends FakeDriver {
      count = 0;
      thrownAt: number | null = null;
      readonly #at: number;
      readonly #forever: boolean;

      constructor(at: number, forever: boolean) {
        super(TREE, (target) => (target === OLD ? MISSING : FOUND));
        this.#at = at;
        this.#forever = forever;
      }

      /** The index of the step being played at each call, by call number. */
      readonly owners: number[] = [];

      #call(_name: Call): void {
        this.count += 1;
        this.owners[this.count] = playing;
        if (this.count === this.#at || (this.#forever && this.thrownAt !== null)) {
          this.thrownAt ??= this.count;
          throw new Error(CLOSED);
        }
      }

      override async resolve(target: ResolvedTarget): Promise<ResolveOutcome> {
        this.#call('resolve');
        return super.resolve(target);
      }

      override async act(action: Action): Promise<void> {
        this.#call('act');
        return super.act(action);
      }

      override async settle(): Promise<void> {
        this.#call('settle');
        return super.settle();
      }

      override async observe(): Promise<UISnapshot> {
        this.#call('observe');
        return super.observe();
      }

      takePendingDialogs(): number {
        this.#call('takePendingDialogs');
        return 0;
      }

      drainObservations(): Observations {
        this.#call('drainObservations');
        return { network: [], console: [] };
      }
    }

    const ids = ['s1', 's2', 's3', 's4'];
    /** The index of the step the engine is playing, read by the driver at each call. */
    let playing = -1;
    const journey = (): Scenario['steps'] => {
      const steps: Scenario['steps'] = [
        { id: 's1', do: 'add to the cart' },
        { id: 's2', do: 'add one more', expect: 'no error is shown' },
        { id: 's3', expect: 'no call fails' },
        { id: 's4', do: 'pay', expect: 'the cart shows 1' },
      ];
      Object.defineProperty(steps, Symbol.iterator, {
        value: function* () {
          for (const [index, step] of steps.entries()) {
            playing = index;
            yield step;
          }
        },
      });
      return steps;
    };
    let healer = new SpyHealer({ healed: true, target: CLICK, note: 'the label changed' });
    const play = (driver: CountingDriver): Promise<ScenarioReport> => {
      playing = -1;
      healer = new SpyHealer({ healed: true, target: CLICK, note: 'the label changed' });
      return runScenario({
        driver,
        resolveTimeoutMs: 0,
        assertTimeoutMs: 20,
        healer,
        watchdogs: { requestFailures: 'fail' },
        scenario: scenario(journey()),
        resolution: resolution({
          s1: { actions: [{ kind: 'click', target: OLD }] },
          s2: {
            actions: [{ kind: 'click', target: CLICK }],
            assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } },
          },
          s3: { actions: [], assertions: { 'no call fails': { check: 'noFailedRequests' } } },
          s4: {
            actions: [{ kind: 'click', target: CLICK }],
            assertions: { 'the cart shows 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' } },
          },
        }),
      });
    };

    const control = new CountingDriver(0, false);
    const healthy = await play(control);
    assert.deepEqual(
      healthy.steps.map((step) => step.status),
      ['healed', 'passed', 'passed', 'passed'],
    );
    assert.ok(control.count > 10);
    assert.deepEqual(
      [...new Set(control.owners.slice(1))],
      [0, 1, 2, 3],
      'every step calls the driver, in order, and only while it is played',
    );

    for (const forever of [false, true]) {
      for (let at = 1; at <= control.count; at += 1) {
        const driver = new CountingDriver(at, forever);
        const report = await play(driver);
        const label = `call ${at}${forever ? ', and every call after it,' : ''} throws`;
        assert.equal(driver.thrownAt, at, label);
        assert.equal(report.status, 'failed', label);
        assert.deepEqual(report.steps.map((step) => step.stepId), ids, label);
        const lost = report.steps.findIndex((step) => step.status === 'failed');
        assert.equal(lost, control.owners[at], `${label}: the step that made that call failed`);
        assert.deepEqual(
          report.steps.slice(0, lost).map((step) => step.status),
          healthy.steps.slice(0, lost).map((step) => step.status),
          `${label}: the steps before it end as they did`,
        );
        assert.equal(report.steps[lost]?.healNotes, undefined, label);
        assert.deepEqual(
          report.heals,
          healthy.heals.filter((heal) => ids.indexOf(heal.stepId) < lost),
          `${label}: the repairs of the steps before it are reported, not the one of that step`,
        );
        assert.equal(report.healCount, healer.calls.length, `${label}: every repair tried is counted`);
        assert.ok(
          report.steps.slice(lost + 1).every((step) => step.status === 'skipped'),
          `${label}: the steps after it are skipped`,
        );
        assert.ok(driver.count - at <= 1, `${label}: ${driver.count - at} driver call(s) after it`);
      }
    }
  });

  it('marque ignorées les étapes qui suivent un échec', async () => {
    const driver = new FakeDriver(TREE, () => MISSING);
    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver,
      scenario: scenario([
        { id: 's1', do: 'première' },
        { id: 's2', do: 'deuxième' },
        { id: 's3', do: 'troisième' },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: { actions: [{ kind: 'click', target: CLICK }] },
        s3: { actions: [{ kind: 'click', target: CLICK }] },
      }),
    });

    assert.deepEqual(report.steps.map((step) => step.status), ['failed', 'skipped', 'skipped']);
  });

  it('propage une capture dans les assertions suivantes', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([
        { id: 's1', do: 'ouvrir la fiche', capture: { prix: 'le prix affiché' } },
        { id: 's2', do: 'ouvrir le panier', expect: 'le total est égal au prix' },
      ]),
      resolution: resolution({
        s1: {
          actions: [{ kind: 'click', target: CLICK }],
          captures: { prix: { from: { role: 'text', name: '129,00 €' }, extract: 'number' } },
        },
        s2: {
          actions: [{ kind: 'click', target: CLICK }],
          assertions: {
            'le total est égal au prix': {
              check: 'numberEquals',
              target: { role: 'text', name: '129,00 €' },
              value: '{{prix}}',
            },
          },
        },
      }),
    });

    assert.equal(report.status, 'passed');
    assert.equal(report.captures['prix'], '129');
  });

  it('ne résout rien pour une action sans cible', async () => {
    const driver = new FakeDriver(TREE);
    await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'ouvrir la page' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'navigate', to: '/' }] } }),
    });
    assert.equal(driver.resolveCalls, 0);
  });

  it('refuse une action que la plateforme ne supporte pas', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'faire défiler' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'swipe', direction: 'up' }] } }),
    });
    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /not supported on web/);
  });

  it('accepte un pilote écrit avant `expectDialog`, et lui refuse le dialogue', async () => {
    // `Capabilities` est exporté depuis l'index : quelqu'un a pu écrire son
    // propre pilote contre la version publiée. Un champ requis ajouté après
    // coup l'empêcherait de compiler — ce n'est alors plus un ajout mais une
    // rupture. Cette déclaration à quatre champs est la preuve, à la
    // compilation, que le contrat reste tenable sans `dialogs`.
    const ANCIEN: Capabilities = {
      hover: true,
      swipe: false,
      navigateByUrl: true,
      deepLink: true,
    };

    class PiloteAncien extends FakeDriver {
      override readonly capabilities = ANCIEN;
    }

    const driver = new PiloteAncien(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'vider le panier en confirmant' }]),
      resolution: resolution({
        s1: {
          actions: [
            { kind: 'expectDialog', response: 'accept' },
            { kind: 'click', target: CLICK },
          ],
        },
      }),
    });

    // Refuser est le comportement voulu, pas un défaut de tolérance : laisser
    // passer produirait un « supprimer puis confirmer » vert où la suppression
    // n'a pas eu lieu, ce que `expectDialog` existe précisément pour empêcher.
    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /"expectDialog" not supported on web/);
    assert.deepEqual(driver.acted, []);
  });

  it('ignore une étape restreinte à une autre plateforme', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([
        { id: 's1', do: 'survoler', only: ['mobile'] },
        { id: 's2', do: 'ajouter au panier' },
      ]),
      resolution: resolution({ s2: { actions: [{ kind: 'click', target: CLICK }] } }),
    });
    assert.deepEqual(
      report.steps.map((step) => [step.stepId, step.status]),
      [['s1', 'skipped'], ['s2', 'passed']],
    );
    assert.equal(driver.acted.length, 1);
  });

  /**
   * Un parcours dont aucune étape ne vaut ici n'est pas vert : il n'a rien
   * joué. Qu'il soit exclu par `platforms` ou par le `only` de chaque étape.
   */
  it('refuse un parcours dont aucune étape ne vaut sur cette plateforme', async () => {
    const cases: Scenario[] = [
      { ...scenario([{ id: 's1', do: 'ajouter au panier' }]), platforms: ['ios'] },
      { ...scenario([{ id: 's1', do: 'ajouter au panier' }]), platforms: ['mobile'] },
      scenario([{ id: 's1', do: 'survoler', only: ['mobile'] }]),
    ];
    for (const refused of cases) {
      const driver = new FakeDriver(TREE);
      await assert.rejects(
        runScenario({
          driver,
          scenario: refused,
          resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
        }),
        /no step of this journey runs on web/,
      );
      assert.deepEqual(driver.acted, []);
    }
  });

  /**
   * « Ne survivra pas au portage mobile » n'a de sens que vu du web : sur un
   * appareil, le portage est fait, et l'avertissement parlait d'autre chose
   * que de ce qui menace vraiment le ciblage.
   */
  it('formule l\'avertissement de repli selon la plateforme', async () => {
    const VIA_FALLBACK: ResolveOutcome = { found: true, node: BUTTON, usedFallback: true };
    class IosStubDriver extends FakeDriver {
      override readonly platform: Platform = 'ios';
    }
    const warningOn = async (driver: FakeDriver): Promise<string> => {
      const report = await runScenario({
        driver,
        scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
        resolution: { ...resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }), platform: driver.platform },
      });
      assert.equal(report.status, 'passed');
      return report.steps[0]?.warnings?.[0] ?? '';
    };

    const web = await warningOn(new FakeDriver(TREE, () => VIA_FALLBACK));
    assert.match(web, /only reached through its technical fallback: .* will not survive the mobile port/);

    const ios = await warningOn(new IosStubDriver(TREE, () => VIA_FALLBACK));
    assert.match(ios, /only reached through its technical fallback: .* now rests on a technical identifier alone/);
    assert.doesNotMatch(ios, /mobile port/);
  });

  /**
   * Rejouer une résolution web sur un autre pilote la ferait réparer avec
   * des cibles de cet autre arbre, puis réécrire encore marquée « web ».
   */
  it('refuse une résolution écrite pour une autre plateforme, avant tout geste', async () => {
    class IosStubDriver extends FakeDriver {
      override readonly platform: Platform = 'ios';
    }
    const driver = new IosStubDriver(TREE, () => MISSING);
    const healer = new SpyHealer({ healed: true, target: CLICK, note: 'ne doit pas arriver' });
    await assert.rejects(
      runScenario({
        driver,
        healer,
        scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
        resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
      }),
      /written for another platform \(web ≠ ios\)/,
    );
    assert.deepEqual(driver.acted, []);
    assert.equal(healer.calls.length, 0);
  });

  it('signale une étape sans résolution en cache', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'agir' }]),
      resolution: resolution({}),
    });
    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /no cached resolution/);
  });
  it('reevalue une assertion encore fausse pendant la fenetre accordee', async () => {
    const vide = node('group', 'page', [node('text', 'Chargement…')]);
    const rempli = node('group', 'page', [node('text', '1')]);
    // L'arbre ne se remplit qu'a la 3e observation : sans fenetre, le verdict
    // serait prononce sur la premiere et le parcours tomberait au rouge.
    const driver = new TardyDriver(vide, rempli, 2);

    const report = await runScenario({
      driver,
      assertTimeoutMs: 5000,
      scenario: scenario([{ id: 's1', expect: 'le panier affiche 1' }]),
      resolution: resolution({
        s1: {
          actions: [],
          assertions: {
            'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
          },
        },
      }),
    });

    assert.equal(report.status, 'passed');
    assert.ok(driver.observeCalls > 1, 'l’arbre doit avoir ete observe plusieurs fois');
  });

  describe('stable negatives', () => {
    const ALERT = node('alert', 'Payment declined');
    const calm = node('group', 'page', [BUTTON]);
    const declined = node('group', 'page', [BUTTON, ALERT]);
    const absentAlert = {
      actions: [{ kind: 'click' as const, target: CLICK }],
      assertions: { 'no error is shown': { check: 'absent' as const, target: { role: 'alert' as const } } },
    };

    it('fails an "absent" that held on the first observation only', async () => {
      // The alert lands after the first observation: one passing look proved nothing.
      const driver = new TardyDriver(calm, declined, 1);
      const report = await runScenario({
        driver,
        assertTimeoutMs: 2000,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'failed');
      assert.match(report.steps[0]?.failures[0]?.reason ?? '', /still present/);
    });

    it('confirms a holding "absent" after a new settle, given what is left of the 5 s settle bound', async () => {
      const driver = new TardyDriver(calm, calm, 0);
      const bounds: (number | undefined)[] = [];
      driver.settle = async (timeoutMs?: number): Promise<void> => {
        bounds.push(timeoutMs);
      };
      const report = await runScenario({
        driver,
        assertTimeoutMs: 2000,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(driver.observeCalls, 2);
      assert.equal(bounds.length, 2);
      assert.equal(bounds[0], undefined, 'the step settle keeps the driver default');
      // What is left of 0.6.0's 5 s settle bound, beyond the 2 s window.
      const bound = bounds[1] ?? 0;
      assert.ok(bound > 2000 && bound <= 5000, `confirming settle bound ${bound}`);
    });

    it('confirms each passing look in turn after a failed confirmation', async () => {
      // The alert is back on every other look: a step may only pass on a
      // look that a confirmation then backs.
      const driver = new SequenceDriver((call) => (call % 2 === 0 ? declined : calm));
      const report = await runScenario({
        driver,
        assertTimeoutMs: 2000,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'failed');
      assert.ok(driver.settleCount >= 3, `${driver.settleCount} settle(s): no second confirmation`);
    });

    it('leaves time to re-evaluate after a failed confirmation, on a page that never goes idle', async () => {
      // Every settle runs to its bound, as on a page that never reaches
      // network idle; the alert flickers on the first confirming look only.
      const driver = new SequenceDriver((call) => (call === 2 ? declined : calm));
      const bounds: (number | undefined)[] = [];
      driver.settle = async (timeoutMs?: number): Promise<void> => {
        bounds.push(timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, timeoutMs ?? 5000));
      };
      const report = await runScenario({
        driver,
        assertTimeoutMs: 5000,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(bounds.length, 3);
      // Past the 5 s settle bound: half of what is left of the window, 1 s at most.
      for (const bound of bounds.slice(1)) assert.ok((bound ?? Infinity) <= 1000, `confirming settle bound ${bound}`);
    });

    it('judges captures and positive checks on the first passing look only', async () => {
      // "Saved" shows for one look; the negative is confirmed on the next.
      const saved = node('group', 'page', [BUTTON, node('text', 'Saved')]);
      const driver = new TardyDriver(saved, calm, 1);
      const report = await runScenario({
        driver,
        assertTimeoutMs: 2000,
        scenario: scenario([
          { id: 's1', do: 'save', expect: ['it is saved', 'no error is shown'], capture: { notice: 'the notice' } },
        ]),
        resolution: resolution({
          s1: {
            actions: [{ kind: 'click', target: CLICK }],
            captures: { notice: { from: { role: 'text', name: 'Saved' }, extract: 'text' } },
            assertions: {
              'it is saved': { check: 'visible', target: { role: 'text', name: 'Saved' } },
              'no error is shown': { check: 'absent', target: { role: 'alert' } },
            },
          },
        }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(report.captures['notice'], 'Saved');
      assert.equal(driver.observeCalls, 2);
    });

    it('reports only the negative check a failed confirmation broke', async () => {
      const saved = node('group', 'page', [BUTTON, node('text', 'Saved')]);
      const driver = new TardyDriver(saved, node('group', 'page', [BUTTON, ALERT]), 1);
      const report = await runScenario({
        driver,
        assertTimeoutMs: 600,
        scenario: scenario([{ id: 's1', do: 'save', expect: ['it is saved', 'no error is shown'] }]),
        resolution: resolution({
          s1: {
            actions: [{ kind: 'click', target: CLICK }],
            assertions: {
              'it is saved': { check: 'visible', target: { role: 'text', name: 'Saved' } },
              'no error is shown': { check: 'absent', target: { role: 'alert' } },
            },
          },
        }),
      });

      assert.equal(report.status, 'failed');
      assert.deepEqual(
        report.steps[0]?.failures.map((failure) => failure.assertion),
        ['no error is shown'],
      );
    });

    it('confirms even with no assertion window left', async () => {
      const driver = new TardyDriver(calm, declined, 1);
      const report = await runScenario({
        driver,
        assertTimeoutMs: 0,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'failed');
    });

    it('treats a window that is not a number as no window, and bounds every settle', { timeout: 20_000 }, async () => {
      // `Number(process.env.UNSET)`: 0.6.0 returned at once, the window never opening.
      const bounds: (number | undefined)[] = [];
      const driver = new (class extends TardyDriver {
        override async settle(timeoutMs?: number): Promise<void> {
          bounds.push(timeoutMs);
          await super.settle();
        }
      })(calm, declined, 1);
      const report = await runScenario({
        driver,
        assertTimeoutMs: Number.NaN,
        scenario: scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution: resolution({ s1: absentAlert }),
      });

      assert.equal(report.status, 'failed');
      assert.ok(driver.observeCalls <= 3, `observed ${driver.observeCalls} times`);
      assert.ok(
        bounds.every((bound) => bound === undefined || Number.isFinite(bound)),
        `settle bounds: ${bounds.join(', ')}`,
      );
    });

    it('leaves a step without negative checks at one settle and one observation', async () => {
      const driver = new TardyDriver(TREE, TREE, 0);
      const report = await runScenario({
        driver,
        scenario: scenario([{ id: 's1', do: 'ajouter au panier', expect: 'le panier affiche 1' }]),
        resolution: resolution({
          s1: {
            actions: [{ kind: 'click', target: CLICK }],
            assertions: {
              'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
            },
          },
        }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(driver.settleCount, 1);
      assert.equal(driver.observeCalls, 1);
    });
  });

  describe('bounded lookup of a missing target', () => {
    it('finds a target that appears after a few lookups, without a heal', async () => {
      const driver = new FakeDriver(TREE, (_target, call) => (call < 5 ? MISSING : FOUND));
      const healer = new SpyHealer({ healed: false, reason: 'must not happen' });
      const report = await runScenario({
        driver,
        healer,
        scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
        resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(driver.resolveCalls, 5);
      assert.equal(healer.calls.length, 0);
    });

    it('stops at its bound, then heals', async () => {
      const driver = new FakeDriver(TREE, () => MISSING);
      const healer = new SpyHealer({ healed: false, reason: 'nothing to offer' });
      const started = Date.now();
      const report = await runScenario({
        driver,
        healer,
        resolveTimeoutMs: 300,
        scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
        resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
      });

      assert.equal(report.status, 'failed');
      assert.equal(healer.calls.length, 1);
      assert.ok(driver.resolveCalls > 2, `${driver.resolveCalls} lookups`);
      assert.ok(Date.now() - started >= 300);
    });

    it('stops polling as soon as the target turns ambiguous', async () => {
      const driver = new FakeDriver(TREE, (_target, call) => (call < 3 ? MISSING : AMBIGUOUS));
      const report = await runScenario({
        driver,
        scenario: scenario([{ id: 's1', do: 'valider' }]),
        resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
      });

      assert.equal(driver.resolveCalls, 3);
      assert.match(report.steps[0]?.error ?? '', /ambiguous target/);
    });

    it('does not poll a hidden target the gesture accepts', async () => {
      const hidden: ResolveOutcome = { found: false, reason: 'not-visible', matches: 1 };
      const driver = new FakeDriver(TREE, () => hidden);
      const report = await runScenario({
        driver,
        baseDir: process.cwd(),
        scenario: scenario([{ id: 's1', do: 'déposer le fichier' }]),
        resolution: resolution({
          s1: { actions: [{ kind: 'upload', target: CLICK, files: ['package.json'] }] },
        }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(driver.resolveCalls, 2);
    });
  });

  it('conclut a l’echec quand la fenetre expire sans que l’assertion devienne vraie', async () => {
    const vide = node('group', 'page', [node('text', 'Chargement…')]);
    // L'arbre ne se remplit jamais : la fenetre accorde du temps, elle ne doit
    // en aucun cas finir par masquer un echec reel.
    const driver = new TardyDriver(vide, vide, 0);

    const report = await runScenario({
      driver,
      assertTimeoutMs: 400,
      scenario: scenario([{ id: 's1', expect: 'le panier affiche 1' }]),
      resolution: resolution({
        s1: {
          actions: [],
          assertions: {
            'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
          },
        },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.equal(report.steps[0]?.failures.length, 1);
  });

  /**
   * Sans réparateur, « cible introuvable » laissait le lecteur ouvrir un
   * navigateur pour chercher lui-même ce qui avait bougé. La suggestion est
   * calculée sans appel de modèle : elle vaut donc aussi sans --provider.
   */
  it('propose les libellés proches quand la cible a disparu', async () => {
    const page = node('group', 'page', [node('button', 'Ajouter au panier ⚡')]);
    const report = await runScenario({
      resolveTimeoutMs: 0,
      driver: new FakeDriver(page, () => MISSING),
      scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
    });

    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /target not found — closest: button "Ajouter au panier ⚡"/);
  });

  it('ne suggère rien sur une cible ambiguë : le nom correspond déjà', async () => {
    const report = await runScenario({
      driver: new FakeDriver(TREE, () => AMBIGUOUS),
      scenario: scenario([{ id: 's1', do: 'ajouter au panier' }]),
      resolution: resolution({ s1: { actions: [{ kind: 'click', target: CLICK }] } }),
    });

    assert.equal(report.status, 'failed');
    assert.doesNotMatch(report.steps[0]?.error ?? '', /closest/);
  });

  /**
   * Sans interpolation au rejeu, la résolution devrait contenir le mot de
   * passe en clair pour qu'un parcours de connexion fonctionne — c'est-à-dire
   * qu'aucune application authentifiée ne serait testable sans verser un
   * secret dans git.
   */
  it('résout la valeur d\'une saisie au moment d\'agir, jamais dans le fichier', async () => {
    process.env['QAI_TEST_PASS'] = 'hunter2';
    try {
      const driver = new FakeDriver(TREE);
      const report = await runScenario({
        driver,
        scenario: scenario([{ id: 's1', do: 'se connecter avec QAI_TEST_PASS' }]),
        resolution: resolution({
          s1: {
            actions: [
              { kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_PASS}}' },
              { kind: 'select', target: CLICK, option: '{{env.QAI_TEST_PASS}}' },
            ],
          },
        }),
      });

      assert.equal(report.status, 'passed');
      const [rempli, choisi] = driver.acted;
      assert.equal(rempli?.kind === 'fill' ? rempli.value : null, 'hunter2');
      assert.equal(choisi?.kind === 'select' ? choisi.option : null, 'hunter2');
    } finally {
      delete process.env['QAI_TEST_PASS'];
    }
  });

  it('saisit ce qu\'une étape précédente a capturé', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([
        { id: 's1', capture: { prix: 'le prix affiché' } },
        { id: 's2', do: 'recopier le prix' },
      ]),
      resolution: resolution({
        s1: { actions: [], captures: { prix: { from: { role: 'text', name: '129,00 €' }, extract: 'text' } } },
        s2: { actions: [{ kind: 'fill', target: CLICK, value: '{{prix}}' }] },
      }),
    });

    assert.equal(report.status, 'passed');
    const rempli = driver.acted.at(-1);
    assert.equal(rempli?.kind === 'fill' ? rempli.value : null, '129,00 €');
  });

  /**
   * Une variable absente doit arrêter l'étape en la nommant : un champ mot de
   * passe rempli avec du vide échouerait plus loin, sur un message muet.
   */
  it('échoue en nommant la variable d\'environnement manquante', async () => {
    delete process.env['QAI_TEST_ABSENT'];
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      scenario: scenario([{ id: 's1', do: 'se connecter avec QAI_TEST_ABSENT' }]),
      resolution: resolution({
        s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_ABSENT}}' }] },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /QAI_TEST_ABSENT/);
    assert.equal(driver.acted.length, 0, 'rien ne doit être saisi');
  });

  /**
   * Le fichier de résolution est versionné : y écrire un chemin absolu
   * produirait un cache qui ne rejoue que sur la machine qui l'a écrit. Le
   * chemin reste donc relatif au scénario, et c'est le moteur qui l'absolutise
   * juste avant d'agir.
   */
  // Le cadrage résout les liens symboliques : un vrai fichier est nécessaire.
  let fixtures: string;
  before(() => {
    fixtures = mkdtempSync(join(tmpdir(), 'qai-run-upload-'));
    writeFileSync(join(fixtures, 'releve.csv'), 'a,b\n1,2\n');
  });
  after(() => rmSync(fixtures, { recursive: true, force: true }));

  it('résout les chemins d\'un téléversement depuis le dossier du scénario', async () => {
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      baseDir: fixtures,
      scenario: scenario([{ id: 's1', do: 'importer le relevé' }]),
      resolution: resolution({
        s1: { actions: [{ kind: 'upload', target: CLICK, files: ['releve.csv'] }] },
      }),
    });

    assert.equal(report.status, 'passed');
    const depose = driver.acted[0];
    assert.deepEqual(
      depose?.kind === 'upload' ? depose.files : null,
      [resolve(fixtures, 'releve.csv')],
    );
  });

  it('arrête l\'étape plutôt que de téléverser un fichier hors du scénario', async () => {
    // Les actions ne sont pas toutes écrites à la main : elles sortent d'un
    // modèle qui lit l'écran, et un écran est une entrée non fiable. Un chemin
    // qui sort du dossier doit donc échouer en le disant, et surtout ne rien
    // envoyer — le fichier partirait vers l'application testée.
    const driver = new FakeDriver(TREE);
    const report = await runScenario({
      driver,
      baseDir: fixtures,
      scenario: scenario([{ id: 's1', do: 'importer le relevé' }]),
      resolution: resolution({
        s1: {
          actions: [
            { kind: 'upload', target: CLICK, files: ['../../../.ssh/id_rsa'] },
          ],
        },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.error ?? '', /outside the scenario directory/);
    assert.deepEqual(driver.acted, [], 'rien ne doit partir vers l\'application');
  });

  /**
   * Une assertion prouve ce que l'écran affiche ; ces vérifications disent ce
   * que l'application a fait pour l'afficher. Un écran vide parce qu'un appel
   * a rendu 500 et un écran vide parce qu'il n'y a rien à montrer se
   * ressemblent exactement.
   */
  describe('observations réseau et console', () => {
    class ObservingDriver extends FakeDriver {
      observations: Observations;

      constructor(root: UINode, observations: Observations) {
        super(root);
        this.observations = observations;
      }

      drainObservations(): Observations {
        const drained = this.observations;
        this.observations = { network: [], console: [] };
        return drained;
      }
    }

    const CASSE: Observations = {
      network: [
        { method: 'GET', url: '/api/eleves', status: 500, durationMs: 12, at: '2026-08-01T10:00:00Z' },
        { method: 'GET', url: '/api/ok', status: 200, durationMs: 4, at: '2026-08-01T10:00:00Z' },
      ],
      console: [{ level: 'error', text: 'TypeError: x is not a function', at: '2026-08-01T10:00:00Z' }],
    };

    const parcours = (
      driver: Driver,
      assertions: Resolution['steps'][string]['assertions'],
      watchdogs?: Parameters<typeof runScenario>[0]['watchdogs'],
    ) =>
      runScenario({
        driver,
        ...(watchdogs !== undefined ? { watchdogs } : {}),
        assertTimeoutMs: 200,
        scenario: scenario([
          { id: 's1', do: 'ouvrir la liste', ...(assertions ? { expect: Object.keys(assertions) } : {}) },
        ]),
        resolution: resolution({
          s1: { actions: [{ kind: 'press', key: 'Enter' }], ...(assertions ? { assertions } : {}) },
        }),
      });

    it('fait échouer l\'étape sur une requête en échec, en la nommant', async () => {
      const report = await parcours(new ObservingDriver(TREE, CASSE), {
        'aucun appel ne casse': { check: 'noFailedRequests' },
      });

      assert.equal(report.status, 'failed');
      assert.match(report.steps[0]?.failures[0]?.reason ?? '', /GET \/api\/eleves → 500/);
    });

    it('tolère ce que « allow » autorise', async () => {
      const report = await parcours(new ObservingDriver(TREE, CASSE), {
        'aucun appel ne casse': { check: 'noFailedRequests', allow: ['/api/eleves'] },
      });

      assert.equal(report.status, 'passed');
    });

    it('relève une erreur console', async () => {
      const report = await parcours(new ObservingDriver(TREE, CASSE), {
        'la console reste propre': { check: 'noConsoleErrors' },
      });

      assert.equal(report.status, 'failed');
      assert.match(report.steps[0]?.failures[0]?.reason ?? '', /TypeError/);
    });

    /**
     * Une erreur console ne devient pas fausse en attendant. La laisser dans
     * la fenêtre de réévaluation ferait patienter chaque étape bruyante
     * pendant tout le délai d'assertion.
     */
    it('n\'attend pas la fenêtre de réévaluation pour conclure', async () => {
      const driver = new ObservingDriver(TREE, CASSE);
      const debut = Date.now();
      await parcours(driver, { 'la console reste propre': { check: 'noConsoleErrors' } });

      assert.ok(Date.now() - debut < 200, 'la fenêtre de 200 ms ne doit pas être consommée');
    });

    it('lets a verification-only step read what the previous gesture caused', async () => {
      const report = await runScenario({
        driver: new ObservingDriver(TREE, CASSE),
        assertTimeoutMs: 200,
        scenario: scenario([
          { id: 's1', do: 'ouvrir la liste' },
          { id: 's2', expect: 'aucun appel ne casse' },
        ]),
        resolution: resolution({
          s1: { actions: [{ kind: 'press', key: 'Enter' }] },
          s2: { actions: [], assertions: { 'aucun appel ne casse': { check: 'noFailedRequests' } } },
        }),
      });

      assert.equal(report.steps[0]?.status, 'passed');
      assert.equal(report.steps[1]?.status, 'failed');
      assert.match(report.steps[1]?.failures[0]?.reason ?? '', /GET \/api\/eleves → 500/);
    });

    it('confirms a clean observation check after a new settle', async () => {
      const driver = new ObservingDriver(TREE, { network: [], console: [] });
      const report = await parcours(driver, { 'la console reste propre': { check: 'noConsoleErrors' } });

      assert.equal(report.status, 'passed');
      assert.equal(driver.settleCount, 2);
    });

    it('gives a step under a fail watchdog the confirming settle, and no other level', async () => {
      const clean = (): ObservingDriver => new ObservingDriver(TREE, { network: [], console: [] });
      const failing = clean();
      assert.equal((await parcours(failing, undefined, { requestFailures: 'fail' })).status, 'passed');
      assert.equal(failing.settleCount, 2);

      const logging = clean();
      assert.equal((await parcours(logging, undefined, { consoleErrors: 'fail' })).status, 'passed');
      assert.equal(logging.settleCount, 2);

      const warning = clean();
      assert.equal((await parcours(warning, undefined, { consoleErrors: 'warn' })).status, 'passed');
      assert.equal(warning.settleCount, 1);
    });

    it('lets watchdogs read each step\'s own observations only', async () => {
      const report = await runScenario({
        driver: new ObservingDriver(TREE, CASSE),
        assertTimeoutMs: 200,
        watchdogs: { requestFailures: 'warn' },
        scenario: scenario([
          { id: 's1', do: 'ouvrir la liste' },
          { id: 's2', expect: 'le panier affiche 1' },
        ]),
        resolution: resolution({
          s1: { actions: [{ kind: 'press', key: 'Enter' }] },
          s2: {
            actions: [],
            assertions: {
              'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
            },
          },
        }),
      });

      assert.equal(report.status, 'passed');
      assert.equal(report.steps[0]?.warnings?.length, 1);
      assert.equal(report.steps[1]?.warnings, undefined, 'the failed request was reported twice');
    });

    it('ends a step under a fail watchdog as soon as it caught something', async () => {
      const driver = new ObservingDriver(TREE, CASSE);
      const report = await parcours(driver, undefined, { requestFailures: 'fail' });

      assert.equal(report.status, 'failed');
      assert.equal(driver.settleCount, 1);
    });

    it('reste silencieux par défaut, avertit en warn, échoue en fail', async () => {
      const muet = await parcours(new ObservingDriver(TREE, CASSE), undefined);
      assert.equal(muet.status, 'passed', 'les garde-fous sont off par défaut');
      assert.equal(muet.steps[0]?.warnings, undefined);

      const avertit = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        consoleErrors: 'warn',
        requestFailures: 'warn',
      });
      assert.equal(avertit.status, 'passed');
      assert.equal(avertit.steps[0]?.warnings?.length, 2);

      const echoue = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        requestFailures: 'fail',
      });
      assert.equal(echoue.status, 'failed');
      assert.match(echoue.steps[0]?.error ?? '', /failed request\(s\)/);
    });

    /**
     * A fragment every entry holds would tolerate them all. The configuration
     * loader refuses it; a `Watchdogs` object built in code does not go
     * through the loader, and must not be switched off by one either.
     */
    it('does not let an allow fragment every entry holds switch a watchdog off', async () => {
      const both = { requestFailures: 'fail', consoleErrors: 'fail' } as const;
      for (const fragment of ['', ' ', '/', ':']) {
        const report = await parcours(new ObservingDriver(TREE, CASSE), undefined, { ...both, allow: [fragment] });
        assert.equal(report.status, 'failed', `allow: [${JSON.stringify(fragment)}]`);
        assert.match(report.steps[0]?.error ?? '', /failed request\(s\)/, JSON.stringify(fragment));
      }
      const blank = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        consoleErrors: 'fail',
        allow: ['', ' '],
      });
      assert.equal(blank.status, 'failed');
      assert.match(blank.steps[0]?.error ?? '', /console error\(s\)/);

      // An item that is not a text, in an object built in plain JavaScript,
      // names nothing: it tolerates nothing, and does not stop the run.
      const untyped = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        ...both,
        allow: [42, null, /eleves/, {}] as unknown as string[],
      });
      assert.equal(untyped.status, 'failed');
      assert.match(untyped.steps[0]?.error ?? '', /failed request\(s\)/);

      // What names something is still tolerated, next to one that names nothing.
      const named = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        ...both,
        allow: ['', '/api/eleves', 'TypeError'],
      });
      assert.equal(named.status, 'passed');
    });

    it('a step the driver was lost in carries the failed requests its buffer still holds', async () => {
      class LosingDriver extends ObservingDriver {
        override async settle(): Promise<void> {
          throw new Error('connection lost');
        }
      }
      const report = await parcours(new LosingDriver(TREE, CASSE), undefined);

      assert.equal(report.steps[0]?.status, 'failed');
      assert.equal(report.steps[0]?.error, 'the step could not be completed: connection lost');
      assert.deepEqual(report.steps[0]?.network?.map((entry) => entry.url), ['/api/eleves']);
      assert.deepEqual(report.steps[0]?.consoleErrors, ['TypeError: x is not a function']);
    });

    /**
     * A step with a negative check reads the buffer inside its window, before
     * its confirming settle: what it read there, and the warnings of its
     * gestures, stay on its report when the driver is lost afterwards. All of
     * it redacted, and no screenshot is asked of the lost driver.
     */
    it('a step the driver was lost in keeps what it had already read, redacted, and asks for no screenshot', async () => {
      process.env['QAI_TEST_TOKEN'] = 's3cr3t-tok';
      try {
        class LateLosingDriver extends ObservingDriver {
          readonly looks: (boolean | undefined)[] = [];
          #pressed = false;
          #settles = 0;

          override async act(action: Action): Promise<void> {
            await super.act(action);
            if (action.kind !== 'press') return;
            this.#pressed = true;
            this.observations = {
              network: [{ method: 'POST', url: '/api/login?t=s3cr3t-tok', status: 500, durationMs: 9, at: '2026-08-01T10:00:00Z' }],
              console: [],
            };
          }

          override async settle(): Promise<void> {
            await super.settle();
            if (!this.#pressed) return;
            this.#settles += 1;
            if (this.#settles < 2) return;
            // The confirming settle: the page logs, then the browser is gone.
            this.observations.console.push({ level: 'error', text: 'login failed for s3cr3t-tok', at: '2026-08-01T10:00:01Z' });
            throw new Error('connection lost');
          }

          override async observe(options?: { screenshot?: boolean }): Promise<UISnapshot> {
            this.looks.push(options?.screenshot);
            return super.observe();
          }

          takePendingDialogs(): number {
            return this.#pressed ? 1 : 0;
          }
        }

        const driver = new LateLosingDriver(TREE, { network: [], console: [] });
        const written: string[] = [];
        const report = await runScenario({
          driver,
          assertTimeoutMs: 200,
          captureArtifact: async (name) => {
            written.push(name);
            return name;
          },
          scenario: scenario([
            { id: 's1', do: 'type QAI_TEST_TOKEN' },
            { id: 's2', do: 'sign in', expect: 'la console reste propre' },
          ]),
          resolution: resolution({
            s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_TOKEN}}' }] },
            s2: {
              actions: [{ kind: 'press', key: 'Enter' }],
              assertions: { 'la console reste propre': { check: 'noConsoleErrors' } },
            },
          }),
        });

        const lost = report.steps[1];
        assert.equal(lost?.status, 'failed');
        assert.equal(lost?.error, 'the step could not be completed: connection lost');
        assert.deepEqual(lost?.network?.map((entry) => entry.url), ['/api/login?t=[secret]']);
        assert.deepEqual(lost?.consoleErrors, ['login failed for [secret]']);
        assert.equal(lost?.warnings?.length, 1);
        assert.match(lost?.warnings?.[0] ?? '', /1 expected dialog\(s\) never appeared/);
        assert.doesNotMatch(JSON.stringify(report), /s3cr3t/);
        assert.equal(lost?.screenshot, undefined);
        assert.deepEqual(written, []);
        assert.ok(!driver.looks.includes(true), 'no screenshot is asked of a driver that was lost');
      } finally {
        delete process.env['QAI_TEST_TOKEN'];
      }
    });

    it('n\'attache le diagnostic qu\'aux étapes qui ont cassé', async () => {
      const propre = await parcours(new ObservingDriver(TREE, { network: [], console: [] }), undefined);
      assert.equal(propre.steps[0]?.network, undefined);

      const cassee = await parcours(new ObservingDriver(TREE, CASSE), undefined, {
        requestFailures: 'fail',
      });
      // Seules les requêtes en échec sont recopiées : /api/ok n'apprend rien.
      assert.equal(cassee.steps[0]?.network?.length, 1);
      assert.equal(cassee.steps[0]?.consoleErrors?.length, 1);
    });
  });

  it('efface le secret du message quand le pilote échoue', async () => {
    process.env['QAI_TEST_PASS'] = 'hunter2';
    try {
      class LeakyDriver extends FakeDriver {
        override async act(action: Action): Promise<void> {
          throw new Error(`impossible de saisir « ${action.kind === 'fill' ? action.value : ''} »`);
        }
      }

      const report = await runScenario({
        driver: new LeakyDriver(TREE),
        scenario: scenario([{ id: 's1', do: 'se connecter avec QAI_TEST_PASS' }]),
        resolution: resolution({
          s1: { actions: [{ kind: 'fill', target: CLICK, value: '{{env.QAI_TEST_PASS}}' }] },
        }),
      });

      assert.equal(report.status, 'failed');
      assert.doesNotMatch(report.steps[0]?.error ?? '', /hunter2/);
      assert.match(report.steps[0]?.error ?? '', /\[secret\]/);
    } finally {
      delete process.env['QAI_TEST_PASS'];
    }
  });
});

/** Un écran figé à une adresse choisie : seule l'adresse compte ici. */
class LocatedDriver extends FakeDriver {
  readonly #location: string;

  constructor(location: string, root: UINode = TREE) {
    super(root);
    this.#location = location;
  }

  override async observe(): Promise<UISnapshot> {
    return { ...(await super.observe()), location: this.#location };
  }
}

/**
 * v3 : une étape peut ne faire que vérifier, et une adresse attendue relative
 * se résout contre la base de l'exécution.
 */
describe('runScenario — format v3', () => {
  it('rejoue une étape sans action : aucun geste, puis captures et assertions', async () => {
    const driver = new FakeDriver(TREE);
    const healer = new SpyHealer({ healed: false, reason: 'jamais appelé' });
    const report = await runScenario({
      driver,
      healer,
      scenario: scenario([
        { id: 's1', do: 'ajouter au panier' },
        { id: 's2', expect: 'le panier affiche 1', capture: { prix: 'le prix affiché' } },
      ]),
      resolution: resolution({
        s1: { actions: [{ kind: 'click', target: CLICK }] },
        s2: {
          actions: [],
          captures: { prix: { from: { role: 'text', name: { contains: '€' } }, extract: 'number' } },
          assertions: {
            'le panier affiche 1': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '1' },
          },
        },
      }),
    });

    assert.equal(report.status, 'passed');
    assert.equal(driver.acted.length, 1, 'seul le geste de s1 est joué');
    assert.equal(healer.calls.length, 0);
    assert.equal(report.captures['prix'], '129');
    assert.equal(report.steps[1]?.intent, '');
    assert.equal(report.steps[1]?.status, 'passed');
  });

  /**
   * Un harnais qui n'appelle pas `checkConsistency` ne doit pas pour autant
   * rejouer les gestes d'une version antérieure de l'étape, ni compter comme
   * vert une intention sans geste ou une étape qui ne prouve rien.
   */
  it('refuse lui-même un cache dont les gestes contredisent l\'étape', async () => {
    const shown = { check: 'textEquals' as const, target: { role: 'text' as const, name: '1' }, value: '1' };
    const cases: [Scenario['steps'][number], Resolution['steps'][string], RegExp][] = [
      [
        { id: 's1', expect: 'le panier affiche 1' },
        { actions: [{ kind: 'click', target: CLICK }], assertions: { 'le panier affiche 1': shown } },
        /verification-only step, but the cached resolution still has 1 action/,
      ],
      [{ id: 's1', do: 'ajouter au panier' }, { actions: [] }, /no actions, but the step has an intent/],
      [{ id: 's1', per_platform: { ios: 'toucher Payer' } }, { actions: [] }, /nothing to verify on web/],
    ];
    for (const [step, cached, message] of cases) {
      const driver = new FakeDriver(TREE);
      const report = await runScenario({
        driver,
        scenario: scenario([step]),
        resolution: resolution({ s1: cached }),
      });

      assert.equal(report.status, 'failed', String(message));
      assert.match(report.steps[0]?.error ?? '', message);
      assert.equal(driver.acted.length, 0, 'aucun geste périmé n\'est joué');
    }
  });

  it('échoue sur une assertion fausse d\'une étape sans action, sans rien réparer', async () => {
    const healer = new SpyHealer({ healed: false, reason: 'jamais appelé' });
    const report = await runScenario({
      driver: new FakeDriver(TREE),
      healer,
      assertTimeoutMs: 0,
      scenario: scenario([{ id: 's1', expect: 'le panier affiche 2' }]),
      resolution: resolution({
        s1: {
          actions: [],
          assertions: {
            'le panier affiche 2': { check: 'textEquals', target: { role: 'text', name: '1' }, value: '2' },
          },
        },
      }),
    });

    assert.equal(report.status, 'failed');
    assert.equal(healer.calls.length, 0);
  });

  const parcours = (driver: Driver, baseUrl?: string) =>
    runScenario({
      driver,
      assertTimeoutMs: 0,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      scenario: scenario([{ id: 's1', expect: "l'historique est ouvert" }]),
      resolution: {
        ...resolution({
          s1: {
            actions: [],
            assertions: { "l'historique est ouvert": { check: 'urlEquals', value: 'orders?tab=history' } },
          },
        }),
        platform: driver.platform,
      },
    });

  it('résout un urlEquals relatif contre la base, quel que soit le port', async () => {
    for (const port of [5173, 41234]) {
      const base = `http://127.0.0.1:${port}/app`;
      const report = await parcours(new LocatedDriver(`${base}/orders?tab=history`), base);
      assert.equal(report.status, 'passed', JSON.stringify(report.steps[0]?.failures));
    }
  });

  it('compare brut sans base, et l\'échec dit pourquoi', async () => {
    const report = await parcours(new LocatedDriver('http://127.0.0.1:5173/app/orders?tab=history'));

    assert.equal(report.status, 'failed');
    assert.match(report.steps[0]?.failures[0]?.reason ?? '', /no base URL is known/);
  });

  it('ignore la base hors du web : une adresse y est un identifiant d\'écran', async () => {
    class MobileDriver extends LocatedDriver {
      override readonly platform: Platform = 'android';
    }
    const report = await parcours(new MobileDriver('orders?tab=history'), 'monapp://accueil');

    assert.equal(report.status, 'passed', JSON.stringify(report.steps[0]?.failures));
  });
});

/** A driver whose screen holds an unobserved zone for its first `zoned` looks. */
class ZoneDriver extends FakeDriver {
  readonly asked: (boolean | undefined)[] = [];
  readonly #zoned: number;
  readonly #global: string[] | undefined;

  constructor(zoned: number, global?: string[]) {
    super(TREE);
    this.#zoned = zoned;
    this.#global = global;
  }

  override async observe(options?: { zones?: boolean }): Promise<UISnapshot> {
    this.asked.push(options?.zones);
    const snapshot = await super.observe();
    if (options?.zones !== true || this.asked.length > this.#zoned) return snapshot;
    const zone = node('group', '', [], { unobserved: 'open shadow root of x-notice' });
    return {
      ...snapshot,
      root: { ...snapshot.root, children: [...snapshot.root.children, zone] },
      ...(this.#global !== undefined ? { unobserved: this.#global } : {}),
    };
  }
}

describe('unobserved zones in replay', () => {
  function journey(check: 'absent' | 'visible'): { scenario: Scenario; resolution: Resolution } {
    return {
      scenario: { id: 'z', title: 'Zones', steps: [{ id: 's1', do: 'add', expect: 'it holds' }, { id: 's2', expect: 'the price shows' }] },
      resolution: {
        scenario: 'z',
        platform: 'web',
        recordedAt: '2026-12-22T00:00:00Z',
        steps: {
          s1: {
            actions: [{ kind: 'click', target: { primary: { role: 'button', name: 'Ajouter au panier' } } }],
            assertions: { 'it holds': { check, target: { role: 'alert' } } },
          },
          s2: { actions: [], assertions: { 'the price shows': { check: 'visible', target: { role: 'text', name: '129,00 €' } } } },
        },
      },
    };
  }

  it('asks for zones in a step holding an absent check, not in the next one', async () => {
    const driver = new ZoneDriver(Infinity);
    await runScenario({ ...journey('absent'), driver, assertTimeoutMs: 0 });

    assert.ok(driver.asked.length >= 3, JSON.stringify(driver.asked));
    // s1's looks (first and confirming) ask; s2's does not.
    assert.deepEqual(driver.asked.slice(0, -1).every((zones) => zones === true), true);
    assert.equal(driver.asked.at(-1), undefined);
  });

  it('fails absent under strict mode while the zone stays', async () => {
    const driver = new ZoneDriver(Infinity);
    const report = await runScenario({ ...journey('absent'), driver, assertTimeoutMs: 600, strict: true });

    assert.equal(report.status, 'failed');
    assert.deepEqual(report.steps[0]?.failures, [
      { assertion: 'it holds', reason: 'cannot prove absence: 1 unobserved zone(s): open shadow root of x-notice' },
    ]);
    // Looked at again within the window: a zone may clear.
    assert.ok(driver.asked.length > 2, JSON.stringify(driver.asked));
  });

  it('passes under strict mode once a transient zone clears', async () => {
    const driver = new ZoneDriver(2);
    const report = await runScenario({ ...journey('absent'), driver, assertTimeoutMs: 2000, strict: true });

    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
    assert.equal(report.steps[0]?.warnings, undefined);
  });

  it('passes without strict mode, with the reason as a warning', async () => {
    const report = await runScenario({ ...journey('absent'), driver: new ZoneDriver(Infinity, ['other page open: http://test/receipt']), assertTimeoutMs: 0 });

    assert.equal(report.status, 'passed');
    assert.deepEqual(report.steps[0]?.warnings, [
      'assertion "it holds": cannot prove absence: 2 unobserved zone(s): open shadow root of x-notice; other page open: http://test/receipt',
    ]);
    assert.equal(report.steps[1]?.warnings, undefined);
  });

  it('leaves no warning when the zone cleared before the look that closed the step', async () => {
    const report = await runScenario({ ...journey('absent'), driver: new ZoneDriver(1), assertTimeoutMs: 0 });

    assert.equal(report.status, 'passed');
    assert.equal(report.steps[0]?.warnings, undefined);
  });

  it('does not change a step without an absent or a count check, strict or not', async () => {
    for (const strict of [false, true]) {
      const driver = new ZoneDriver(Infinity);
      const report = await runScenario({ ...journey('visible'), driver, assertTimeoutMs: 0, strict });
      assert.equal(report.steps[0]?.failures[0]?.reason, 'no element matches the target');
      assert.ok(driver.asked.every((zones) => zones === undefined));
    }
  });
});

/**
 * A driver that honours the contract of zones: the anchors carry their mark
 * only on a look that asked for zones. Its screen is a list whose items are
 * components rendering in their shadow root: read without zones, each is an
 * element with no name and no content.
 */
class HostDriver extends FakeDriver {
  readonly asked: (boolean | undefined)[] = [];

  constructor() {
    super(node('group', 'page', []));
  }

  override async observe(options?: { zones?: boolean }): Promise<UISnapshot> {
    this.asked.push(options?.zones);
    const zoned = options?.zones === true;
    const host = (): UINode => node('listitem', '', [], zoned ? { unobserved: 'open shadow root of x-card' } : {});
    const snapshot = await super.observe();
    return { ...snapshot, root: node('group', 'page', [node('list', 'Products', [host(), host()]), node('text', 'Catalogue')]) };
  }
}

describe('a count reads zones at replay', () => {
  const TWO_PRODUCTS = 'the list holds at least two products';
  const cards: Check = { check: 'countAtLeast', target: { role: 'listitem', within: { role: 'list', name: 'Products' } }, value: 2 };
  const replay = (driver: Driver, assertions: Record<string, Check>, strict = false) =>
    runScenario({
      driver,
      assertTimeoutMs: 0,
      strict,
      scenario: scenario([{ id: 's1', expect: Object.keys(assertions) }]),
      resolution: resolution({ s1: { actions: [], assertions } }),
    });

  it('counts the anchors of unobserved zones in a step holding only a count', async () => {
    // What `qai resolve` counted on this screen: it reads every look with zones.
    for (const strict of [false, true]) {
      const driver = new HostDriver();
      const report = await replay(driver, { [TWO_PRODUCTS]: cards }, strict);

      assert.equal(report.status, 'passed', JSON.stringify(report.steps[0]?.failures));
      assert.equal(report.steps[0]?.warnings, undefined);
      assert.ok(driver.asked.length > 0);
      assert.ok(driver.asked.every((zones) => zones === true), JSON.stringify(driver.asked));
    }
  });

  it('gives a count the same verdict whatever shares its step', async () => {
    const title: Check = { check: 'visible', target: { role: 'text', name: 'Catalogue' } };
    const noAlert: Check = { check: 'absent', target: { role: 'alert' } };
    for (const others of [{}, { 'the title shows': title }, { 'no alert shows': noAlert }]) {
      const report = await replay(new HostDriver(), { [TWO_PRODUCTS]: cards, ...others });
      assert.equal(report.status, 'passed', `${Object.keys(others).join()}: ${JSON.stringify(report.steps[0]?.failures)}`);
    }
  });

  it('says the target may be inside a zone when the count still fails', async () => {
    const three: Check = { ...cards, value: 3 };
    const report = await replay(new HostDriver(), { [TWO_PRODUCTS]: three });

    assert.equal(report.status, 'failed');
    assert.equal(
      report.steps[0]?.failures[0]?.reason,
      'expected at least 3, observed 2; the target may be inside an unobserved zone: open shadow root of x-card (×2)',
    );
  });

  it('does not ask for zones in a step with neither a count nor an absent', async () => {
    const driver = new HostDriver();
    const report = await replay(driver, { 'the title shows': { check: 'visible', target: { role: 'text', name: 'Catalogue' } } });

    assert.equal(report.status, 'passed', JSON.stringify(report.steps[0]?.failures));
    assert.ok(driver.asked.every((zones) => zones === undefined), JSON.stringify(driver.asked));
  });
});

describe('replay counts what is shown', () => {
  const EXPECTATION = 'the basket lists at least two items';
  const replay = (root: UINode, healer?: Healer) =>
    runScenario({
      driver: new FakeDriver(root),
      assertTimeoutMs: 0,
      ...(healer !== undefined ? { healer } : {}),
      scenario: scenario([{ id: 's1', expect: EXPECTATION }]),
      resolution: resolution({
        s1: {
          actions: [],
          assertions: {
            [EXPECTATION]: {
              check: 'countAtLeast',
              target: { role: 'listitem', within: { role: 'list', name: 'Basket' } },
              value: 2,
            },
          },
        },
      }),
    });
  const basket = (...items: UINode[]): UINode => node('group', 'page', [node('list', 'Basket', items)]);
  const item = (name: string): UINode => node('listitem', '', [node('text', name), node('button', 'Remove')]);

  it('a list left with one item and a placeholder fails countAtLeast 2 at replay', async () => {
    // The second line failed to render: its element is there, and shows nothing.
    const healer = new SpyHealer({ healed: false, reason: 'never called' });
    const report = await replay(basket(item('Desk'), node('listitem', '')), healer);

    assert.equal(report.status, 'failed');
    assert.equal(
      report.steps[0]?.failures[0]?.reason,
      'expected at least 2, observed 1; 1 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)',
    );
    assert.equal(healer.calls.length, 0, 'a false assertion is a regression, never repaired');
  });

  it('the same list with its two items passes, placeholder or not', async () => {
    for (const root of [basket(item('Desk'), item('Chair')), basket(node('listitem', ''), item('Desk'), item('Chair'))]) {
      const report = await replay(root);
      assert.equal(report.status, 'passed', JSON.stringify(report.steps[0]?.failures));
    }
  });
});
