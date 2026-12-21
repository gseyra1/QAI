import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { pruneInteractive, prunesLikeBuiltIns } from '../driver/prune.ts';
import type {
  Action,
  Capabilities,
  Driver,
  ObserveOptions,
  ResolvedTarget,
  ResolveOutcome,
  UINode,
  UISnapshot,
} from '../driver/types.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { evaluateCheck } from '../engine/assert.ts';
import { node } from '../engine/fixtures.ts';
import { matchNodes } from '../engine/match.ts';
import { BudgetedProvider } from '../model/budget.ts';
import type { ModelProvider, ModelRequest, ModelResponse } from '../model/types.ts';
import type { Check } from '../resolution/types.ts';
import { parseScenario } from '../scenario/load.ts';
// Confronté au schéma publié à chaque appel : voir conformance.ts.
import { generateResolution } from './conformance.ts';
import { hasNth, locatedByPosition } from './proposal.ts';
import { renderTree } from './render.ts';

/** Un pilote tiers : `interactiveOnly` élague comme les intégrés, sans le déclarer. */
class Screen implements Driver {
  readonly platform = 'web' as const;
  readonly capabilities: Capabilities = { hover: true, swipe: false, navigateByUrl: true, deepLink: true };
  readonly acted: Action[] = [];
  /** Chaque lecture, dans l'ordre : vrai pour une lecture élaguée. */
  readonly reads: boolean[] = [];
  readonly #screen: (acted: readonly Action[]) => UINode;
  readonly #location: (acted: readonly Action[]) => string;

  constructor(
    screen: UINode | ((acted: readonly Action[]) => UINode),
    location: string | ((acted: readonly Action[]) => string) = 'http://app.test/',
  ) {
    this.#screen = typeof screen === 'function' ? screen : () => screen;
    this.#location = typeof location === 'function' ? location : () => location;
  }

  async observe(options?: ObserveOptions): Promise<UISnapshot> {
    this.reads.push(options?.interactiveOnly === true);
    const root = this.#screen(this.acted);
    return {
      platform: 'web',
      at: '',
      location: this.#location(this.acted),
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
      root: options?.interactiveOnly === true ? pruneInteractive(root) : root,
    };
  }

  async resolve(target: ResolvedTarget): Promise<ResolveOutcome> {
    const matched = matchNodes(this.#screen(this.acted), target.primary);
    return matched.length === 1
      ? { found: true, node: matched[0] as UINode, usedFallback: false }
      : { found: false, reason: matched.length === 0 ? 'no-match' : 'ambiguous', matches: matched.length };
  }

  async act(action: Action): Promise<void> {
    this.acted.push(action);
  }

  async launch(): Promise<void> {}
  async applyState(): Promise<void> {}
  async settle(): Promise<void> {}
  async dispose(): Promise<void> {}
}

/** Élague comme les intégrés, et le déclare : une lecture, l'arbre montré en est tiré. */
class Aligned extends Screen {
  override async observe(options?: ObserveOptions): Promise<UISnapshot> {
    return super.observe(options);
  }
}
prunesLikeBuiltIns(Aligned.prototype.observe);

/** Rend les réponses dans l'ordre ; un appel non scénarisé lève, et se compte. */
class ScriptedProvider implements ModelProvider {
  readonly name = 'scripted';
  readonly requests: ModelRequest[] = [];
  readonly #outputs: unknown[];

  constructor(outputs: unknown[]) {
    this.#outputs = outputs;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(structuredClone(request));
    const output = this.#outputs[this.requests.length - 1];
    if (output === undefined) throw new Error(`réponse ${this.requests.length} non scénarisée`);
    return { output, usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

function text(request: ModelRequest | undefined): string {
  return (request?.messages ?? [])
    .flatMap((message) => message.content)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n');
}

const asksForActions = (request: ModelRequest | undefined): boolean =>
  request !== undefined && 'actions' in (request.responseSchema['properties'] as object);

const page = (...children: UINode[]): UINode => node('group', '', children);

const located = (name: string, read: string, meant: string): string =>
  `capture "${name}" is located by position only, and reads ${read}: nothing ties it to ${JSON.stringify(meant)}`;

/**
 * Le parcours de commande de #49, contre la boutique de démonstration : la fiche
 * n'a pas de conteneur nommé, et `{ role: text, nth: 0 }` lit le compteur du panier.
 */
describe('le parcours de commande de #49, dans un vrai navigateur', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const html = await readFile('fixtures/shop/index.html', 'utf8');
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const KEY = 'le total est égal à {{prix}}';
  const journey = (capture: string) =>
    parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: rechercher "chaise de bureau"
  - id: s2
    do: ouvrir le premier article de la liste
    capture:
${capture}
  - id: s3
    do: ajouter l'article au panier
  - id: s4
    do: ouvrir le panier
    expect: ${JSON.stringify(KEY)}
`);
  const scenario = journey('      prix: le prix affiché');
  const total = { role: 'text', within: { role: 'group', name: 'Total' } };
  const search = {
    actions: [
      { kind: 'fill', target: { primary: { role: 'searchbox', name: 'Rechercher un produit' } }, value: 'chaise de bureau' },
      { kind: 'press', key: 'Enter' },
    ],
  };
  const open = { kind: 'click', target: { primary: { role: 'link', nth: 0, within: { role: 'list', name: 'Résultats' } } } };
  const add = { actions: [{ kind: 'click', target: { primary: { role: 'button', name: 'Ajouter au panier' } } }] };
  const cart = { kind: 'click', target: { primary: { role: 'link', name: { contains: 'Panier' } } } };
  const compared = { check: 'numberEquals', target: total, value: '{{prix}}' };
  /** Le premier « text » de la page est le compteur du panier, pas le prix. */
  const badge = { from: { role: 'text', nth: 0 }, extract: 'number' };
  const price = { from: { role: 'text', name: { contains: '€' } }, extract: 'number' };
  const BADGE_READ = '"0" from text "0" #cart-count, inside link "Panier 0"';

  /** `read` : les réponses aux questions de l'étape s2. */
  async function generate(captured: Record<string, unknown>, read: unknown[], outputs: unknown[], options: { attemptsPerStep?: number; scenario?: ReturnType<typeof parseScenario> } = {}) {
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    const provider = new ScriptedProvider([search, { actions: [open], captures: captured }, ...read, add, ...outputs]);
    try {
      await driver.launch({ entry: baseUrl, viewport: { width: 1280, height: 800 } });
      const result = await generateResolution({
        scenario: options.scenario ?? scenario,
        driver,
        provider,
        baseUrl,
        ...(options.attemptsPerStep !== undefined ? { attemptsPerStep: options.attemptsPerStep } : {}),
      });
      return { result, provider };
    } finally {
      await driver.dispose();
    }
  }

  it('montre au modèle ce que la capture a lu, où, et son écran ; sa correction est retenue', async () => {
    const { result, provider } = await generate({ prix: badge }, [{ captures: { prix: price } }], [{ actions: [cart], assertions: { [KEY]: compared } }]);

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    const asked = text(provider.requests[2]);
    assert.ok(asked.includes(`capture "prix" is located by position only, and read ${BADGE_READ}; it is meant to hold "le prix affiché"`), asked);
    assert.match(asked, /text "129,00 €" #product-price/, 'avec l\'écran sous les yeux');
    assert.equal(asksForActions(provider.requests[2]), false);
    assert.deepEqual(result.resolution.steps['s2']?.captures?.['prix'], price);
    assert.deepEqual(result.steps[1]?.warnings, []);
    assert.equal(result.steps[1]?.notes, undefined);
    assert.deepEqual(result.steps[3]?.warnings, []);
    assert.deepEqual(result.resolution.steps['s4']?.assertions?.[KEY], compared);
  });

  it('confirmée, la capture reste celle proposée avec une note ; le littéral recopié ensuite est signalé', async () => {
    const { result } = await generate(
      { prix: badge },
      [{ captures: { prix: badge } }],
      [{ actions: [cart], assertions: { [KEY]: compared } }, { assertions: { [KEY]: { check: 'numberEquals', target: total, value: 129 } } }],
    );

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(result.resolution.steps['s2']?.captures?.['prix'], badge);
    // Une note, que --strict ignore : la question ne signale rien.
    assert.deepEqual(result.steps[1]?.warnings, []);
    assert.deepEqual(result.steps[1]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
    assert.match(result.steps[3]?.rejections[0] ?? '', /expected 0, observed 129/);
    assert.deepEqual(result.steps[3]?.warnings, [
      `assertion "${KEY}" names {{prix}} but its check does not use it: it compares 129; check capture prix (read "0" at step s2)`,
    ]);
  });

  it('pose la question même au dernier tour, hors du compte, en deux appels au plus', async () => {
    const elsewhere = { from: { role: 'text', within: { role: 'link', nth: 1 } }, extract: 'number' };
    const { result, provider } = await generate(
      { prix: badge },
      // Une réponse refusée par `assess`, puis une autre position : refusée aussi.
      [{ captures: { prix: { from: { role: 'text', name: 'Prix' }, extract: 'number' } } }, { captures: { prix: elsewhere } }],
      [{ actions: [cart], assertions: { [KEY]: compared } }],
      { attemptsPerStep: 1 },
    );

    assert.equal(result.steps[1]?.attempts, 1);
    assert.match(text(provider.requests[3]), /target not found or ambiguous on this screen/);
    assert.ok(asksForActions(provider.requests[4]), 'pas de troisième appel : la suite est l\'étape s3');
    assert.deepEqual(result.resolution.steps['s2']?.captures?.['prix'], badge);
    assert.deepEqual(result.steps[1]?.warnings, []);
    assert.deepEqual(result.steps[1]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
  });

  it('ne pose aucune question pour un titre seul de son rôle, comme en 0.5.0 (checkout-guest)', async () => {
    const named = parseScenario(`
id: t
title: t
steps:
  - id: s1
    do: rechercher "chaise de bureau"
  - id: s2
    do: ouvrir le premier article de la liste
    capture:
      article: le nom de l'article
`);
    const heading = { from: { role: 'heading' }, extract: 'text' };
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    // La seule question est celle du texte entier, à laquelle le modèle répond de même.
    const provider = new ScriptedProvider([search, { actions: [open], captures: { article: heading } }, { captures: { article: heading } }]);
    try {
      await driver.launch({ entry: baseUrl, viewport: { width: 1280, height: 800 } });
      const result = await generateResolution({ scenario: named, driver, provider, baseUrl });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 3);
      assert.match(text(provider.requests[2]), /read the whole text "Chaise de bureau"/);
      assert.equal(JSON.stringify(provider.requests).includes('position only'), false);
      assert.deepEqual(result.resolution.steps['s2']?.captures?.['article'], heading);
      assert.deepEqual(result.steps[1]?.warnings, []);
      assert.equal(result.steps[1]?.notes, undefined);
    } finally {
      await driver.dispose();
    }
  });
});

const CART: Action = { kind: 'click', target: { primary: { role: 'link', name: { contains: 'Panier' } } } };
/** Nommée, mais elle lit le compteur du panier : aucune question ne part (C9). */
const BADGE = { role: 'text', within: { role: 'link', name: { contains: 'Panier' } } } as const;
const FICHE = { role: 'text', within: { role: 'group', name: 'Fiche' } } as const;
const TOTAL = { role: 'text', within: { role: 'group', name: 'Total' } } as const;

/** Le compteur et ce que `shown` montre, puis `opened` une fois le panier ouvert : rien de celui-ci n'est vrai avant le geste. */
function shop(shown: UINode[], opened: UINode[]): (acted: readonly Action[]) => UINode {
  return (acted) => page(node('link', 'Panier 0', [node('text', '0')]), ...shown, ...(acted.length > 0 ? opened : []));
}

/**
 * s1 lit les captures, s2 ouvre le panier et compare : le premier tour de s2 porte
 * `checks[0]`, les suivants répondent en phase B.
 */
async function compare(options: {
  screen: (acted: readonly Action[]) => UINode;
  location?: (acted: readonly Action[]) => string;
  captures: Record<string, unknown>;
  expectations: Record<string, unknown[]>;
  Driver?: typeof Screen;
  attemptsPerStep?: number;
}) {
  const names = Object.keys(options.captures);
  const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    capture:
${names.map((name) => `      ${name}: la valeur ${name}`).join('\n')}
  - id: s2
    do: ouvrir le panier
    expect:
${Object.keys(options.expectations).map((key) => `      - ${JSON.stringify(key)}`).join('\n')}
`);
  const turn = (index: number) =>
    Object.fromEntries(Object.entries(options.expectations).map(([key, checks]) => [key, checks[Math.min(index, checks.length - 1)]]));
  const turns = Math.max(...Object.values(options.expectations).map((checks) => checks.length));
  const provider = new ScriptedProvider([
    { captures: options.captures },
    { actions: [CART], assertions: turn(0) },
    ...Array.from({ length: turns - 1 }, (_, index) => ({ assertions: turn(index + 1) })),
  ]);
  const driver = new (options.Driver ?? Aligned)(options.screen, options.location);
  const result = await generateResolution({ scenario, driver, provider, ...(options.attemptsPerStep !== undefined ? { attemptsPerStep: options.attemptsPerStep } : {}) });
  return { result, provider, read: result.steps[0], compared: result.steps[1] };
}

const unused = (key: string, name: string, compared: string, value: string, step = 's1'): string =>
  `assertion "${key}" names {{${name}}} but its check does not use it: it compares ${compared}; check capture ${name} (read "${value}" at step ${step})`;

/**
 * Les échappées des revues de #49 : un refus poussait le modèle d'un littéral, rouge
 * au premier prix changé, vers une vérification verte à tous les prix. Rien n'est
 * refusé : un littéral ou une vérification sans valeur à la place d'une capture lue
 * à une étape antérieure finit sur un avertissement, que --strict arrête.
 */
describe('une attente qui nomme une capture d\'une étape antérieure : signalée, jamais refusée', () => {
  for (const Driver of [Aligned, Screen]) {
    it(`C9 : le littéral recopié après une capture fausse est signalé, et rien n'en part chez le modèle (${Driver.name})`, async () => {
      const key = 'le total est égal à {{prix}}';
      const { result, provider, compared } = await compare({
        Driver,
        screen: shop([], [node('group', 'Total', [node('text', '129,00 €')])]),
        captures: { prix: { from: BADGE, extract: 'number' } },
        expectations: {
          [key]: [
            { check: 'numberEquals', target: TOTAL, value: '{{prix}}' },
            { check: 'numberEquals', target: TOTAL, value: 129 },
          ],
        },
      });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.match(compared?.rejections[0] ?? '', /expected 0, observed 129/);
      assert.deepEqual(compared?.warnings, [unused(key, 'prix', '129', '0')]);
      assert.equal(JSON.stringify(provider.requests).includes('does not use it'), false);
    });
  }

  it('C9, limite connue : une capture courte et fausse cherchée par inclusion n\'est pas signalée', async () => {
    const key = 'le total est égal à {{prix}}';
    const contains: Check = { check: 'textContains', target: TOTAL, value: '{{prix}}' };
    const { result, compared } = await compare({
      screen: shop([], [node('group', 'Total', [node('text', '129,00 €')])]),
      captures: { prix: { from: BADGE, extract: 'number' } },
      expectations: { [key]: [{ check: 'numberEquals', target: TOTAL, value: '{{prix}}' }, contains] },
    });

    // Voir docs/resolving.md : la vérification emploie la capture, et « 0 » est
    // dans « 129,00 € ». Vert à un autre prix, comme en 0.5.0.
    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(result.resolution.steps['s2']?.assertions?.[key], contains);
    assert.deepEqual(compared?.warnings, []);
    const other = page(node('group', 'Total', [node('text', '149,00 €')]));
    assert.equal(evaluateCheck(contains, { root: other, location: '', bag: { prix: '0' } }).ok, true);
  });

  it('une proposition gardée après une question garde son signalement', async () => {
    const key = 'le total est égal à {{prix}}';
    const first = { check: 'numberEquals', target: TOTAL, value: 129 };
    const { result, compared } = await compare({
      // Le total est déjà là avant le geste : la vérification est mise en doute.
      screen: () => page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Total', [node('text', '129,00 €')])),
      captures: { prix: { from: BADGE, extract: 'number' } },
      // La réponse à la question est refusée, et aucun tour ne reste.
      expectations: { [key]: [first, { check: 'numberEquals', target: TOTAL, value: '{{prix}}' }] },
      attemptsPerStep: 2,
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.match(compared?.rejections.join(' | ') ?? '', /expected 0, observed 129/);
    assert.deepEqual(result.resolution.steps['s2']?.assertions?.[key], first);
    const warnings = compared?.warnings ?? [];
    assert.ok(warnings.includes(unused(key, 'prix', '129', '0')), JSON.stringify(warnings));
    assert.ok(warnings.includes(`assertion "${key}" was already true before the gesture: it holds, but does not prove the step did anything`), JSON.stringify(warnings));
  });

  it('C10 : un compte égal à la capture est accepté, comme en 0.5.0, avec un signalement', async () => {
    const key = 'le panier liste {{quantite}} articles';
    const { result, compared } = await compare({
      screen: shop([node('textbox', 'Quantité', [], { value: '3' })], [node('list', 'Articles', ['A', 'B', 'C'].map((name) => node('listitem', name)))]),
      captures: { quantite: { from: { role: 'textbox', name: 'Quantité' }, extract: 'value' } },
      expectations: { [key]: [{ check: 'countAtLeast', target: { role: 'listitem', within: { role: 'list', name: 'Articles' } }, value: 3 }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.equal(compared?.attempts, 1);
    assert.deepEqual(compared?.warnings, [unused(key, 'quantite', '3', '3')]);
  });

  for (const [label, check, literal] of [
    ['un littéral', { check: 'numberEquals', target: TOTAL, value: 258 } as unknown, '258'],
    ['un visible sur le total', { check: 'visible', target: TOTAL }, 'no value, only visible'],
    ['le littéral sur la ligne', { check: 'textContains', target: { role: 'listitem', within: { role: 'list', name: 'Panier' } }, value: '258 €' }, '"258 €"'],
  ] as const) {
    it(`C15 : « le double de {{prix}} » accepté au premier tour avec ${label}, et signalé`, async () => {
      const key = 'le total est le double de {{prix}}';
      const { result, compared } = await compare({
        screen: shop(
          [node('group', 'Fiche', [node('text', '129 €')])],
          [node('list', 'Panier', [node('listitem', 'Chaise — 129 € × 2 = 258 €')]), node('group', 'Total', [node('text', '258 €')])],
        ),
        captures: { prix: { from: FICHE, extract: 'number' } },
        expectations: { [key]: [check] },
      });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(compared?.attempts, 1);
      assert.deepEqual(compared?.warnings, [unused(key, 'prix', literal, '129')]);
    });
  }

  it('un doute sur une capture ne tait pas l\'autre', async () => {
    const key = 'la commande {{num}} coûte {{prix}}';
    const { result, compared } = await compare({
      screen: shop([node('group', 'Commande', [node('text', '4418')])], [node('list', 'Commandes', [node('listitem', 'Commande 4418 — 129,00 €')])]),
      captures: { num: { from: { role: 'text', within: { role: 'group', name: 'Commande' } }, extract: 'number' }, prix: { from: BADGE, extract: 'number' } },
      expectations: { [key]: [{ check: 'textContains', target: { role: 'listitem', name: { contains: '4418' } }, value: '{{prix}}' }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    const warnings = compared?.warnings ?? [];
    assert.ok(warnings.some((warning) => warning.includes('locates its target by "4418"')), JSON.stringify(warnings));
    assert.ok(warnings.includes(unused(key, 'num', '"{{prix}}"', '4418')), JSON.stringify(warnings));
  });

  it('un littéral court mis en doute ne tait pas la capture qu\'il ignore', async () => {
    const key = 'le panier compte {{quantite}} articles à {{prix}}';
    const { result, compared } = await compare({
      screen: shop(
        [node('textbox', 'Quantité', [], { value: '3' }), node('group', 'Fiche', [node('text', '129 €')])],
        [node('group', 'Résumé', [node('text', '3 articles à 129,00 €')])],
      ),
      captures: { quantite: { from: { role: 'textbox', name: 'Quantité' }, extract: 'value' }, prix: { from: FICHE, extract: 'number' } },
      expectations: { [key]: [{ check: 'textContains', target: { role: 'text', within: { role: 'group', name: 'Résumé' } }, value: '3 articles' }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    const warnings = compared?.warnings ?? [];
    assert.ok(warnings.some((warning) => warning.includes('which holds "3", today\'s value of {{quantite}}')), JSON.stringify(warnings));
    assert.ok(warnings.includes(unused(key, 'prix', '"3 articles"', '129')), JSON.stringify(warnings));
  });

  it('une adresse littérale à la place de la capture est signalée', async () => {
    const key = "l'adresse contient la commande {{ref}}";
    const { result, compared } = await compare({
      screen: shop([], [node('heading', 'Commande')]),
      location: (acted) => (acted.length > 0 ? 'http://app.test/orders/1024' : 'http://app.test/'),
      captures: { ref: { from: BADGE, extract: 'number' } },
      expectations: { [key]: [{ check: 'urlContains', value: '/orders/1024' }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(compared?.warnings, [unused(key, 'ref', '"/orders/1024"', '0')]);
  });

  for (const Driver of [Aligned, Screen]) {
    it(`une capture qui n'a rien lu, puis un littéral, est signalée (${Driver.name})`, async () => {
      const key = 'le message confirme la référence {{ref}}';
      const message = { role: 'text', name: { contains: 'confirmée' } };
      const { result, provider, read, compared } = await compare({
        Driver,
        screen: shop([node('group', 'Confirmation', [node('text', 'CMD-7797')])], [node('text', 'Commande CMD-7797 confirmée')]),
        // Un texte n'a pas de valeur : la capture lit « ».
        captures: { ref: { from: { role: 'text', within: { role: 'group', name: 'Confirmation' } }, extract: 'value' } },
        expectations: { [key]: [{ check: 'textContains', target: message, value: '{{ref}}' }, { check: 'textContains', target: message, value: 'Commande' }] },
      });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.match(compared?.rejections[0] ?? '', /textContains value is empty/);
      assert.deepEqual(read?.warnings, []);
      assert.deepEqual(compared?.warnings, [unused(key, 'ref', '"Commande"', '')]);
      assert.equal(JSON.stringify(provider.requests).includes('does not use it'), false);
    });
  }

  it('cite l\'étape où la capture a été lue', async () => {
    const key = 'le total est égal à {{prix}}';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: lecture
    capture:
      prix: le prix
  - id: comparaison
    do: ouvrir le panier
    expect: ${JSON.stringify(key)}
`);
    const provider = new ScriptedProvider([
      { captures: { prix: { from: BADGE, extract: 'number' } } },
      { actions: [CART], assertions: { [key]: { check: 'numberEquals', target: TOTAL, value: 129 } } },
    ]);
    const driver = new Aligned(shop([], [node('group', 'Total', [node('text', '129,00 €')])]));

    const result = await generateResolution({ scenario, driver, provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(result.steps[1]?.warnings, [unused(key, 'prix', '129', '0', 'lecture')]);
  });
});

describe('les emplois légitimes d\'une capture restent muets', () => {
  it('dans la cible d\'une vérification de présence, et comparée à une étape suivante', async () => {
    const listed = 'la liste contient {{reference}}';
    const recalled = 'le message rappelle {{reference}}';
    const { result, read, compared } = await compare({
      screen: shop(
        [node('group', 'Confirmation', [node('text', 'CMD-7797')])],
        [node('list', 'Commandes', [node('listitem', 'CMD-7797 — expédiée'), node('listitem', 'CMD-7700 — livrée')]), node('text', 'Commande CMD-7797 expédiée')],
      ),
      captures: { reference: { from: { role: 'text', within: { role: 'group', name: 'Confirmation' } }, extract: 'text' } },
      expectations: {
        [listed]: [{ check: 'visible', target: { role: 'listitem', name: { contains: '{{reference}}' } } }],
        [recalled]: [{ check: 'textContains', target: { role: 'text', name: { contains: 'expédiée' } }, value: '{{reference}}' }],
      },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(read?.warnings, []);
    assert.deepEqual(compared?.warnings, []);
  });

  it('dans le nom d\'un conteneur de la cible', async () => {
    const key = 'la ligne de {{reference}} est expédiée';
    const { result, compared } = await compare({
      screen: shop([node('group', 'Confirmation', [node('text', 'CMD-7797')])], [node('group', 'Commande CMD-7797', [node('text', 'expédiée')])]),
      captures: { reference: { from: { role: 'text', within: { role: 'group', name: 'Confirmation' } }, extract: 'text' } },
      expectations: { [key]: [{ check: 'textEquals', target: { role: 'text', within: { role: 'group', name: { contains: '{{reference}}' } } }, value: 'expédiée' }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(compared?.warnings, []);
  });

  for (const price of ['129 €', '129,00 €']) {
    it(`deux captures dans une même attente (${price})`, async () => {
      const key = 'la ligne affiche {{quantite}} × {{prix}}';
      const { result, compared } = await compare({
        screen: shop(
          [node('textbox', 'Quantité', [], { value: '2' }), node('group', 'Fiche', [node('text', price)])],
          [node('group', 'Ligne', [node('text', `2 × ${price}`)])],
        ),
        captures: { quantite: { from: { role: 'textbox', name: 'Quantité' }, extract: 'value' }, prix: { from: FICHE, extract: 'number' } },
        expectations: { [key]: [{ check: 'textContains', target: { role: 'text', within: { role: 'group', name: 'Ligne' } }, value: '{{quantite}} × {{prix}}' }] },
      });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.deepEqual(compared?.warnings, []);
    });
  }

  // Un littéral que QAI réécrit en {{prix}} emploie la capture une fois réécrit.
  for (const [label, shown, opened, check] of [
    ['dans la cible d\'une présence', '129,00 €', node('list', 'Panier', [node('listitem', 'Chaise — 129,00 €')]), { check: 'visible', target: { role: 'listitem', name: { contains: '{{prix}}' } } }],
    ['par inclusion', '129,00 €', node('group', 'Total', [node('text', '129,00 €')]), { check: 'textContains', target: TOTAL, value: '{{prix}}' }],
    ['dans un littéral que QAI réécrit', '129,00 €', node('group', 'Total', [node('text', '129,00 €')]), { check: 'textContains', target: TOTAL, value: '129' }],
    ['dans un littéral que QAI réécrit, à 90 cents', '$19.90', node('group', 'Total', [node('text', '$19.90')]), { check: 'textContains', target: TOTAL, value: '19.9' }],
  ] as const) {
    it(`un prix affiché avec ses décimales, ${label}`, async () => {
      const key = 'le panier affiche la chaise à {{prix}}';
      const { result, read, compared } = await compare({
        screen: shop([node('group', 'Fiche', [node('text', shown)])], [opened]),
        captures: { prix: { from: FICHE, extract: 'number' } },
        expectations: { [key]: [check] },
      });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(compared?.attempts, 1);
      assert.deepEqual(read?.warnings, []);
      assert.deepEqual(compared?.warnings, []);
      assert.match(JSON.stringify(result.resolution.steps['s2']?.assertions?.[key]), /\{\{prix\}\}/);
    });
  }

  it('un numéro collé à des lettres (CMD1042)', async () => {
    const key = 'la liste contient la commande {{num}}';
    const { result, read, compared } = await compare({
      screen: shop(
        [node('group', 'Commande', [node('text', 'CMD1042')])],
        [node('list', 'Commandes', [node('listitem', 'CMD1042 — 129,00 €'), node('listitem', 'CMD0999 — 19,00 €')])],
      ),
      captures: { num: { from: { role: 'text', within: { role: 'group', name: 'Commande' } }, extract: 'number' } },
      expectations: { [key]: [{ check: 'visible', target: { role: 'listitem', name: { contains: '{{num}}' } } }] },
    });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(read?.warnings, []);
    assert.deepEqual(compared?.warnings, []);
  });
});

/**
 * Une capture lue à l'étape même de l'attente n'est jamais signalée : la
 * vérification l'emploie par sa cible, quelle que soit la forme de celle-ci, et
 * 0.5.0 les résolvait sans signalement (revue passe 4, round 1 #2 et round 2 #0).
 */
describe('une capture lue à l\'étape de l\'attente : jamais signalée', () => {
  const CONFIRMATION = { role: 'text', within: { role: 'group', name: 'Confirmation' } } as const;
  const twoCaptures = (key: string) =>
    parseScenario(`
id: t
title: t
steps:
  - id: s1
    capture:
      prix: le prix affiché
  - id: s2
    do: ouvrir le panier
    capture:
      total: le total du panier
    expect: ${JSON.stringify(key)}
`);

  for (const Driver of [Aligned, Screen]) {
    it(`deux captures, le total lu sur l'élément que la vérification compare au prix (${Driver.name})`, async () => {
      const key = 'le total {{total}} est égal au prix {{prix}}';
      const provider = new ScriptedProvider([
        { captures: { prix: { from: FICHE, extract: 'number' } } },
        {
          actions: [CART],
          captures: { total: { from: TOTAL, extract: 'number' } },
          assertions: { [key]: { check: 'numberEquals', target: TOTAL, value: '{{prix}}' } },
        },
      ]);
      const driver = new Driver(shop([node('group', 'Fiche', [node('text', '129 €')])], [node('group', 'Total', [node('text', '129,00 €')])]));

      const result = await generateResolution({ scenario: twoCaptures(key), driver, provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.steps.map((step) => step.warnings), [[], []]);
    });

    it(`deux captures, la vérification lit la première correspondance d'un total à deux textes (${Driver.name})`, async () => {
      const key = 'le total {{total}} est égal au prix {{prix}}';
      const provider = new ScriptedProvider([
        { captures: { prix: { from: FICHE, extract: 'number' } } },
        {
          actions: [CART],
          captures: { total: { from: { role: 'text', name: { contains: '€' }, within: { role: 'group', name: 'Total' } }, extract: 'number' } },
          assertions: { [key]: { check: 'numberEquals', target: TOTAL, value: '{{prix}}' } },
        },
      ]);
      const driver = new Driver(
        shop([node('group', 'Fiche', [node('text', '129 €')])], [node('group', 'Total', [node('text', '129,00 €'), node('text', 'TVA incluse')])]),
      );

      const result = await generateResolution({ scenario: twoCaptures(key), driver, provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.deepEqual(result.steps.map((step) => step.warnings), [[], []]);
    });

    for (const verificationOnly of [false, true]) {
      it(`une présence sur l'élément d'où la capture vient d'être lue${verificationOnly ? ', sans geste' : ''} (${Driver.name})`, async () => {
        const key = 'le numéro de commande {{commande}} est affiché';
        const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
${verificationOnly ? '' : '    do: valider la commande\n'}    capture:
      commande: le numéro de commande
    expect: ${JSON.stringify(key)}
`);
        const provider = new ScriptedProvider([
          {
            ...(verificationOnly ? {} : { actions: [CART] }),
            captures: { commande: { from: CONFIRMATION, extract: 'text' } },
            assertions: { [key]: { check: 'visible', target: CONFIRMATION } },
          },
        ]);
        const confirmation = [node('group', 'Confirmation', [node('text', 'CMD-7797')])];
        const driver = new Driver(verificationOnly ? () => page(...confirmation) : shop([], confirmation));

        const result = await generateResolution({ scenario, driver, provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        assert.deepEqual(result.steps[0]?.warnings, []);
      });
    }

    it(`même sur un conteneur, ou une capture qui n'a rien lu (${Driver.name})`, async () => {
      const key = 'le numéro de commande {{commande}} est affiché';
      const scenario = parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      commande: le numéro de commande\n    expect: ${JSON.stringify(key)}\n`);
      for (const [extract, target] of [
        ['text', { role: 'group', name: 'Confirmation' }],
        ['value', CONFIRMATION],
      ] as const) {
        const provider = new ScriptedProvider([{ captures: { commande: { from: CONFIRMATION, extract } }, assertions: { [key]: { check: 'visible', target } } }]);
        const driver = new Driver(page(node('group', 'Confirmation', [node('text', 'CMD-7797')])));

        const result = await generateResolution({ scenario, driver, provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        assert.deepEqual(result.steps[0]?.warnings, [], extract);
      }
    });
  }

  it('lue plus tôt puis relue à cette étape, elle compte comme lue à cette étape', async () => {
    const key = 'le total {{prix}} est affiché';
    const scenario = parseScenario(`
id: t
title: t
steps:
  - id: s1
    capture:
      prix: le prix affiché
  - id: s2
    do: ouvrir le panier
    capture:
      prix: le total du panier
    expect: ${JSON.stringify(key)}
`);
    const provider = new ScriptedProvider([
      { captures: { prix: { from: FICHE, extract: 'number' } } },
      { actions: [CART], captures: { prix: { from: TOTAL, extract: 'number' } }, assertions: { [key]: { check: 'visible', target: TOTAL } } },
    ]);
    const driver = new Aligned(shop([node('group', 'Fiche', [node('text', '129 €')])], [node('group', 'Total', [node('text', '129,00 €')])]));

    const result = await generateResolution({ scenario, driver, provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.deepEqual(result.steps.map((step) => step.warnings), [[], []]);
  });
});

describe('une capture située par sa seule position', () => {
  it('se reconnaît à un nth sans aucun nom non vide, à n\'importe quel niveau', () => {
    assert.equal(locatedByPosition({ role: 'text', nth: 0 }), true);
    assert.equal(locatedByPosition({ role: 'text', within: { role: 'link', nth: 1 } }), true);
    assert.equal(locatedByPosition({ role: 'text', name: { contains: '' }, nth: 0 }), true);
    assert.equal(locatedByPosition({ role: 'text', name: '  ', nth: 2 }), true);
    // Un rôle seul n'est accepté qu'unique : pas une position.
    assert.equal(locatedByPosition({ role: 'heading' }), false);
    assert.equal(locatedByPosition({ role: 'text', within: { role: 'link' } }), false);
    // Un nom, le sien ou celui d'un conteneur, l'ancre.
    assert.equal(locatedByPosition({ role: 'text', nth: 0, within: { role: 'group', name: 'Fiche' } }), false);
    assert.equal(locatedByPosition({ role: 'text', name: '{{reference}}', nth: 0 }), false);
    assert.equal(hasNth({ role: 'text', within: { role: 'group', within: { role: 'list', nth: 3 } } }), true);
    assert.equal(hasNth({ role: 'text', within: { role: 'group' } }), false);
  });

  const reading = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n');
  const tree = () =>
    page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Fiche', [node('text', '129 €')]), node('group', 'Note interne, jamais montrée'));
  const right = { from: FICHE, extract: 'number' };
  const badge = { from: { role: 'text', nth: 0 }, extract: 'number' };
  const BADGE_READ = '"0" from text "0", inside link "Panier 0"';

  for (const Driver of [Aligned, Screen]) {
    for (const from of [
      { role: 'text', nth: 0 },
      { role: 'text', within: { role: 'link', nth: 0 } },
      { role: 'text', name: { contains: '' }, nth: 0 },
    ]) {
      it(`est relue avec ce qu'elle a lu, où, et l'écran du modèle seul : ${JSON.stringify(from)} (${Driver.name})`, async () => {
        const provider = new ScriptedProvider([{ captures: { prix: { from, extract: 'number' } } }, { captures: { prix: right } }]);

        const result = await generateResolution({ scenario: reading, driver: new Driver(tree()), provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        const asked = text(provider.requests[1]);
        assert.ok(asked.includes(`capture "prix" is located by position only, and read ${BADGE_READ}; it is meant to hold "le prix affiché"`), asked);
        assert.ok(asked.includes(renderTree(pruneInteractive(tree()))), asked);
        assert.ok(asked.includes(`What you proposed: ${JSON.stringify({ captures: { prix: { from, extract: 'number' } } })}`), asked);
        assert.equal(asksForActions(provider.requests[1]), false);
        assert.equal(JSON.stringify(provider.requests).includes('Note interne'), false, 'rien de l\'arbre complet seul');
        assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], right);
        assert.deepEqual(result.steps[0]?.warnings, []);
        assert.equal(result.steps[0]?.notes, undefined);
        assert.equal(result.steps[0]?.attempts, 1);
      });
    }

    it(`ne lit pas l'écran de plus pour la question : un pilote tiers garde les lectures de 0.5.0 (${Driver.name})`, async () => {
      const reads = async (first: unknown, answers: unknown[]): Promise<boolean[]> => {
        const driver = new Driver(tree());
        await generateResolution({ scenario: reading, driver, provider: new ScriptedProvider([{ captures: { prix: first } }, ...answers]) });
        return driver.reads;
      };

      const asked = await reads(badge, [{ captures: { prix: right } }]);
      assert.deepEqual(asked, await reads(right, []));
      // Élaguées seulement pour un pilote tiers, complètes seulement pour un intégré.
      assert.ok(asked.length > 0 && asked.every((pruned) => pruned === (Driver === Screen)), JSON.stringify(asked));
    });

    it(`confirmée, elle reste celle proposée, sans signalement, avec une note (${Driver.name})`, async () => {
      const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: { extract: 'number', from: { nth: 0, role: 'text' } } } }]);

      const result = await generateResolution({ scenario: reading, driver: new Driver(tree()), provider });

      assert.equal(result.status, 'complete');
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
      assert.deepEqual(result.steps[0]?.warnings, []);
      assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
    });
  }

  it('dit où elle lit tel que l\'arbre du modèle le montre', async () => {
    // Un emballage sans nom s'efface devant son enfant et lui lègue son identifiant de test.
    const wrapped = () => page(node('link', 'Panier 0', [node('group', '', [node('text', '0')], { testId: 'badge' })]), node('group', 'Fiche', [node('text', '129 €')]));
    const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: right } }]);

    await generateResolution({ scenario: reading, driver: new Aligned(wrapped()), provider });

    assert.match(text(provider.requests[1]), /and read "0" from text "0" #badge, inside link "Panier 0";/);
  });

  for (const from of [{ role: 'text', within: { role: 'group', name: 'Fiche' } }, { role: 'text', nth: 0, within: { role: 'group', name: 'Fiche' } }]) {
    it(`n'est pas relue quand un nom l'ancre : ${JSON.stringify(from)}`, async () => {
      const provider = new ScriptedProvider([{ captures: { prix: { from, extract: 'number' } } }]);
      const result = await generateResolution({ scenario: reading, driver: new Aligned(tree()), provider });
      assert.equal(result.status, 'complete');
      assert.equal(provider.requests.length, 1);
      assert.deepEqual(result.steps[0]?.warnings, []);
      assert.equal(result.steps[0]?.notes, undefined);
    });
  }

  it('n\'est jamais refusée : une panne du fournisseur laisse la capture et une note', async () => {
    const provider = new ScriptedProvider([{ captures: { prix: badge } }]);

    const result = await generateResolution({ scenario: reading, driver: new Aligned(tree()), provider });

    assert.equal(result.status, 'complete');
    assert.equal(provider.requests.length, 2);
    assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
    assert.deepEqual(result.steps[0]?.warnings, []);
    assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
  });

  /** Une copie cachée, que l'élagage retire : unique sur l'arbre montré, ambiguë au rejeu. */
  const hidden = () =>
    page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'Solde 40', [], { state: { visible: false } }), node('text', 'Solde : 42'));
  const ambiguous = { from: { role: 'text', name: { contains: 'Solde' } }, extract: 'number' };

  it('ne retient une réponse que si elle tient sur les deux arbres, en deux appels au plus', async () => {
    const fixed = { from: { role: 'text', name: { contains: 'Solde :' } }, extract: 'number' };
    const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: ambiguous } }, { captures: { prix: fixed } }]);

    const result = await generateResolution({ scenario: reading, driver: new Aligned(hidden()), provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.match(text(provider.requests[2]), /capture "prix": found on your tree, but replay would read another element/);
    assert.equal(JSON.stringify(provider.requests).includes('Solde 40'), false);
    assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], fixed);
    assert.deepEqual(result.steps[0]?.warnings, []);
    assert.equal(result.steps[0]?.notes, undefined);
  });

  it('garde la capture, avec une note, quand la réponse est refusée deux fois', async () => {
    const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: ambiguous } }, { captures: { prix: ambiguous } }]);

    const result = await generateResolution({ scenario: reading, driver: new Aligned(hidden()), provider });

    assert.equal(result.status, 'complete');
    assert.equal(provider.requests.length, 3);
    assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
    assert.deepEqual(result.steps[0]?.warnings, []);
    assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
  });

  it('ne retient pas une réponse qui casse une vérification de l\'étape', async () => {
    const key = 'le compteur affiche la capture';
    const scenario = parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n    expect: ${JSON.stringify(key)}\n`);
    const check = { check: 'textContains', target: BADGE, value: '{{prix}}' };
    const provider = new ScriptedProvider([{ captures: { prix: badge }, assertions: { [key]: check } }, { captures: { prix: right } }, { captures: { prix: right } }]);

    const result = await generateResolution({ scenario, driver: new Aligned(tree()), provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.equal(provider.requests.length, 3);
    assert.match(text(provider.requests[2]), /assertion "le compteur affiche la capture" false on this screen/);
    assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
    // Ceux de la proposition gardée restent, et la note s'y ajoute.
    assert.deepEqual(result.steps[0]?.warnings, [`assertion "${key}" compares {{prix}} with the element it was just read from: it cannot fail`]);
    assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
  });

  for (const Driver of [Aligned, Screen]) {
    it(`une réponse mal formée est refusée au modèle, qui la corrige au second appel (${Driver.name})`, async () => {
      const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: { from: FICHE } } }, { captures: { prix: right } }]);

      const result = await generateResolution({ scenario: reading, driver: new Driver(tree()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 3);
      assert.ok(text(provider.requests[2]).includes('capture "prix" needs "extract": text, value or number'), text(provider.requests[2]));
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], right);
      assert.deepEqual(result.steps[0]?.warnings, []);
    });

    it(`une réponse sans la capture interrogée est refusée une fois (${Driver.name})`, async () => {
      const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: {} }, { captures: { prix: badge } }]);

      const result = await generateResolution({ scenario: reading, driver: new Driver(tree()), provider });

      assert.equal(provider.requests.length, 3);
      assert.ok(text(provider.requests[2]).includes('capture "prix" missing: resend it, corrected or unchanged'), text(provider.requests[2]));
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
      assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
    });

    it(`seules les captures interrogées sont reprises de la réponse (${Driver.name})`, async () => {
      const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n      ref: la référence\n');
      const ref = { from: { role: 'text', name: { contains: 'Réf' } }, extract: 'number' };
      const fixed = { from: { role: 'text', name: { contains: '€' }, within: { role: 'group', name: 'Fiche' } }, extract: 'number' };
      const provider = new ScriptedProvider([
        { captures: { prix: badge, ref } },
        // La réponse déplace aussi la référence, nommée, vers le compteur du panier.
        { captures: { prix: fixed, ref: { from: { role: 'text', within: { role: 'link', name: { contains: 'Panier' } } }, extract: 'number' } } },
      ]);
      const sheet = () => page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Fiche', [node('text', '129 €'), node('text', 'Réf 42')]));

      const result = await generateResolution({ scenario, driver: new Driver(sheet()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.resolution.steps['s1']?.captures, { prix: fixed, ref });
      assert.deepEqual(result.steps[0]?.warnings, []);
    });
  }

  it('juge chaque capture interrogée à part : un refus n\'emporte pas la correction de l\'autre', async () => {
    const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n      stock: le stock\n');
    const stock = { from: { role: 'text', nth: 2 }, extract: 'number' };
    const sheet = () => page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Fiche', [node('text', '129 €')]), node('text', 'Stock : 7'));
    const provider = new ScriptedProvider([
      { captures: { prix: badge, stock } },
      // Le stock nommé par un chiffre : refusé ; le prix, lui, est retenu.
      { captures: { prix: right, stock: { from: { role: 'text', name: { contains: 'Stock : 7' } }, extract: 'number' } } },
      { captures: { stock } },
    ]);

    const result = await generateResolution({ scenario, driver: new Aligned(sheet()), provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.equal(provider.requests.length, 3);
    assert.ok(text(provider.requests[2]).includes('capture "stock": a name holds a number'), text(provider.requests[2]));
    assert.deepEqual(result.resolution.steps['s1']?.captures, { prix: right, stock });
    assert.deepEqual(result.steps[0]?.warnings, []);
    assert.deepEqual(result.steps[0]?.notes, [located('stock', '"7" from text "Stock : 7"', 'le stock')]);
  });

  it('refuse une réponse avec un nth, même nommée, ou sans nom', async () => {
    for (const [answer, refusal] of [
      // Nommée par son conteneur, mais un nth reste : refusée quand même.
      [{ from: { role: 'text', nth: 0, within: { role: 'group', name: 'Fiche' } }, extract: 'number' }, 'capture "prix": "nth" counts positions'],
      [{ from: { role: 'text', within: { role: 'group' } }, extract: 'number' }, 'capture "prix": nothing names the element'],
    ] as const) {
      const provider = new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: answer } }, { captures: { prix: answer } }]);

      const result = await generateResolution({ scenario: reading, driver: new Aligned(tree()), provider });

      assert.equal(provider.requests.length, 3);
      assert.ok(text(provider.requests[2]).includes(refusal), text(provider.requests[2]));
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], badge);
      assert.deepEqual(result.steps[0]?.warnings, []);
      assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
    }
  });

  it('refuse un nom qui porte une valeur lue à cette étape, avant comme après la réponse', async () => {
    const scenario = parseScenario("id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      article: le nom de l'article\n      prix: le prix affiché\n");
    const article = { from: { role: 'heading' }, extract: 'text' };
    const sheet = () =>
      page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Fiche Chaise de bureau', [node('heading', 'Chaise de bureau'), node('text', '129 €')]));
    const fiche = { from: { role: 'text', within: { role: 'group', name: { contains: 'Fiche' } } }, extract: 'number' };
    const provider = new ScriptedProvider([
      { captures: { article, prix: badge } },
      // La question du texte entier sur le titre, posée d'abord comme en 0.5.0 : c'est le titre entier.
      { captures: { article } },
      // Le conteneur porte « Chaise de bureau », lu par `article` à cette étape (revue passe 4, round 2 #4).
      { captures: { prix: { from: { role: 'text', within: { role: 'group', name: 'Fiche chaise de bureau' } }, extract: 'number' } } },
      { captures: { prix: fiche } },
    ]);

    const result = await generateResolution({ scenario, driver: new Aligned(sheet()), provider });

    assert.equal(result.status, 'complete', JSON.stringify(result.steps));
    assert.equal(provider.requests.length, 4);
    assert.ok(text(provider.requests[3]).includes('capture "prix": a name holds "Chaise de bureau", a value read at this step'), text(provider.requests[3]));
    assert.deepEqual(result.resolution.steps['s1']?.captures, { article, prix: fiche });
    assert.deepEqual(result.steps[0]?.warnings, []);

    // Après : le nom porte la valeur que la réponse lit elle-même.
    const titles = parseScenario("id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      article: le nom de l'article\n");
    const first = { from: { role: 'heading', nth: 0 }, extract: 'text' };
    const listing = () => page(node('heading', 'Résultats'), node('group', 'Fiche', [node('heading', 'Contrevent')]));
    const own = { from: { role: 'heading', name: 'Contrevent' }, extract: 'text' };
    const within = { from: { role: 'heading', within: { role: 'group', name: 'Fiche' } }, extract: 'text' };
    const second = new ScriptedProvider([{ captures: { article: first } }, { captures: { article: own } }, { captures: { article: within } }]);

    const again = await generateResolution({ scenario: titles, driver: new Aligned(listing()), provider: second });

    assert.equal(again.status, 'complete', JSON.stringify(again.steps));
    assert.equal(second.requests.length, 3);
    assert.ok(text(second.requests[2]).includes('capture "article": a name holds "Contrevent", a value read at this step'), text(second.requests[2]));
    assert.deepEqual(again.resolution.steps['s1']?.captures?.['article'], within);
    assert.deepEqual(again.steps[0]?.warnings, []);
  });

  /**
   * Une réponse qui lit l'élément que la capture proposée lit déjà ne change rien
   * aujourd'hui, et un nom pris dans la donnée ne trouverait plus rien demain : la
   * capture proposée reste, comme en 0.5.0 (revue passe 4, round 1 #4 et #5, round 2
   * #1, #3 et #4).
   */
  describe('une réponse qui lit le même élément', () => {
    const notice = () => page(node('heading', 'Contrevent'), node('heading', 'Emprunt enregistré', [], { state: { visible: false } }));
    for (const Driver of [Aligned, Screen]) {
      it(`nommée par une partie du titre qu'elle lit, n'est pas retenue (${Driver.name})`, async () => {
        const scenario = parseScenario("id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      ouvrage: le titre de l'ouvrage\n");
        const first = { from: { role: 'heading', nth: 0 }, extract: 'text' } as const;
        const fragment = { from: { role: 'heading', name: { contains: 'Contre' } }, extract: 'text' } as const;
        const provider = new ScriptedProvider([{ captures: { ouvrage: first } }, { captures: { ouvrage: fragment } }]);

        const result = await generateResolution({ scenario, driver: new Driver(notice()), provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        assert.equal(provider.requests.length, 2, 'aucun refus renvoyé : la réponse vaut confirmation');
        assert.equal(JSON.stringify(provider.requests).includes('Emprunt enregistré'), false);
        assert.deepEqual(result.resolution.steps['s1']?.captures?.['ouvrage'], first);
        assert.deepEqual(result.steps[0]?.warnings, []);
        assert.deepEqual(result.steps[0]?.notes, [located('ouvrage', '"Contrevent" from heading "Contrevent"', "le titre de l'ouvrage")]);
        // Le livre suivant : la réponse ne trouverait plus rien, la capture proposée le lit.
        const next = page(node('heading', 'Dune'));
        assert.equal(matchNodes(next, fragment.from).length, 0);
        assert.equal(matchNodes(next, first.from).length, 1);
      });

      it(`dans un conteneur nommé par la donnée, n'est pas retenue (${Driver.name})`, async () => {
        const product = (title: string, price: string) =>
          page(node('link', 'Panier 0', [node('text', '0')]), node('group', `Fiche ${title}`, [node('heading', title), node('text', price)]));
        const position = { from: { role: 'text', nth: 1 }, extract: 'number' } as const;
        const titled = { from: { role: 'text', within: { role: 'group', name: 'Fiche Chaise de bureau' } }, extract: 'number' } as const;
        const provider = new ScriptedProvider([{ captures: { prix: position } }, { captures: { prix: titled } }]);

        const result = await generateResolution({ scenario: reading, driver: new Driver(product('Chaise de bureau', '129,00 €')), provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        assert.equal(provider.requests.length, 2);
        assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], position);
        assert.deepEqual(result.steps[0]?.warnings, []);
        const next = product('Lampe de bureau', '49,00 €');
        assert.equal(matchNodes(next, titled.from).length, 0);
        assert.equal(matchNodes(next, position.from)[0]?.name, '49,00 €');
      });
    }

    it('nommée par un libellé stable, laisse la capture bornée par la question du texte entier, et sa note dit ce qu\'elle lit', async () => {
      const scenario = parseScenario("id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      reference: la référence de l'emprunt\n");
      const sheet = () =>
        page(node('link', 'Panier 0', [node('text', '0')]), node('group', '', [node('heading', 'Chaise de bureau'), node('text', '129,00 €'), node('text', 'Référence EMP-4418')]));
      const position = { from: { role: 'text', nth: 2 }, extract: 'text' };
      const provider = new ScriptedProvider([
        { captures: { reference: position } },
        // La question du texte entier d'abord, comme en 0.5.0 ; puis celle de la position, sur la forme bornée.
        { captures: { reference: { ...position, after: 'Référence ' } } },
        { captures: { reference: { from: { role: 'text', name: { contains: 'Référence' } }, after: 'Référence ', extract: 'text' } } },
      ]);

      const result = await generateResolution({ scenario, driver: new Aligned(sheet()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 3);
      assert.match(text(provider.requests[1]), /capture "reference" read the whole text "Référence EMP-4418"/);
      assert.match(text(provider.requests[2]), /capture "reference" is located by position only, and read "EMP-4418" from text "Référence EMP-4418";/);
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['reference'], { ...position, after: 'Référence ' });
      assert.deepEqual(result.steps[0]?.warnings, []);
      assert.deepEqual(result.steps[0]?.notes, [located('reference', '"EMP-4418" from text "Référence EMP-4418"', "la référence de l'emprunt")]);
    });
  });

  /** La question ne peut ni ajouter un signalement, ni en taire un de 0.5.0. */
  describe('les signalements de l\'étape restent ceux de 0.5.0', () => {
    it('une réponse qui en ajouterait un n\'est pas retenue', async () => {
      const key = 'la fiche affiche {{prix}}';
      const scenario = parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n    expect: ${JSON.stringify(key)}\n`);
      const literal = { check: 'textContains', target: FICHE, value: '129' };
      // Lu sur la fiche, « 129 » devient {{prix}} comparé à l'élément d'où il vient : « cannot fail ».
      const provider = new ScriptedProvider([{ captures: { prix: badge }, assertions: { [key]: literal } }, { captures: { prix: right } }]);

      const result = await generateResolution({ scenario, driver: new Aligned(tree()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.resolution.steps['s1'], { actions: [], healedAt: null, captures: { prix: badge }, assertions: { [key]: literal } });
      assert.deepEqual(result.steps[0]?.warnings, []);
    });

    it('une réponse qui en tairait un n\'est pas retenue', async () => {
      const key = 'le récapitulatif affiche {{prix}}';
      const scenario = parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      prix: le prix affiché\n    expect: ${JSON.stringify(key)}\n`);
      const RECAP = { role: 'text', within: { role: 'group', name: 'Récap' } };
      const screen = () =>
        page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Récap', [node('text', '129 €')]), node('group', 'Fiche', [node('text', '129 €')]));
      const position = { from: { role: 'text', nth: 1 }, extract: 'number' };
      const check = { check: 'textContains', target: RECAP, value: '{{prix}}' };
      const provider = new ScriptedProvider([{ captures: { prix: position }, assertions: { [key]: check } }, { captures: { prix: right } }]);

      const result = await generateResolution({ scenario, driver: new Aligned(screen()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], position);
      assert.deepEqual(result.steps[0]?.warnings, [`assertion "${key}" compares {{prix}} with the element it was just read from: it cannot fail`]);
    });

    it('une réponse qui lirait un texte entier là où la capture n\'en lisait pas n\'est pas retenue', async () => {
      const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      commande: le numéro de commande\n');
      const screen = () => page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'Commande CMD-1042 confirmée'));
      const position = { from: { role: 'text', nth: 0 }, extract: 'text' };
      const provider = new ScriptedProvider([
        { captures: { commande: position } },
        { captures: { commande: { from: { role: 'text', name: { contains: 'confirmée' } }, extract: 'text' } } },
      ]);

      const result = await generateResolution({ scenario, driver: new Aligned(screen()), provider, attemptsPerStep: 1 });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['commande'], position);
      assert.deepEqual(result.steps[0]?.warnings, []);
    });

    /**
     * Une réponse qui fait lire un texte entier n'est jamais retenue, même bornée
     * ensuite : la question du texte entier la bornait par « Réf 2024 : », qui
     * porte un nombre, et le signalement de cette borne s'ajoutait (revue #49, v2
     * round 1 #1). En 0.5.0 : aucun signalement, en un appel.
     */
    for (const Driver of [Aligned, Screen]) {
      for (const [label, screen, position] of [
        ['lit le compteur', () => page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'Réf 2024 : CMD-1042')), { role: 'text', nth: 0 }],
        ['lit déjà le numéro', () => page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'CMD-1042'), node('text', 'Réf 2024 : CMD-1042')), { role: 'text', nth: 1 }],
      ] as const) {
        it(`une réponse qui ferait lire un texte entier n'est pas retenue, ni bornée ensuite : la capture ${label} (${Driver.name})`, async () => {
          const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      commande: le numéro de commande\n');
          const proposed = { from: position, extract: 'text' };
          const sentence = { from: { role: 'text', name: { contains: 'Réf' } }, extract: 'text' };
          const provider = new ScriptedProvider([
            { captures: { commande: proposed } },
            { captures: { commande: sentence } },
            // Si une question du texte entier partait ensuite : la borne qui porte un nombre.
            { captures: { commande: { ...sentence, after: 'Réf 2024 : ' } } },
          ]);

          const result = await generateResolution({ scenario, driver: new Driver(screen()), provider });

          assert.equal(result.status, 'complete', JSON.stringify(result.steps));
          assert.equal(provider.requests.length, 2);
          assert.deepEqual(result.resolution.steps['s1']?.captures?.['commande'], proposed);
          assert.deepEqual(result.steps[0]?.warnings, []);
          assert.equal(result.steps[0]?.notes?.length, 1);
        });
      }
    }

    /**
     * La question du texte entier part d'abord, telle qu'en 0.5.0, sur les seules
     * captures que 0.5.0 interroge : la borne juste du statut est retenue, même
     * quand la réponse à la position est écartée ensuite (revue #49, v2 round 1
     * #2 et #3). En 0.5.0 : statut borné, aucun signalement, en deux appels.
     */
    for (const Driver of [Aligned, Screen]) {
      it(`la question du texte entier part d'abord, sur les captures de 0.5.0, et sa borne reste (${Driver.name})`, async () => {
        const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      commande: le numéro de commande\n      statut: le statut\n');
        const screen = () =>
          page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'Réf client : CMD-1042'), node('text', 'Statut : expédiée'));
        const commande = { from: { role: 'text', nth: 0 }, extract: 'text' };
        const statut = { from: { role: 'text', name: { contains: 'Statut' } }, extract: 'text' };
        const provider = new ScriptedProvider([
          { captures: { commande, statut } },
          { captures: { statut: { ...statut, after: 'Statut : ' } } },
          { captures: { commande: { from: { role: 'text', name: { contains: 'Réf' } }, extract: 'text' }, statut: { ...statut, after: 'Statut : ' } } },
        ]);

        const result = await generateResolution({ scenario, driver: new Driver(screen()), provider });

        assert.equal(result.status, 'complete', JSON.stringify(result.steps));
        assert.equal(provider.requests.length, 3);
        const wholeQuestion = text(provider.requests[1]);
        assert.match(wholeQuestion, /capture "statut" read the whole text "Statut : expédiée"/);
        assert.equal(wholeQuestion.includes('located by position only'), false);
        assert.equal(wholeQuestion.includes('capture "commande" read'), false);
        assert.match(text(provider.requests[2]), /capture "commande" is located by position only, and read "0"/);
        assert.deepEqual(result.resolution.steps['s1']?.captures, { commande, statut: { ...statut, after: 'Statut : ' } });
        assert.deepEqual(result.steps[0]?.warnings, []);
        assert.deepEqual(result.steps[0]?.notes, [located('commande', '"0" from text "0", inside link "Panier 0"', 'le numéro de commande')]);
      });
    }

    /**
     * Une autre capture de l'étape, qui situe son élément par la capture
     * interrogée (`{{article}}`), la suit : une réponse qui changerait ce qu'elle
     * lit n'est pas retenue. Sinon le titre lisait « Chaise longue », un texte
     * entier, et un signalement s'ajoutait, ou celui de 0.5.0 se taisait (revue
     * #49, v2 round 1 #4).
     */
    for (const Driver of [Aligned, Screen]) {
      for (const [label, first, inside, warnings] of [
        ['n\'ajoute pas de signalement', 'Tabouret', 'Chaise', []],
        [
          'ne tait pas celui de 0.5.0',
          'Chaise',
          'Tabouret',
          ['capture "titre" reads the whole text "Chaise longue": if the value is only part of it, bound it with "after" and "before"'],
        ],
      ] as const) {
        it(`une réponse qui changerait une capture qui la cite n'est pas retenue, et ${label} (${Driver.name})`, async () => {
          const scenario = parseScenario("id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      article: l'article choisi\n      titre: le titre de l'article\n");
          const screen = () =>
            page(node('text', first), node('group', 'Sélection', [node('text', inside)]), node('heading', 'Tabouret'), node('heading', 'Chaise longue'));
          const article = { from: { role: 'text', nth: 0 }, extract: 'text' };
          const titre = { from: { role: 'heading', name: { contains: '{{article}}' } }, extract: 'text' };
          const provider = new ScriptedProvider([
            { captures: { article, titre } },
            { captures: { article: { from: { role: 'text', within: { role: 'group', name: 'Sélection' } }, extract: 'text' } } },
          ]);

          const result = await generateResolution({ scenario, driver: new Driver(screen()), provider, attemptsPerStep: 1 });

          assert.equal(result.status, 'complete', JSON.stringify(result.steps));
          assert.equal(provider.requests.length, 2);
          assert.deepEqual(result.resolution.steps['s1']?.captures, { article, titre });
          assert.deepEqual(result.steps[0]?.warnings, warnings);
          assert.deepEqual(result.steps[0]?.notes, [located('article', `"${first}" from text "${first}"`, "l'article choisi")]);
        });
      }
    }

    it('une réponse qui soulèverait une question n\'est pas retenue, et la question ne part pas comme un refus', async () => {
      const key = 'le message cite le stock {{stock}}';
      const scenario = parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    capture:\n      stock: le stock\n    expect: ${JSON.stringify(key)}\n`);
      const screen = () => page(node('link', 'Panier 0', [node('text', '0')]), node('group', 'Stock', [node('text', '7')]), node('text', 'Il reste 7 articles'));
      const literal = { check: 'textContains', target: { role: 'text', name: { contains: 'Il reste' } }, value: '7' };
      const position = { from: { role: 'text', nth: 0 }, extract: 'number' };
      // Lu dans le stock, « 7 » est trop court pour dire si le littéral est la capture : une question.
      const provider = new ScriptedProvider([
        { captures: { stock: position }, assertions: { [key]: literal } },
        { captures: { stock: { from: { role: 'text', within: { role: 'group', name: 'Stock' } }, extract: 'number' } } },
      ]);

      const result = await generateResolution({ scenario, driver: new Aligned(screen()), provider });

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.equal(provider.requests.length, 2);
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['stock'], position);
      assert.deepEqual(result.steps[0]?.warnings, []);
    });

    describe('une capture qui lit un texte entier n\'est pas interrogée : la question de 0.5.0 part seule', () => {
      const screen = () => page(node('link', 'Panier 0', [node('text', '0')]), node('text', 'Livraison offerte'), node('group', 'Fiche', [node('text', '129 €')]));
      const position = { from: { role: 'text', nth: 1 }, extract: 'text' };
      const LIVRAISON = located('prix', '"Livraison offerte" from text "Livraison offerte"', 'le prix affiché');
      for (const Driver of [Aligned, Screen]) {
        it(`confirmée par la question du texte entier, sans signalement (${Driver.name})`, async () => {
          // Une réponse à la position, si elle partait, serait retenue.
          const provider = new ScriptedProvider([{ captures: { prix: position } }, { captures: { prix: position } }, { captures: { prix: right } }]);

          const result = await generateResolution({ scenario: reading, driver: new Driver(screen()), provider });

          assert.equal(result.status, 'complete', JSON.stringify(result.steps));
          assert.equal(provider.requests.length, 2);
          assert.match(text(provider.requests[1]), /capture "prix" read the whole text "Livraison offerte"/);
          assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], position);
          assert.deepEqual(result.steps[0]?.warnings, []);
          assert.deepEqual(result.steps[0]?.notes, [LIVRAISON]);
        });

        it(`sans tour pour la question du texte entier, signalée comme en 0.5.0 (${Driver.name})`, async () => {
          const provider = new ScriptedProvider([{ captures: { prix: position } }, { captures: { prix: right } }]);

          const result = await generateResolution({ scenario: reading, driver: new Driver(screen()), provider, attemptsPerStep: 1 });

          assert.equal(result.status, 'complete', JSON.stringify(result.steps));
          assert.equal(provider.requests.length, 1);
          assert.deepEqual(result.resolution.steps['s1']?.captures?.['prix'], position);
          assert.deepEqual(result.steps[0]?.warnings, [
            'capture "prix" reads the whole text "Livraison offerte": if the value is only part of it, bound it with "after" and "before"',
          ]);
          assert.deepEqual(result.steps[0]?.notes, [LIVRAISON]);
        });
      }
    });
  });

  describe('avec un secret', () => {
    const MAIL = 'jdupont@example.test';
    async function withMail<T>(run: () => Promise<T>, value = MAIL): Promise<T> {
      process.env['QAI_CAPTURE_MAIL'] = value;
      try {
        return await run();
      } finally {
        delete process.env['QAI_CAPTURE_MAIL'];
      }
    }
    const login = (capture: string) =>
      parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    do: saisir le courriel QAI_CAPTURE_MAIL\n    capture:\n      ${capture}\n`);
    const fill = { kind: 'fill', target: { primary: { role: 'textbox', name: 'Courriel' } }, value: '{{env.QAI_CAPTURE_MAIL}}' };

    it('refuse un nom qui porte une part du secret, que l\'écran montre en clair', async () => {
      const screen = (acted: readonly Action[]) =>
        page(
          node('textbox', 'Courriel'),
          node('link', 'Panier 0', [node('text', '0')]),
          ...(acted.length > 0 ? [node('group', 'Bonjour jdupont', [node('text', 'Solde 42 €')])] : []),
        );
      const greeted = { from: { role: 'text', within: { role: 'group', name: 'Bonjour jdupont' } }, extract: 'number' };
      const fixed = { from: { role: 'text', within: { role: 'group', name: { contains: 'Bonjour' } } }, extract: 'number' };
      const provider = new ScriptedProvider([
        { actions: [fill], captures: { solde: { from: { role: 'text', nth: 0 }, extract: 'number' } } },
        { captures: { solde: greeted } },
        { captures: { solde: fixed } },
      ]);

      const result = await withMail(() => generateResolution({ scenario: login('solde: le solde du compte'), driver: new Aligned(screen), provider }));

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.ok(text(provider.requests[2]).includes('capture "solde": a name holds part of a secret'), text(provider.requests[2]));
      assert.deepEqual(result.resolution.steps['s1']?.captures?.['solde'], fixed);
      assert.equal(JSON.stringify(provider.requests).includes(MAIL), false);
    });

    it('masque dans la question une valeur lue qui vient du secret', async () => {
      const screen = (acted: readonly Action[]) =>
        page(node('textbox', 'Courriel', [], { value: acted.length > 0 ? MAIL : '' }), node('link', 'Panier 0', [node('text', '0')]), ...(acted.length > 0 ? [node('text', MAIL)] : []));
      const provider = new ScriptedProvider([{ actions: [fill], captures: { lu: { from: { role: 'text', nth: 1 }, extract: 'text' } } }, { captures: { lu: { from: { role: 'text', nth: 1 }, extract: 'text' } } }]);

      const result = await withMail(() => generateResolution({ scenario: login('lu: le courriel affiché'), driver: new Aligned(screen), provider }));

      assert.equal(result.status, 'complete', JSON.stringify(result.steps));
      assert.match(text(provider.requests[1]), /capture "lu" is located by position only, and read "\[secret\]" from text "\[secret\]"/);
      assert.equal(JSON.stringify(provider.requests).includes('jdupont'), false);
      assert.equal(JSON.stringify(result.steps).includes('jdupont'), false, 'ni dans la note');
    });
  });

  it('compte ses appels dans le budget, et un budget épuisé ne fait pas échouer l\'étape', async () => {
    const pricing = { inputPerMTok: 1, outputPerMTok: 1 };

    const counted = new BudgetedProvider(new ScriptedProvider([{ captures: { prix: badge } }, { captures: { prix: right } }]), pricing, {});
    await generateResolution({ scenario: reading, driver: new Aligned(tree()), provider: counted });
    assert.equal(counted.spend.calls, 2);

    const capped = new BudgetedProvider(new ScriptedProvider([{ captures: { prix: badge } }]), pricing, { maxCalls: 1 });
    const result = await generateResolution({ scenario: reading, driver: new Aligned(tree()), provider: capped });
    assert.equal(result.status, 'complete');
    assert.equal(capped.spend.calls, 1);
    assert.deepEqual(result.steps[0]?.warnings, []);
    assert.deepEqual(result.steps[0]?.notes, [located('prix', BADGE_READ, 'le prix affiché')]);
  });
});
