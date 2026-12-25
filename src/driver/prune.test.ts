import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright';
import states from '../../examples/states-example.ts';
import { counted, evaluateCheck } from '../engine/assert.ts';
import { marksOnly, matchNodes } from '../engine/match.ts';
import { runScenario } from '../engine/run.ts';
import { node } from '../engine/fixtures.ts';
import { renderTree } from '../generate/render.ts';
import { loadResolution } from '../resolution/load.ts';
import type { Check } from '../resolution/types.ts';
import { loadScenario } from '../scenario/load.ts';
import { FakeAppium, FIXTURES, fixture } from './ios/fake-appium.ts';
import { IosDriver } from './ios/IosDriver.ts';
import { readScreen } from './ios/source.ts';
import { derivesPruned, legible, perceptible, pruneInteractive } from './prune.ts';
import type {
  Action,
  Driver,
  LaunchTarget,
  Locator,
  ObserveOptions,
  PreparedState,
  ResolvedTarget,
  UINode,
  UISnapshot,
} from './types.ts';
import { serveObservation, type ObservationServer } from './web/observation-pages.ts';
import { PlaywrightWebDriver } from './web/PlaywrightWebDriver.ts';
import { ENTRANCES, pendingImportHead, PREHIDDEN, serveStyles, unreadable, unreadableHeads } from './web/visibility-pages.ts';

function everyNode(root: UINode): UINode[] {
  return [root, ...root.children.flatMap(everyNode)];
}

/** Un écran lu des deux façons : l'arbre tiré du complet, et celui que le pilote élague. */
interface Pair {
  /** The full tree `derived` was drawn from. */
  full: UINode;
  derived: UINode;
  pruned: UINode;
}

function assertSame(pairs: readonly Pair[], where: string): void {
  for (const [index, { full, derived, pruned }] of pairs.entries()) {
    assert.deepStrictEqual(derived, pruned, `${where}, screen ${index}`);
    // Ce qui part au modèle, à l'octet près.
    assert.equal(renderTree(derived), renderTree(pruned), `${where}, screen ${index}`);
    // What a count counts follows the same rules: checked wherever the pruning is.
    assertCountedOnFull(full, pruned, `${where}, screen ${index}`);
  }
}

/** Locators drawn from a tree, without `nth`: each role, name and name fragment, alone and within each container above. */
function locatorsOf(root: UINode): Locator[] {
  const out = new Map<string, Locator>();
  const add = (locator: Locator): void => {
    out.set(JSON.stringify(locator), locator);
  };
  const own = (each: UINode): Locator[] => {
    if (each.name === '') return [{ role: each.role }];
    const word = each.name.split(/\s+/).find((part) => part !== '');
    return [
      { role: each.role },
      { role: each.role, name: each.name },
      { name: each.name },
      ...(word === undefined ? [] : [{ role: each.role, name: { contains: word } }]),
    ];
  };
  const walk = (current: UINode, above: readonly Locator[]): void => {
    for (const child of current.children) {
      for (const locator of own(child)) {
        add(locator);
        for (const within of above) add({ ...locator, within });
      }
      const container: Locator = child.name === '' ? { role: child.role } : { role: child.role, name: child.name };
      // Each container above alone, and the whole chain down to this one.
      const chain = above.at(-1);
      walk(child, [...above.slice(0, -1), container, chain === undefined ? container : { ...container, within: chain }]);
    }
  };
  walk(root, []);
  return [...out.values()];
}

/**
 * Every match counted on the pruned tree is counted on the full one.
 *
 * `countAtLeast` counts the matches `counted` keeps. Generation judges a count
 * on the pruned tree, replay on the full one, both read with zones: for a
 * count accepted at generation to stay green at replay on the same screen,
 * whatever counts on the pruned tree must count on the full tree. Checked
 * node by node (each node of the pruned tree is, under the same id, role and
 * name, a node of the full tree that shows something), then through
 * `matchNodes` and `counted` themselves, on locators drawn from the pruned
 * tree. The root aside: it is kept whatever it shows, and a count on it is
 * refused.
 *
 * One kind of node is on the pruned tree and is counted on neither: one that
 * only a name nobody sees keeps there (a zero-width character, the whole
 * text of a skeleton row). The pruning does not read what a name is made of;
 * the count does (`legible`). So the rule is checked against the pruning of
 * the same tree with those names erased.
 *
 * Locators carry no `nth`: a position designates another element on each
 * tree, which generation refuses on its own (see trees.test.ts).
 */
function assertCountedOnFull(full: UINode, pruned: UINode, where: string): void {
  const told = (each: UINode): string => `${where}: ${each.role} "${each.name}" (${each.id})`;
  const sources = new Map(everyNode(full).map((each) => [each.id, each] as const));
  const seen = new Map<UINode, boolean>();
  const holdsBlankName = (each: UINode): boolean => (each.name !== '' && !legible(each.name)) || each.children.some(holdsBlankName);
  for (const shown of everyNode(pruned).slice(1)) {
    const source = sources.get(shown.id);
    assert.ok(source !== undefined, `${told(shown)} is on the pruned tree only`);
    assert.deepEqual([source.role, source.name], [shown.role, shown.name], told(shown));
    assert.ok(
      perceptible(source, seen) || holdsBlankName(shown),
      `${told(shown)} is on the pruned tree, and would not be counted on the full one`,
    );
    // Whatever keeps it there, what counts on the pruned tree counts on the full one.
    if (perceptible(shown, seen)) assert.ok(perceptible(source, seen), `${told(shown)} counts on the pruned tree, not on the full one`);
  }
  // And no wider than the pruning, the value aside: a node of the full tree
  // shows something exactly when it or something under it stays on the pruned
  // tree once the names nobody sees are erased, or is visible and carries a
  // value. The same holds on the pruned tree itself.
  const erased = (each: UINode): UINode => ({ ...each, name: legible(each.name) ? each.name : '', children: each.children.map(erased) });
  const keptIds = new Set(everyNode(pruneInteractive(erased(pruned))).map((each) => each.id));
  const exact = (each: UINode): boolean => {
    let expected = keptIds.has(each.id) || (each.state.visible && legible(each.value));
    for (const child of each.children) if (exact(child)) expected = true;
    assert.equal(perceptible(each, seen), expected, `${told(each)}: shows something, against what the pruning keeps`);
    return expected;
  };
  for (const child of full.children) exact(child);
  for (const child of pruned.children) exact(child);
  for (const locator of locatorsOf(pruned)) {
    const onPruned = matchNodes(pruned, locator).filter((each) => each !== pruned);
    const onFull = new Set(counted(matchNodes(full, locator)).map((each) => each.id));
    const shown = counted(onPruned);
    for (const each of shown) {
      assert.ok(onFull.has(each.id), `${told(each)} matches ${JSON.stringify(locator)} on the pruned tree, and is not counted on the full one`);
    }
    // On the pruned tree itself, every match counts but one kept by a name
    // nobody sees: the number generation judges is the number of matches shown.
    assert.equal(shown.length, onPruned.filter((each) => !holdsBlankName(each) || perceptible(each, seen)).length, `${where}: ${JSON.stringify(locator)}`);
  }
}

/**
 * Trois lectures, complet, élagué, complet : la comparaison ne vaut que si les
 * deux complets sont identiques, c'est-à-dire si rien n'a bougé entre elles.
 */
async function readBoth(driver: Driver): Promise<Pair> {
  for (let tries = 0; tries < 5; tries += 1) {
    const full = (await driver.observe()).root;
    const pruned = (await driver.observe({ interactiveOnly: true })).root;
    const again = (await driver.observe()).root;
    if (isDeepStrictEqual(full, again)) return { full, derived: pruneInteractive(full), pruned };
  }
  return assert.fail('the screen never held still for three readings');
}

/** Le pilote du rejeu, qui lit aussi chaque écran observé des deux façons. */
class Comparing implements Driver {
  readonly pairs: Pair[] = [];
  readonly #inner: PlaywrightWebDriver;

  constructor(inner: PlaywrightWebDriver) {
    this.#inner = inner;
  }

  get platform() {
    return this.#inner.platform;
  }
  get capabilities() {
    return this.#inner.capabilities;
  }
  launch(target: LaunchTarget): Promise<void> {
    return this.#inner.launch(target);
  }
  applyState(state: PreparedState): Promise<void> {
    return this.#inner.applyState(state);
  }
  async observe(options?: ObserveOptions): Promise<UISnapshot> {
    const snapshot = await this.#inner.observe(options);
    this.pairs.push(await readBoth(this.#inner));
    return snapshot;
  }
  resolve(target: ResolvedTarget) {
    return this.#inner.resolve(target);
  }
  act(action: Action): Promise<void> {
    return this.#inner.act(action);
  }
  settle(timeoutMs?: number): Promise<void> {
    return this.#inner.settle(timeoutMs);
  }
  takePendingDialogs(): number {
    return this.#inner.takePendingDialogs();
  }
  drainObservations() {
    return this.#inner.drainObservations();
  }
  dispose(): Promise<void> {
    return this.#inner.dispose();
  }
}

/** Ce que sert `fixtures/serve.mjs`, endpoint de la boutique compris. */
async function serve(app: string, bug?: string): Promise<{ server: Server; url: string }> {
  const source = await readFile(`fixtures/${app}/index.html`, 'utf8');
  const page =
    bug === undefined ? source : source.replace('<head>', `<head><script>window.__QAI_BUG=${JSON.stringify(bug)}</script>`);
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/api/recommandations')) {
      const broken = bug === 'reco-500';
      response.writeHead(broken ? 500 : 200, { 'content-type': 'application/json' });
      response.end(broken ? '{"erreur":"service indisponible"}' : '["Tapis de souris","Repose-poignets"]');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
}

/** Les dossiers d'exemples et leur application, comme dans examples.test.ts. */
const FOLDERS: Record<string, string> = { examples: 'shop', 'examples/library': 'library' };

describe('pruneInteractive', () => {
  it('ne modifie pas l\'arbre reçu, et descend l\'identifiant de test d\'un emballage aplati', () => {
    const leaf = node('button', 'Valider');
    const inner = node('group', '', [leaf], { testId: 'inner' });
    const outer = node('group', '', [inner], { testId: 'outer' });
    const root = node('group', 'page', [outer, node('group', '', [], { state: { visible: false } })]);
    const copy = structuredClone(root);

    const pruned = pruneInteractive(root);

    assert.deepStrictEqual(root, copy);
    assert.deepStrictEqual(pruned.children, [{ ...leaf, testId: 'inner' }]);
  });

  it('ne dérive que pour les `observe` des pilotes intégrés', () => {
    const web = new PlaywrightWebDriver(() => chromium.launch());
    const ios = new IosDriver({ serverUrl: 'http://127.0.0.1:1' });
    class Rewritten extends PlaywrightWebDriver {
      override async observe(options?: ObserveOptions): Promise<UISnapshot> {
        return super.observe(options);
      }
    }
    const wrapped = new Comparing(web);

    assert.equal(derivesPruned(web), true);
    assert.equal(derivesPruned(ios), true);
    assert.equal(derivesPruned(new Rewritten(() => chromium.launch())), false);
    assert.equal(derivesPruned(wrapped), false);
  });
});

describe('l\'arbre élagué tiré du complet, sur un vrai navigateur', () => {
  const servers: Server[] = [];

  after(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  async function launched(url: string): Promise<Comparing> {
    const driver = new Comparing(new PlaywrightWebDriver(() => chromium.launch()));
    await driver.launch({ entry: url, viewport: { width: 1280, height: 800 } });
    return driver;
  }

  for (const [folder, app] of Object.entries(FOLDERS)) {
    it(`rend exactement ce qu'élague le pilote, à chaque écran des parcours de ${folder}/`, { timeout: 120_000 }, async () => {
      const { server, url } = await serve(app);
      servers.push(server);
      const files = (await readdir(folder)).filter((file) => file.endsWith('.qai.yaml')).sort();
      assert.ok(files.length > 0);

      for (const file of files) {
        const scenario = await loadScenario(join(folder, file));
        const resolution = await loadResolution(join(folder, '.qai/resolutions', `${scenario.id}.web.json`));
        const driver = await launched(url);
        try {
          if (scenario.given !== undefined) {
            await driver.applyState(await states.prepare({ scenarioId: scenario.id, baseUrl: url, given: scenario.given }));
          }
          const report = await runScenario({ scenario, resolution, driver, baseUrl: url, assertTimeoutMs: 0 });
          assert.equal(report.status, 'passed', `${file}: ${JSON.stringify(report.steps)}`);
          assert.ok(driver.pairs.length >= scenario.steps.length, file);
          assertSame(driver.pairs, file);
        } finally {
          await driver.dispose();
        }
      }
    });
  }

  // Les variantes de la démo changent des libellés et des listes : d'autres arbres.
  for (const bug of ['rename-add', 'rename-guest', 'guest-confirm', 'reco-500']) {
    it(`et sur la boutique altérée « ${bug} »`, { timeout: 60_000 }, async () => {
      const { server, url } = await serve('shop', bug);
      servers.push(server);
      const scenario = await loadScenario('examples/checkout-guest.qai.yaml');
      const resolution = await loadResolution('examples/.qai/resolutions/checkout-guest.web.json');
      const driver = await launched(url);
      try {
        await runScenario({ scenario, resolution, driver, baseUrl: url, assertTimeoutMs: 0 });
        assert.ok(driver.pairs.length > 0);
        assertSame(driver.pairs, bug);
      } finally {
        await driver.dispose();
      }
    });
  }

  /** Chaque règle de l'élagage, et ce qui la contourne. */
  const EDGES = `<!doctype html><html lang="en"><body>
    <h2>Account</h2>
    <div style="display:contents"><h1>Welcome back</h1><p>Your orders</p></div>
    <div style="display:contents"><p>Alone in a box-less wrapper</p></div>
    <div style="opacity:0"><p>Transparent A</p><p>Transparent B</p></div>
    <div style="height:0;overflow:hidden"><p>Collapsed A</p><p>Collapsed B</p></div>
    <div style="float:none"><div style="float:left">Float A</div><div style="float:left">Float B</div></div>
    <div data-testid="outer"><div data-testid="inner"><div><button>Deep</button></div></div></div>
    <div data-testid="kept"><span data-testid="own">Own id</span></div>
    <div aria-label="Named leaf" style="width:10px;height:10px"></div>
    <div title="Titled leaf"></div>
    <span role="img" aria-label="icon"></span>
    <span style="display:inline-block;width:8px;height:8px;background:red"></span>
    <p aria-hidden="true">Hidden from accessibility</p>
    <p style="visibility:hidden">Invisible text</p>
    <p style="display:none">Not displayed</p>
    <img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="4" height="4">
    <ul><li>Only item</li></ul>
    <ul><li>First</li><li>Second</li></ul>
    <table><tr><td>Cell A</td><td></td></tr></table>
    <label>Email <input value="a@b.c"></label>
    <input type="password" aria-label="Secret" value="hunter2">
    <input type="checkbox" aria-label="Agree" checked>
    <select aria-label="Size"><option>S</option><option selected>M</option></select>
    <textarea aria-label="Notes">Some notes</textarea>
    <div role="progressbar" aria-valuenow="40" aria-label="Upload"></div>
    <button disabled>Disabled</button>
    <a>Anchor without href</a>
    <a href="#x"><span><span>Nested link text</span></span></a>
    <div><div><div></div></div></div>
    <div style="width:0;height:0"><span style="display:block;width:20px;height:20px">Escaping a zero box</span></div>
    <button style="opacity:0"><span style="display:inline-block;width:8px;height:8px"></span></button>
    <h3 aria-label="Ghost heading" style="visibility:hidden"><span style="position:absolute;visibility:visible;display:inline-block;width:8px;height:8px"></span></h3>
    <script>document.querySelector('textarea').focus();</script>
  </body></html>`;

  /**
   * Chaque rôle que le collecteur peut déclarer, en feuille sans nom, en feuille
   * nommée et en emballage à enfant unique : une règle de rôle changée d'un côté
   * seulement (l'ensemble interactif, l'exception du groupe nommé, la condition
   * d'aplatissement) change au moins l'un d'eux.
   */
  const ROLES = [
    'button', 'link', 'text', 'heading', 'image', 'textbox', 'searchbox', 'combobox',
    'checkbox', 'radio', 'switch', 'slider', 'list', 'listitem', 'table', 'row',
    'cell', 'tab', 'tablist', 'dialog', 'menu', 'menuitem', 'progressbar', 'alert',
    'group',
  ] as const;
  const BOX = 'style="display:inline-block;width:8px;height:8px"';
  const MATRIX = `<!doctype html><html lang="en"><body>${ROLES.map(
    (role) =>
      `<div role="${role}" data-testid="leaf-${role}" ${BOX}></div>` +
      `<div role="${role}" data-testid="named-${role}" aria-label="Named ${role}" ${BOX}></div>` +
      `<div role="${role}" data-testid="wrap-${role}"><span role="img" aria-label="Inside ${role}" ${BOX}></span></div>`,
  ).join('')}</body></html>`;

  it('rend exactement ce qu\'élague le pilote, pour chaque rôle', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(MATRIX);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const pair = await readBoth(driver);
      const full = (await driver.observe()).root;
      // Chaque cas est bien là, avec son rôle : sinon la comparaison ne prouverait rien.
      const byTestId = new Map(everyNode(full).flatMap((each) => (each.testId === undefined ? [] : [[each.testId, each] as const])));
      for (const role of ROLES) {
        for (const kind of ['leaf', 'named', 'wrap']) {
          const found = byTestId.get(`${kind}-${role}`);
          assert.equal(found?.role, role, `${kind}-${role}`);
          assert.equal(found?.state.visible, true, `${kind}-${role}`);
        }
        assert.equal(byTestId.get(`leaf-${role}`)?.name, '', role);
      }
      assertSame([pair], 'roles');
    } finally {
      await driver.dispose();
    }
  });

  it('rend exactement ce qu\'élague le pilote, sur chaque règle de l\'élagage', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(EDGES);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const pair = await readBoth(driver);
      // Les cas visés sont bien là : sinon la comparaison ne prouverait rien.
      const shown = renderTree(pair.pruned);
      assert.match(shown, /#inner/);
      assert.match(shown, /text "Alone in a box-less wrapper"/);
      assert.doesNotMatch(shown, /Named leaf/);
      assertSame([pair], 'edge cases');
    } finally {
      await driver.dispose();
    }
  });

  /**
   * Les règles de visibilité de l'observation 5, chacune sur un chemin simple
   * et sur un chemin qui ne l'est pas. L'élagage ne relit pas la page : il prend
   * le drapeau `visible` de l'arbre complet, et doit rendre ce que le collecteur
   * élague sous les mêmes règles, y compris quand un emballage n'est visible que
   * par son contenu. Les emballages sont nommés, ou ont deux enfants : leur
   * verdict décide de ce que l'élagage garde, et une règle appliquée autrement
   * dans un mode que dans l'autre casse la comparaison.
   */
  const VISIBILITY = `<!doctype html><html lang="en"><body>
    <h2>Visibility</h2>
    <style>@keyframes enter { from { opacity: 0; } }</style>
    <div role="group" aria-label="Transparent" style="opacity:0"><p>Transparent text</p><button style="position:absolute;top:0">Transparent positioned</button></div>
    <div role="group" aria-label="Faded host" style="opacity:0"><div><dialog id="dlg"><button>Dialog button</button><p>Dialog text</p></dialog></div><p>Behind the dialog</p></div>
    <div role="group" aria-label="Pending entrance" style="animation:enter 1s 600s both"><p>Entering</p><p>Entering too</p></div>
    <div style="overflow:hidden"><div role="group" aria-label="Wider than the viewport" style="opacity:0;width:200vw"><p>Wide content</p><p>Wide content too</p></div></div>
    <div role="group" aria-label="Contents wrapper" style="display:contents"><h1>Inside contents</h1><p>Second line</p></div>
    <div role="group" aria-label="Bare text wrapper" style="display:contents">Bare text in contents</div>
    <button style="display:contents">Contents button</button>
    <button style="display:contents" aria-label="Icon button"><span aria-hidden="true" style="display:inline-block;width:16px;height:16px;background:#333"></span></button>
    <button style="display:contents" aria-label="Empty icon button"><span aria-hidden="true" style="display:inline-block;width:16px;height:16px"></span></button>
    <div role="status" aria-label="Transparent status" style="display:contents"><em style="color:transparent">Transparent ink</em></div>
    <div role="group" aria-label="Masked floats" style="mask-image:linear-gradient(transparent,transparent)"><div style="float:left">Masked A</div><div style="float:left">Masked B</div></div>
    <div style="clear:both"></div>
    <div style="height:220px"><div style="width:200px;height:50px;overflow:hidden;offset-path:path('M100,100');offset-rotate:-90deg"><div role="group" aria-label="Rotated wrapper" style="display:contents"><span style="position:relative;left:160px;top:100px">Rotated away</span></div></div></div>
    <div style="zoom:0.5;width:200px;overflow:hidden"><div role="group" aria-label="Zoomed wrapper" style="display:contents"><span style="position:relative;left:300px;background:#333">Zoomed away</span></div></div>
    <div role="group" aria-label="Collapse wrapper" style="display:contents"><p style="visibility:collapse;background:#333">Collapsed paragraph</p></div>
    <div role="group" aria-label="Floats"><div style="float:left">Float A</div><div style="float:left">Float B</div></div>
    <div style="clear:both"></div>
    <div role="group" aria-label="Clip x" style="height:0;overflow-x:clip"><p>Overflows downward</p><p>Second overflow</p></div>
    <div role="group" aria-label="Hidden parent" style="visibility:hidden"><p>Hidden text</p><p style="visibility:visible">Visible again</p></div>
    <div role="group" aria-label="Accordion" style="height:0;overflow:hidden"><p>Collapsed text</p><button>Collapsed button</button></div>
    <div style="height:0;overflow:hidden;border-top:1px solid"><p>Border clipped</p></div>
    <div style="content-visibility:hidden"><p>Skipped content</p></div>
    <span style="content-visibility:hidden"><b>Inline not skipped</b></span>
    <details><summary>Closed summary</summary><p>Closed content</p><button>Closed button</button></details>
    <details open><summary>Open summary</summary><p>Open content</p></details>
    <button style="display:contents" aria-label="Copy"><link style="display:block;width:40px;height:40px"></button>
    <div role="group" aria-label="Clipper" style="height:0;overflow:hidden">
      <div role="group" aria-label="Between"><span style="position:absolute;top:500px;left:10px">Escaped absolute</span><p>Inside between</p></div>
      <p>Clipped sibling</p>
      <span style="position:fixed;top:520px;left:10px">Escaped fixed</span>
      <div popover="manual" id="pop"><div role="group" aria-label="Popover contents" style="display:contents"><button>Popover button</button><p>Popover text</p></div></div>
    </div>
    <div style="position:relative;height:0;overflow:hidden"><span style="position:absolute;top:0">Contained absolute</span></div>
    <div style="transform:translateX(0);height:0;overflow:hidden"><span style="position:fixed;top:540px">Contained fixed</span></div>
    <div style="height:0;contain:paint"><p>Contained text</p></div>
    <div role="group" aria-label="Transformed floats" style="transform:translateX(0)"><div style="float:left">Float C</div><div style="float:left">Float D</div></div>
    <div style="clear:both"></div>
    <div style="position:absolute;top:600px;left:10px"><div role="group" aria-label="Contents under absolute" style="display:contents"><p>Under absolute</p><p>Under absolute too</p></div></div>
    <div role="button" aria-label="Zero border button" style="display:contents"><div style="width:16px;height:16px;border-style:solid;border-width:0;border-color:#333"></div></div>
    <div role="button" aria-label="Spaced empty button" style="display:contents"> <span style="display:inline-block;width:16px;height:16px"></span> <span style="display:inline-block;width:16px;height:16px"></span> </div>
    <script>
      const define = (name, mode, html) => customElements.define(name, class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode }).innerHTML = html; }
      });
      define('x-collapse', 'open', '<div style="height:0;overflow:hidden"><slot></slot></div>');
      define('x-toast', 'open', '<div style="position:fixed;top:560px;left:10px"><slot></slot></div>');
      define('c-collapse', 'closed', '<div style="height:0;overflow:hidden"><slot></slot></div>');
      define('x-fade', 'open', '<span style="opacity:0"><slot></slot></span>');
    </script>
    <x-fade role="status" aria-label="Faded host text" style="display:contents">Faded bare text</x-fade>
    <div role="group" aria-label="Closed group" style="display:contents"><template shadowrootmode="closed"><div style="height:0;overflow:hidden"><slot></slot></div></template><p>Closed group A</p><p>Closed group B</p></div>
    <div style="height:0;overflow:hidden"><div style="height:300px">filler</div><div><template shadowrootmode="closed"><div style="position:absolute;top:640px;left:10px"><slot></slot></div></template><p>Closed escape</p><p>Closed escape too</p></div></div>
    <x-collapse role="group" aria-label="Shadow collapse" style="display:block"><p>Shadow collapsed</p><p>Shadow collapsed too</p></x-collapse>
    <div style="height:0;overflow:hidden"><x-toast><p>Shadow toast</p></x-toast></div>
    <c-collapse role="group" aria-label="Closed host" style="display:block"><p>Closed slotted</p><button>Closed slotted button</button></c-collapse>
    <div style="height:0;overflow:hidden"><div><template shadowrootmode="closed"><div style="position:fixed;top:580px;left:10px"><slot></slot></div></template><p>Closed declarative</p><p>Closed declarative too</p></div></div>
    <button style="opacity:0">Transparent own text</button>
    <div style="height:30px;overflow:hidden"><div role="group" aria-label="Shifted out" style="display:contents"><p style="position:relative;top:200px;margin:0">Shifted A</p><p style="position:relative;top:200px;margin:0">Shifted B</p></div></div>
    <div role="heading" aria-label="Hidden link" style="display:contents"><span aria-hidden="true" style="display:contents"><link style="display:block;width:40px;height:40px"></span></div>
    <div role="button" aria-label="Border button" style="display:contents"><div style="width:16px;height:16px;border:2px solid #333"></div></div>
    <div role="button" aria-label="Clip text button" style="display:contents"><div style="width:16px;height:16px;background:#333;background-clip:text;color:transparent"></div></div>
    <div role="button" aria-label="Clipped fill button" style="display:contents"><div style="width:0;height:0;border:8px solid transparent;background:#333;background-clip:padding-box"></div></div>
    <div role="button" aria-label="Border image button" style="display:contents"><div style="width:16px;height:16px;border:4px solid #333;border-image:linear-gradient(transparent,transparent) 1"></div></div>
    <div role="button" aria-label="Image button" style="display:contents"><img alt="" width="16" height="16" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Crect width='16' height='16' fill='%23333'/%3E%3C/svg%3E"></div>
    <div role="button" aria-label="Background image button" style="display:contents"><div style="width:16px;height:16px;background-image:linear-gradient(#333,#333)"></div></div>
    <div role="button" aria-label="Field button" style="display:contents"><input aria-label="Field inside" style="border:0;background:transparent;outline:none"></div>
    <div role="button" aria-label="Nested contents" style="display:contents"><span style="display:contents">Bare nested</span></div>
    <div style="height:30px;overflow:hidden"><div role="button" aria-label="Shifted box" style="display:contents"><div style="position:relative;top:200px;width:16px;height:16px;background:#333"></div></div></div>
    <div style="height:30px;overflow:hidden"><div role="button" aria-label="Inside box" style="display:contents"><div style="width:16px;height:16px;background:#333"></div></div></div>
    <div role="button" aria-label="Under transparent contents" style="display:contents"><span style="display:contents;opacity:0"><em style="display:inline-block;width:16px;height:16px;background:#333"></em></span></div>
    <div role="button" aria-label="Under opaque contents" style="display:contents"><span style="display:contents"><em style="display:inline-block;width:16px;height:16px;background:#333"></em></span></div>
    <div style="width:30px;overflow:hidden;white-space:nowrap"><div role="button" aria-label="Shifted right" style="display:contents"><span style="position:relative;left:200px">Right text</span></div></div>
    <div style="width:30px;overflow:hidden;white-space:nowrap"><div role="button" aria-label="Inside right" style="display:contents"><span>Inside text</span></div></div>
    <div style="scale:0.5"><div role="button" aria-label="Scaled" style="display:contents"><span>Scaled text</span></div></div>
    <div style="transform-style:preserve-3d"><div role="button" aria-label="Preserve 3D" style="display:contents"><span>3D text</span></div></div>
    <div><div role="button" aria-label="Unscaled" style="display:contents"><span>Unscaled text</span></div></div>
    <svg width="200" height="30"><g opacity="0"><foreignObject width="200" height="30"><div role="button" aria-label="In faded svg" style="width:100px;height:20px">x</div></foreignObject></g></svg>
    <div role="button" aria-label="Hidden painted link" style="display:contents"><span aria-hidden="true" style="display:contents"><link style="display:block;width:40px;height:40px;background:#333"></span></div>
    <div role="button" aria-label="Hidden painted box" style="display:contents"><span aria-hidden="true" style="display:contents"><em style="display:block;width:40px;height:40px;background:#333"></em></span></div>
    <fieldset style="width:0;min-width:0;padding:0;margin:0;border:0;overflow:hidden"><legend><button>Legend button</button></legend><p>Fieldset text</p><p>Fieldset text too</p></fieldset>
    <p>Reading <span style="opacity:0"><ruby>Base<rt>Inline ruby reading</rt></ruby></span></p>
    <div style="opacity:0"><ruby>Base<rt>Block ruby reading</rt></ruby></div>
    <p>Reading <ruby>Base<rt style="opacity:0">Own ruby reading</rt></ruby></p>
    <details><summary>Closed two</summary><div role="group" aria-label="In closed details" style="display:contents"><p>Closed A</p><p>Closed B</p></div></details>
    <style>#filtered::details-content { filter: opacity(0); }</style>
    <details id="filtered" open><summary>Filtered</summary><div role="group" aria-label="Filtered content" style="display:contents"><p>Filtered A</p><p>Filtered B</p></div></details>
    <div style="opacity:0"><div id="closed-popover"><p>Closed popover</p><p>Closed popover too</p></div></div>
    <script>
      const popover = document.getElementById('closed-popover').attachShadow({ mode: 'closed' });
      popover.innerHTML = '<div popover="manual" style="top:620px;left:10px;margin:0"><slot></slot></div>';
      popover.querySelector('div').showPopover();
    </script>
    <div role="group" aria-label="Revealed on scroll" style="opacity:0"><p>Below the fold</p><p>Below the fold too</p></div>
    <div role="group" aria-label="Faded bare text" style="opacity:0"><span style="display:contents">Faded bare A</span> <span style="display:contents">Faded bare B</span><div style="height:0">Faded overflow</div></div>
    <div style="position:fixed;top:0;left:700px;width:400px">
      <div style="opacity:0"><dialog id="leaving" style="transition:overlay 600s allow-discrete,display 600s allow-discrete"><p>Leaving dialog</p></dialog></div>
      <p>Reading <span style="opacity:0"><ruby>Base<rt>Resting ruby reading</rt></ruby></span></p>
      <svg width="200" height="30"><g opacity="0"><foreignObject width="200" height="30"><div role="button" aria-label="In resting faded svg" style="width:100px;height:20px">x</div></foreignObject></g></svg>
      <div role="group" aria-label="Taller than the viewport" style="opacity:0;height:150vh"><p>Tall A</p><p>Tall B</p></div>
    </div>
    <div style="position:fixed;top:100px;left:-50px;width:300px"><div role="group" aria-label="Left of the viewport" style="opacity:0"><p style="margin:0">Left A</p><p style="margin:0">Left B</p></div></div>
    <div style="position:fixed;top:-30px;left:300px;width:300px"><div role="group" aria-label="Above the viewport" style="opacity:0"><p style="margin:0">Above A</p><p style="margin:0">Above B</p></div></div>
    <div style="position:fixed;top:600px;left:300px;width:300px"><div role="group" aria-label="Lowest quarter" style="opacity:0"><p style="margin:0">Lowest A</p><p style="margin:0">Lowest B</p></div></div>
    <nav style="width:0;overflow:hidden"><div role="group" aria-label="Zero width clipper" style="width:240px"><p>Clipped across</p><p>Clipped across too</p></div></nav>
    <div role="group" aria-label="Above the origin" style="display:contents"><p style="position:relative;top:-3000px;margin:0;background:#333">Origin A</p><p style="position:relative;top:-3000px;margin:0;background:#333">Origin B</p></div>
    <div role="group" aria-label="Slash ink" style="display:contents"><em style="color:color(srgb 0 0 0 / 0)">Slash ink A</em><em style="color:oklch(0.5 0.1 30 / 0)">Slash ink B</em></div>
    <script>
      const leaving = document.getElementById('leaving');
      leaving.showModal();
      leaving.close();
      document.getElementById('pop').showPopover();
      document.getElementById('dlg').showModal();
    </script>
  </body></html>`;

  /** Le verdict de chaque nom, sur un arbre : absent de l'arbre, il est invisible. */
  function verdicts(root: UINode): Map<string, boolean> {
    const out = new Map<string, boolean>();
    for (const each of everyNode(root)) if (each.name !== '') out.set(each.name, (out.get(each.name) ?? false) || each.state.visible);
    return out;
  }

  /** Le jugement attendu de chaque règle, sur un chemin simple ou non. */
  const JUDGED: Record<string, boolean> = {
    // Montrés par leur contenu, au bout d'un chemin simple.
    'Contents wrapper': true, 'Bare text wrapper': true, 'Contents button': true, 'Icon button': true,
    // Jamais par une boîte qui ne peint rien.
    'Empty icon button': false, 'Transparent status': false,
    Floats: true, 'Clip x': true, 'Hidden parent': true, 'Visible again': true, 'Hidden text': false,
    // Cachés par une règle sûre : rognés, transparents, sautés.
    Accordion: false, 'Collapsed text': false, 'Collapsed button': false, 'Border clipped': false,
    Transparent: false, 'Transparent text': false, 'Transparent positioned': false,
    // Une opacité nulle qu'une animation en attente ou un défilement peut lever : le jugement de 0.5.0 en dessous.
    'Pending entrance': false, Entering: true, 'Revealed on scroll': false, 'Below the fold': true,
    'Wider than the viewport': false, 'Wide content': true, 'Taller than the viewport': false, 'Tall A': true,
    'Left of the viewport': false, 'Left A': true, 'Above the viewport': false, 'Above A': true,
    'Lowest quarter': false, 'Lowest A': true,
    // Rien n'est montré à travers un élément transparent, au repos ou non : un texte nu sans boîte, un débordement.
    'Faded bare text': false, 'Faded bare A': false, 'Faded overflow': false,
    'Skipped content': false, 'Inline not skipped': true, 'Closed summary': true, 'Closed content': false,
    'Closed button': false, 'Open content': true, Copy: false,
    Clipper: false, Between: false, 'Inside between': false, 'Clipped sibling': false,
    'Zero width clipper': false, 'Clipped across': false,
    // Un chemin non simple : le jugement de 0.5.0, à l'identique.
    'Escaped absolute': true, 'Escaped fixed': true, 'Popover button': true, 'Popover text': true,
    'Popover contents': false, 'Contained absolute': true, 'Contained fixed': true, 'Contained text': true,
    'Transformed floats': false, 'Contents under absolute': false, 'Under absolute': true,
    'Faded host': false, 'Dialog button': true, 'Dialog text': true, 'Behind the dialog': false,
    // Derrière une frontière shadow : le jugement de 0.5.0.
    'Shadow collapse': false, 'Shadow collapsed': true, 'Shadow toast': true,
    'Closed host': false, 'Closed slotted button': true,
    // Une racine fermée déclarative, que seul Chromium voit : peint ailleurs, le jugement de 0.5.0.
    'Closed declarative': true,
    // Transparent par sa propre opacité, malgré son texte.
    'Transparent own text': false,
    // Un emballage dont le contenu sort d'une boîte qui rogne, ou n'est fait que de balises écartées.
    'Shifted out': false, 'Shifted A': true, 'Hidden link': false,
    // Le contenu d'un <details> fermé, derrière la racine d'agent utilisateur.
    'In closed details': false, 'Closed A': false,
    // Une partie d'agent utilisateur filtrée : l'emballage n'est pas montré, le contenu garde 0.5.0.
    'Filtered content': false, 'Filtered A': true,
    // Une top layer derrière une racine fermée échappe à l'opacité : le jugement de 0.5.0.
    'Closed popover': true,
    // Ce que slotte une racine fermée, que Chromium liste : le jugement de 0.5.0.
    'Closed group': false, 'Closed group A': true, 'Closed escape': true,
    // Une vérification qui décide seule : masque, offset-path tourné, zoom, visibility:collapse, hôte qui estompe.
    'Masked floats': false, 'Rotated wrapper': false, 'Zoomed wrapper': false, 'Collapse wrapper': false,
    'Faded host text': false,
    // Un dialogue qui quitte la top layer y est encore peint, hors de l'opacité de ses ancêtres.
    'Leaving dialog': true,
    // Ce qui peint à coup sûr : une bordure, une couleur sous toute la boîte, jamais une image ni un champ nu.
    'Border button': true, 'Zero border button': false, 'Clip text button': false, 'Clipped fill button': false,
    'Border image button': false, 'Spaced empty button': false,
    'Image button': false, 'Background image button': false, 'Field button': false,
    // Un emballage montré par un autre ; une boîte hors de ce que son rogneur laisse voir, sur chaque axe.
    'Nested contents': true, 'Shifted box': false, 'Inside box': true, 'Shifted right': false, 'Inside right': true,
    // …ou avant l'origine de la page ; une encre transparente écrite avec la barre oblique.
    'Above the origin': false, 'Origin A': true, 'Slash ink': false,
    // Sous un display:contents transparent, rien ne montre l'emballage.
    'Under transparent contents': false, 'Under opaque contents': true,
    // scale et transform-style ne sont pas simples.
    Scaled: false, 'Preserve 3D': false, Unscaled: true,
    // L'opacité d'un groupe SVG n'est pas supposée, même au repos : le jugement de 0.5.0.
    'In faded svg': true, 'In resting faded svg': true,
    // Une balise écartée ne peint pas, même sous aria-hidden ; une boîte, si.
    'Hidden painted link': false, 'Hidden painted box': true,
    // La légende d'un fieldset qui rogne, une annotation ruby sous une opacité nulle : le jugement de 0.5.0.
    'Legend button': true, 'Fieldset text': false, 'Inline ruby reading': true, 'Block ruby reading': true,
    'Own ruby reading': false, 'Resting ruby reading': true,
  };

  it('rend exactement ce qu\'élague le pilote, sur chaque règle de visibilité, simple ou non', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(VISIBILITY);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const pair = await readBoth(driver);
      // Chaque règle a bien jugé, dans les deux arbres : sinon la comparaison ne prouverait rien.
      for (const root of [(await driver.observe()).root, pair.pruned]) {
        const judged = verdicts(root);
        for (const [name, visible] of Object.entries(JUDGED)) {
          if (root === pair.pruned && !judged.has(name)) continue;
          assert.equal(judged.get(name) ?? false, visible, name);
        }
      }
      assertSame([pair], 'visibility');
    } finally {
      await driver.dispose();
    }
  });

  /**
   * Les pages des tests de visibilité : chaque constat de #53 et de sa forme
   * prudente, la CSS exotique, les pièges du banc, les gestes qui lèvent une
   * opacité (une règle de geste, une feuille adoptée, un panneau qui défile, ce
   * que slotte un composant) et une règle de geste illisible.
   */
  for (const page of ['findings.html', 'prudent.html', 'exotic.html', 'traps.html', 'gestures.html', 'unreadable.html']) {
    it(`rend exactement ce qu'élague le pilote, sur fixtures/visibility/${page}`, async () => {
      const html = await readFile(`fixtures/visibility/${page}`, 'utf8');
      const server = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(html);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      const driver = new PlaywrightWebDriver(() => chromium.launch());
      try {
        await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
        assertSame([await readBoth(driver)], page);
      } finally {
        await driver.dispose();
      }
    });
  }

  /**
   * Les règles qui ne décident qu'à certaines conditions, une condition par
   * page : une boîte qui rogne pendant qu'elle ou son parent s'anime, une
   * racine ou un `body` transparents, et chaque façon de rendre une règle de
   * geste illisible, `@import` en attente compris (une règle illisible en
   * masque une autre). Le verdict attendu est vérifié dans l'arbre élagué :
   * sinon la comparaison ne prouverait rien.
   */
  it('rend exactement ce qu\'élague le pilote, sous chaque règle qui ne décide qu\'à certaines conditions', { timeout: 120_000 }, async () => {
    const styles = await serveStyles();
    try {
      const heads = [...unreadableHeads(styles.origin), pendingImportHead(styles.origin)];
      const pages: [label: string, html: string, shown: string[], hidden: string[]][] = [
        ['entrances', ENTRANCES, ['Free shipping this week', 'Members save 10%'], ['Collapsed for good']],
        ...PREHIDDEN.map(([label, html]): [string, string, string[], string[]] => [label, html, ['Payment failed: card declined', 'Pay again'], []]),
        ...heads.map((head): [string, string, string[], string[]] => [head, unreadable(head), ['Veiled'], []]),
      ];
      for (const [label, html, shown, hidden] of pages) {
        const server = createServer((_request, response) => {
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          response.end(html);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        const driver = new PlaywrightWebDriver(() => chromium.launch());
        try {
          await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, viewport: { width: 1280, height: 800 } });
          const pair = await readBoth(driver);
          const visible = (name: string): boolean => everyNode(pair.pruned).some((each) => each.name === name && each.state.visible);
          for (const name of shown) assert.ok(visible(name), `${label}: ${name}`);
          for (const name of hidden) assert.equal(visible(name), false, `${label}: ${name}`);
          assertSame([pair], label);
        } finally {
          await driver.dispose();
        }
      }
    } finally {
      await styles.close();
    }
  });

  /** La racine ne rogne jamais, même en `overflow-y:scroll` : son débordement est celui de la fenêtre. */
  it('rend exactement ce qu\'élague le pilote, sous une racine en overflow-y:scroll', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html lang="en" style="overflow-y:scroll"><body><div style="height:2000px"></div><button style="display:contents">Below the fold</button></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const pair = await readBoth(driver);
      assert.match(renderTree(pair.pruned), /button "Below the fold"/);
      assertSame([pair], 'root');
    } finally {
      await driver.dispose();
    }
  });

  /** `body` ne rogne pas tant que la racine laisse son débordement `visible`. */
  it('rend exactement ce qu\'élague le pilote, sous un body de hauteur nulle en overflow:hidden', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html lang="en"><body style="height:0;overflow:hidden"><div style="float:left"><button>Float</button><p>Text</p></div></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const pair = await readBoth(driver);
      assert.equal(pair.pruned.state.visible, true);
      assert.match(renderTree(pair.pruned), /button "Float"/);
      assertSame([pair], 'body');
    } finally {
      await driver.dispose();
    }
  });

  /**
   * La racine est gardée telle quelle : sans nom et à enfant unique, comme une page
   * d'application montée dans un seul conteneur, ou sans aucun enfant qui reste.
   */
  for (const [label, body, kept] of [
    ['un seul emballage sans nom', '<div id="app"><h1>A</h1><p>B</p><button>Go</button></div><script></script>', 1],
    ['aucun enfant qui reste', '<script></script><p aria-hidden="true">Hidden</p>', 0],
  ] as const) {
    it(`rend exactement ce qu'élague le pilote, sur une racine à ${label}`, async () => {
      const server = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html lang="en"><body>${body}</body></html>`);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      const driver = new PlaywrightWebDriver(() => chromium.launch());
      try {
        await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
        const pair = await readBoth(driver);
        assert.equal(pair.pruned.name, '');
        assert.equal(pair.pruned.children.length, kept);
        if (kept === 1) assert.equal(pair.pruned.children[0]?.children.length, 3);
        assertSame([pair], label);
      } finally {
        await driver.dispose();
      }
    });
  }
});

/**
 * Chaque type que `readScreen` projette, en feuille sans nom, en feuille nommée
 * et en emballage sans nom à enfant unique, plus un emballage qui porte un
 * identifiant de test sans nom affiché : même rôle de garde-fou que la page des
 * rôles sur le web.
 */
const IOS_TYPES = [
  'Button', 'Link', 'StaticText', 'Image', 'Icon', 'TextField', 'SecureTextField', 'TextView',
  'SearchField', 'PickerWheel', 'ComboBox', 'CheckBox', 'RadioButton', 'Switch', 'Toggle', 'Slider',
  'Table', 'CollectionView', 'Cell', 'TabBar', 'Alert', 'Sheet', 'Menu', 'MenuItem',
  'ProgressIndicator', 'ActivityIndicator', 'Other',
];
const IOS_BOX = 'enabled="true" visible="true" x="0" y="0" width="20" height="20"';
const iosElement = (type: string, attributes: string, children = ''): string =>
  `<XCUIElementType${type} type="XCUIElementType${type}" ${attributes} ${IOS_BOX}>${children}</XCUIElementType${type}>`;
const IOS_MATRIX = `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT>${iosElement(
  'Application',
  'name="Matrix" label="Matrix" bundleId="com.example.matrix"',
  iosElement(
    'Window',
    '',
    [
      ...IOS_TYPES.map(
        (type) =>
          iosElement(type, 'label=""') +
          iosElement(type, `label="Named ${type}"`) +
          iosElement(type, 'label=""', iosElement('StaticText', `label="Inside ${type}"`)),
      ),
      // `Button` dans une barre d'onglets, et un texte d'en-tête : deux rôles de plus.
      iosElement('TabBar', 'label="Tabs"', iosElement('Button', 'label=""') + iosElement('Button', 'label="Named tab"')),
      iosElement('StaticText', 'label="" traits="Header"'),
      iosElement('StaticText', 'label="Named header" traits="Header"'),
      // Un identifiant sans nom lisible : l'emballage s'efface et le lègue à son enfant.
      iosElement('Other', 'name=" " label=""', iosElement('StaticText', 'label="Inherits an id"')),
      // …sauf si l'enfant a le sien : il le garde.
      iosElement('Other', 'name=" " label=""', iosElement('Button', 'name="own-id" label="Keeps its id"')),
    ].join(''),
  ),
)}</AppiumAUT>`;

/** Une application sans nom ni libellé, à fenêtre unique : la racine reste la racine. */
const IOS_BARE_ROOT = `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT>${iosElement(
  'Application',
  'bundleId="com.example.bare"',
  iosElement('Window', '', iosElement('StaticText', 'label="Alone"') + iosElement('Button', 'label="Go"')),
)}</AppiumAUT>`;

/**
 * Les règles de visibilité de l'observation 5 sur iOS, là où la géométrie est
 * sans ambiguïté, et les cas douteux qui gardent le jugement de 0.5.0 : une
 * boîte vide rendue par un descendant à l'écran, le rognage déduit sous elle
 * quand XCUITest dit hors de l'écran un élément dont une part non vide du cadre
 * est dans ce que montrent ses ancêtres.
 */
const iosAt = (type: string, attributes: string, box: string, children = ''): string =>
  `<XCUIElementType${type} type="XCUIElementType${type}" ${attributes} enabled="true" ${box}>${children}</XCUIElementType${type}>`;
const at = (y: number, height: number, visible?: boolean, x = 0, width = 390): string =>
  `${visible === undefined ? '' : `visible="${visible}" `}x="${x}" y="${y}" width="${width}" height="${height}"`;
const IOS_VISIBILITY = `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT>${iosAt(
  'Application',
  'name="Visibility" label="Visibility" bundleId="com.example.visibility"',
  at(0, 844, true),
  iosAt(
    'Window',
    '',
    at(0, 844, true),
    [
      // Rendue par ses descendants à l'écran.
      iosAt('Other', 'label="Empty frame"', at(100, 0, true), iosAt('StaticText', 'label="Through an empty frame"', at(100, 20, true)) + iosAt('Button', 'label="Inside an empty frame"', at(120, 40, true))),
      // …et effacée par l'élagage devant son unique enfant.
      iosAt('Other', 'label=""', at(160, 0, true), iosAt('StaticText', 'label="Inherits from an empty frame"', at(160, 20, true))),
      // Repliée : tout est rogné, elle ne rend rien.
      iosAt('Other', 'label="Collapsed"', at(200, 0, true), iosAt('StaticText', 'label="Clipped row"', at(200, 44, false)) + iosAt('Button', 'label="Clipped button"', at(250, 44, false))),
      // Rognée en partie : rendue par ce qui reste.
      iosAt('Other', 'label="Half"', at(300, 0, true), iosAt('StaticText', 'label="Half clipped"', at(300, 44, false)) + iosAt('StaticText', 'label="Half shown"', at(300, 20, true))),
      // Sous le pli, ou sans l'attribut : rien n'est déduit, ni rognage, ni rendu par l'enfant.
      iosAt('Other', 'label="Above the fold"', at(400, 0, true), iosAt('StaticText', 'label="Below the fold"', at(2000, 44, false)) + iosAt('StaticText', 'label="Below the fold too"', at(2100, 44, false))),
      iosAt('Other', 'label="Without the attribute"', at(420, 0, true), iosAt('StaticText', 'label="No visible attribute"', at(420, 20)) + iosAt('StaticText', 'label="No visible attribute either"', at(440, 20))),
      // Hors d'une boîte vide : une ligne sortie d'une liste intérieure reste rendue.
      iosAt('Table', 'label=""', at(450, 100, true), iosAt('Cell', 'label="Scrolled out of its list"', at(600, 44, false))),
      // Sous une boîte vide, rognée avec la boîte pleine qui la porte, même hors de l'application.
      iosAt('Other', 'label=""', at(700, 0, true), iosAt('Other', 'label=""', at(700, 100, false), iosAt('StaticText', 'label="Nested clipped"', at(2000, 44, false)))),
      // Hors du cadre de la boîte pleine qui la porte : défilée ou rognée par elle, on ne sait pas.
      iosAt('Other', 'label=""', at(720, 0, true), iosAt('Other', 'label=""', at(900, 100, false), iosAt('StaticText', 'label="Outside its parent frame"', at(720, 20, false)))),
      // Une boîte pleine à l'écran arrête la déduction : la ligne sortie de sa liste reste rendue.
      iosAt('Other', 'label=""', at(760, 0, true), iosAt('Table', 'label=""', at(760, 80, true), iosAt('Cell', 'label="Scrolled out under an empty frame"', at(700, 44, false)))),
      // …même quand la ligne recouvre cette boîte et la fenêtre : seule la boîte à l'écran la garde rendue.
      iosAt('Other', 'label=""', at(700, 0, true), iosAt('Table', 'label=""', at(700, 100, true), iosAt('Cell', 'label="Inside an on-screen frame"', at(720, 44, false)))),
      // Une liste intérieure sous le pli : l'intersection est d'aire nulle, rien n'est déduit.
      iosAt('Other', 'label=""', at(780, 0, true), iosAt('ScrollView', 'label=""', at(900, 300, false), iosAt('Cell', 'label="Row over the edge"', at(880, 88, false)))),
      // Un texte défilé dans sa vue de texte, hors de son cadre.
      iosAt('Other', 'label=""', at(790, 0, true), iosAt('TextView', 'label=""', at(900, 200, false), iosAt('Link', 'label="Scrolled in a text view"', at(600, 20, false, 0, 80)))),
      // Sans cadre complet : le jugement de 0.5.0, et rien n'est déduit dessous.
      iosAt('Other', 'label="No frame"', 'visible="true"', iosAt('StaticText', 'label="Under a frameless element"', at(800, 20, true))),
      iosAt('Other', 'label=""', at(810, 0, true), iosAt('Other', 'label=""', 'visible="false"', iosAt('StaticText', 'label="Clipped through a frameless element"', at(810, 20, false)))),
      // …à aucune profondeur : une boîte vide sous lui ne relance pas la déduction.
      iosAt('ScrollView', 'label=""', 'visible="true"', iosAt('Other', 'label=""', at(812, 0, true), iosAt('StaticText', 'label="Row 1 under a frameless scroller"', at(812, 20, true)) + iosAt('StaticText', 'label="Row 7 under a frameless scroller"', at(814, 20, false)))),
      // Rognée, mais un descendant à l'écran : il l'emporte, le jugement de 0.5.0.
      iosAt('Other', 'label=""', at(820, 0, true), iosAt('Other', 'label="Contradicted"', at(820, 20, false), iosAt('StaticText', 'label="On screen inside"', at(820, 20, true)))),
      // Un cadre vide sous une vue rognée coupe la chaîne : hors de ce que montrent ses ancêtres, le jugement de 0.5.0.
      iosAt('Other', 'label=""', at(500, 0, true), iosAt('Other', 'label=""', at(500, 100, false), iosAt('Other', 'label=""', at(500, 0, false), iosAt('Button', 'label="Below a zero frame in a clipped view"', at(1500, 44, false))))),
      // Deux cadres vides l'un dans l'autre, rendus par un petit-enfant à l'écran.
      iosAt('Other', 'label="Outer empty frame"', at(520, 0, true), iosAt('Other', 'label="Inner empty frame"', at(520, 0, true), iosAt('StaticText', 'label="Grandchild on screen"', at(520, 20, true)) + iosAt('Button', 'label="Grandchild button"', at(540, 40, true)))),
      // Un cadre incomplet non plus, même à l'écran : `x` manque.
      iosAt('Other', 'label="Not shown by a partial frame"', at(570, 0, true), iosAt('StaticText', 'label="Partial frame on screen"', 'visible="true" y="570" width="100" height="20"')),
      // Un cadre vide que XCUITest dit à l'écran ne prouve rien : il ne rend pas son parent vide.
      iosAt('Button', 'label="Not shown by a zero frame"', at(560, 0, true), iosAt('Other', 'label=""', at(560, 0, true)) + iosAt('StaticText', 'label="Clipped beside a zero frame"', at(560, 20, false))),
      // Rendus par un descendant que l'élagage efface : une image sans libellé.
      iosAt('Button', 'label="Go through an image"', at(830, 0, true), iosAt('Image', 'label=""', 'visible="true" x="0" y="830" width="14" height="14"')),
      iosAt('StaticText', 'label="Caption through an image"', at(830, 0, true), iosAt('Image', 'label=""', 'visible="true" x="50" y="830" width="14" height="14"')),
    ].join(''),
  ),
)}</AppiumAUT>`;

/** Le jugement attendu de chaque règle iOS, sans ambiguïté ou dans le doute. */
const IOS_JUDGED: Record<string, boolean> = {
  'Empty frame': true, 'Through an empty frame': true, 'Inside an empty frame': true, 'Inherits from an empty frame': true,
  Collapsed: false, 'Clipped row': false, 'Clipped button': false,
  Half: true, 'Half clipped': false, 'Half shown': true,
  'Above the fold': false, 'Below the fold': true, 'Without the attribute': false, 'No visible attribute': true,
  'Scrolled out of its list': true, 'Nested clipped': false, 'Outside its parent frame': true,
  'Scrolled out under an empty frame': true, 'Inside an on-screen frame': true, 'Row over the edge': true, 'Scrolled in a text view': true,
  'No frame': false, 'Under a frameless element': true, 'Clipped through a frameless element': true,
  'Row 1 under a frameless scroller': true, 'Row 7 under a frameless scroller': true,
  Contradicted: true, 'On screen inside': true, 'Go through an image': true, 'Caption through an image': true,
  'Below a zero frame in a clipped view': true, 'Outer empty frame': true, 'Inner empty frame': true,
  'Not shown by a zero frame': false, 'Clipped beside a zero frame': false,
  'Not shown by a partial frame': false, 'Partial frame on screen': true,
};

describe('l\'arbre élagué tiré du complet, sur les sources iOS', () => {
  it('rend exactement ce qu\'élague readScreen, sur chaque règle de visibilité, sûre ou douteuse', () => {
    const full = readScreen(IOS_VISIBILITY, { mode: 'observe' }).root;
    const pruned = readScreen(IOS_VISIBILITY, { mode: 'observe', interactiveOnly: true }).root;
    const complete = readScreen(IOS_VISIBILITY, { mode: 'complete' }).root;
    // Chaque règle a bien jugé : sinon la comparaison ne prouverait rien.
    const judged = new Map(everyNode(complete).map((each) => [each.name, each.state.visible] as const));
    for (const [name, visible] of Object.entries(IOS_JUDGED)) assert.equal(judged.get(name), visible, name);
    const parentOf = (root: UINode, name: string): UINode | undefined =>
      everyNode(root).find((each) => each.children.some((child) => child.name === name));
    assert.equal(parentOf(full, 'Inherits from an empty frame')?.rect.height, 0);
    assert.equal(parentOf(pruned, 'Inherits from an empty frame')?.rect.height, 844);
    // Rendus par un descendant élagué : seule la règle sur les enfants rendus,
    // et non sur les enfants gardés, les garde dans l'arbre élagué.
    for (const name of ['Go through an image', 'Caption through an image']) {
      for (const root of [full, pruned]) assert.equal(everyNode(root).find((each) => each.name === name)?.state.visible, true, name);
    }
    assertSame([{ full, derived: pruneInteractive(full), pruned }], 'visibility');
  });

  it('rend exactement ce qu\'élague readScreen, sur une racine sans nom à enfant unique', () => {
    const full = readScreen(IOS_BARE_ROOT, { mode: 'observe' }).root;
    const pruned = readScreen(IOS_BARE_ROOT, { mode: 'observe', interactiveOnly: true }).root;
    assert.equal(pruned.name, '');
    assert.equal(pruned.children.length, 1);
    assert.equal(pruned.children[0]?.children.length, 2);
    assertSame([{ full, derived: pruneInteractive(full), pruned }], 'bare root');
  });

  it('rend exactement ce qu\'élague readScreen, pour chaque type projeté', () => {
    const full = readScreen(IOS_MATRIX, { mode: 'observe' }).root;
    const pruned = readScreen(IOS_MATRIX, { mode: 'observe', interactiveOnly: true }).root;
    // Chaque rôle a sa feuille sans nom, sa feuille nommée et son emballage.
    const nodes = everyNode(full).slice(1);
    const roles = new Set(nodes.map((each) => each.role));
    for (const role of roles) {
      const own = nodes.filter((each) => each.role === role);
      assert.ok(own.some((each) => each.name === '' && each.children.length === 0), `${role}: unnamed leaf`);
      assert.ok(own.some((each) => each.name !== '' && each.children.length === 0), `${role}: named leaf`);
    }
    assert.ok(['button', 'tab', 'heading', 'textbox', 'switch', 'list', 'listitem', 'group'].every((role) => roles.has(role as UINode['role'])));
    assert.ok(nodes.some((each) => each.testId === ' ' && each.name === '' && each.children.length === 1));
    assert.ok(everyNode(pruned).some((each) => each.name === 'Inherits an id' && each.testId === ' '));
    assert.ok(everyNode(pruned).some((each) => each.name === 'Keeps its id' && each.testId === 'own-id'));
    assertSame([{ full, derived: pruneInteractive(full), pruned }], 'matrix');
  });

  it('rend exactement ce qu\'élague readScreen, sur chaque source d\'exemple', async () => {
    const files = (await readdir(FIXTURES)).filter((file) => file.endsWith('.xml')).sort();
    assert.ok(files.length > 0);
    for (const file of files) {
      const xml = fixture(file);
      const full = readScreen(xml, { mode: 'observe' }).root;
      const pruned = readScreen(xml, { mode: 'observe', interactiveOnly: true }).root;
      assertSame([{ full, derived: pruneInteractive(full), pruned }], file);
    }
  });

  describe('par IosDriver.observe', () => {
    let fake: FakeAppium;
    let driver: IosDriver;

    before(async () => {
      fake = await FakeAppium.start();
      driver = new IosDriver({ serverUrl: fake.url });
      await driver.launch({ entry: 'com.example.acme' });
    });

    after(async () => {
      await driver.dispose();
      await fake.close();
    });

    it('rend exactement ce qu\'il élague lui-même, sur chaque source d\'exemple', async () => {
      const sources = (await readdir(FIXTURES)).filter((name) => name.endsWith('.xml')).sort().map((file) => [file, fixture(file)]);
      for (const [file, source] of [...sources, ['matrix', IOS_MATRIX], ['bare root', IOS_BARE_ROOT], ['visibility', IOS_VISIBILITY]] as const) {
        fake.source = source;
        const full = (await driver.observe()).root;
        const pruned = (await driver.observe({ interactiveOnly: true })).root;
        assertSame([{ full, derived: pruneInteractive(full), pruned }], file);
      }
    });
  });
});

/**
 * With zones asked, the anchors are kept and never flattened, on both sides:
 * the pruned tree is still `pruneInteractive` of the full one, on every page
 * of fixtures/observation, every page of fixtures/visibility (open and closed
 * shadow roots, frames), and a page built on each pruning rule a zone anchor
 * meets.
 */
describe('the pruned tree derived from the full one, with unobserved zones', () => {
  const ZONE_EDGES = `<!doctype html><html lang="en"><body>
    <h2>Zones</h2>
    <div><div><x-card></x-card></div></div>
    <div data-testid="wrap"><x-card><p>Only light child</p></x-card></div>
    <x-card style="display:contents"></x-card>
    <div style="display:contents"><x-card style="display:contents"></x-card></div>
    <x-card style="visibility:hidden"></x-card>
    <x-card aria-label="Named host"><button>Inside light</button><p>Two</p></x-card>
    <div style="height:0;overflow:hidden"><x-card></x-card></div>
    <div style="opacity:0"><x-card></x-card></div>
    <iframe title="Framed" srcdoc="<p>Inside</p>" width="200" height="60"></iframe>
    <div><iframe srcdoc="<p>Bare</p>" width="200" height="60"></iframe></div>
    <x-closed></x-closed>
    <script>
      customElements.define('x-card', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div><p>Own</p>'; }
      });
      customElements.define('x-closed', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<p>Sealed</p>'; }
      });
    </script>
  </body></html>`;

  let observation: ObservationServer;
  const servers: Server[] = [];

  before(async () => {
    observation = await serveObservation();
  });

  after(async () => {
    await observation.close();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  async function serveHtml(html: string): Promise<string> {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

  /**
   * Both trees read with zones: `qai resolve` reads every look that way, and
   * a replay step holding a count asks for them on each of its looks
   * (`readsZones`, pinned in run.test.ts). Read without zones, the full tree
   * holds an anchor as an element with no name and no content, which a count
   * leaves out: see the replay of anchors below.
   */
  async function readZones(driver: Driver): Promise<Pair> {
    for (let tries = 0; tries < 5; tries += 1) {
      const full = (await driver.observe({ zones: true })).root;
      const pruned = (await driver.observe({ interactiveOnly: true, zones: true })).root;
      const again = (await driver.observe({ zones: true })).root;
      if (isDeepStrictEqual(full, again)) return { full, derived: pruneInteractive(full), pruned };
    }
    return assert.fail('the screen never held still for three readings');
  }

  /** Counts over zone anchors replayed on a page, and those among them that hold by the marks alone. */
  interface Replayed {
    counts: string[];
    byMarkOnly: string[];
  }

  /**
   * The property end to end, where it once broke: a count the model's tree
   * supports only by zone anchors (a frame, a shadow host) must be counted by
   * the look of a replay step, which carries their marks only when it asks
   * for zones. Each anchor that a locator of its own reaches without reaching
   * the root is counted as generation counts it, then replayed through
   * `runScenario` on the same page. An unnamed top-level anchor and one kept
   * only to mark its zone are left out, so on these pages the counts that
   * hold by the marks alone are counts of frames; a shadow host counted by
   * its mark alone is replayed in src/generate/trees.test.ts.
   */
  async function replayAnchors(driver: Driver, url: string, pruned: UINode, where: string): Promise<Replayed> {
    const plain = await driver.observe();
    const assertions: Record<string, Check> = {};
    const byMarkOnly: string[] = [];
    const visit = (current: UINode, above: Locator | undefined): void => {
      for (const child of current.children) {
        const own: Locator = child.name === '' ? { role: child.role } : { role: child.role, name: child.name };
        const target: Locator = above === undefined ? own : { ...own, within: above };
        if (child.unobserved !== undefined) {
          const matched = matchNodes(pruned, target);
          const check: Check = { check: 'countAtLeast', target, value: counted(matched).length };
          const key = `at least ${check.value} of ${JSON.stringify(target)}`;
          // A locator that also reaches the root is refused, at generation as
          // at replay; an anchor kept only to mark its zone is matched by none.
          if (!matched.includes(pruned) && check.value > 0 && assertions[key] === undefined) {
            assert.deepEqual(evaluateCheck(check, { root: pruned, location: plain.location, bag: {} }), { ok: true }, `${where}: ${key}`);
            assertions[key] = check;
            if (!evaluateCheck(check, { root: plain.root, location: plain.location, bag: {} }).ok) byMarkOnly.push(`${where}: ${key}`);
          }
        }
        // Scoped by the nearest named container, as a count usually is.
        visit(child, child.name === '' ? above : own);
      }
    };
    visit(pruned, undefined);
    const counts = Object.keys(assertions);
    if (counts.length === 0) return { counts, byMarkOnly };
    const report = await runScenario({
      driver,
      baseUrl: url,
      assertTimeoutMs: 0,
      scenario: { id: 'anchors', title: 'Anchors', steps: [{ id: 's1', expect: counts }] },
      resolution: { scenario: 'anchors', platform: 'web', recordedAt: '2026-12-25T00:00:00Z', steps: { s1: { actions: [], assertions } } },
    });
    assert.equal(report.status, 'passed', `${where}: ${JSON.stringify(report.steps[0]?.failures)}`);
    return { counts: counts.map((key) => `${where}: ${key}`), byMarkOnly };
  }

  async function compare(url: string, where: string): Promise<Pair & { replayed: Replayed }> {
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: url, viewport: { width: 1280, height: 800 } });
      await driver.settle();
      const pair = await readZones(driver);
      assertSame([pair], where);
      return { ...pair, replayed: await replayAnchors(driver, url, pair.pruned, where) };
    } finally {
      await driver.dispose();
    }
  }

  it('on each pruning rule a zone anchor meets', async () => {
    const pair = await compare(await serveHtml(ZONE_EDGES), 'zone edges');
    const shown = renderTree(pair.pruned);
    // The counts over its named anchors were replayed; the frame's holds by its mark alone.
    assert.deepEqual(pair.replayed.counts, [
      'zone edges: at least 1 of {"role":"group","name":"Named host"}',
      'zone edges: at least 1 of {"role":"group","name":"Framed"}',
    ]);
    assert.deepEqual(pair.replayed.byMarkOnly, ['zone edges: at least 1 of {"role":"group","name":"Framed"}']);
    // The cases aimed at are there: otherwise the comparison would prove nothing.
    // Every host and frame: a clipping or transparent ancestor does not prove a shadow root hidden.
    const anchors = shown.split('\n').filter((line) => line.endsWith('[unobserved]') || line.includes('[unobserved] #'));
    assert.equal(anchors.length, 11, shown);
    assert.match(shown, /group "Framed" \[unobserved\]/);
    // The anchor is never flattened; a wrapper above it is, and hands it its test id.
    assert.match(shown, /group \[unobserved\] #wrap\n\s+text "Only light child"/);
  });

  /**
   * Zones only add marks on the same rules: removing the marks and what is
   * kept only for them gives the tree read without zones, and pruning that
   * gives the pruned tree read without zones (an anchor is never flattened,
   * so the pruned trees themselves differ in shape, not in what matches).
   */
  it('reads with zones, on each of those rules, the tree read without them plus the marks', async () => {
    const withoutZones = (tree: UINode): UINode => {
      const { unobserved: _ignored, ...rest } = tree;
      return { ...rest, children: tree.children.filter((child) => !marksOnly(child)).map(withoutZones) };
    };
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: await serveHtml(ZONE_EDGES), viewport: { width: 1280, height: 800 } });
      await driver.settle();
      let compared = false;
      for (let tries = 0; tries < 5 && !compared; tries += 1) {
        const plain = (await driver.observe()).root;
        const zoned = (await driver.observe({ zones: true })).root;
        const plainPruned = (await driver.observe({ interactiveOnly: true })).root;
        const again = (await driver.observe()).root;
        if (!isDeepStrictEqual(plain, again)) continue;
        // The cases aimed at are there: invisible wrappers kept only for an anchor.
        assert.ok(JSON.stringify(zoned).length > JSON.stringify(plain).length);
        assert.deepEqual(withoutZones(zoned), plain);
        assert.deepEqual(pruneInteractive(withoutZones(zoned)), plainPruned);
        compared = true;
      }
      assert.ok(compared, 'the screen never held still for three readings');
    } finally {
      await driver.dispose();
    }
  });

  it('on every page of fixtures/observation', { timeout: 120_000 }, async () => {
    const pages = (await readdir('fixtures/observation')).filter((name) => name.endsWith('.html')).sort();
    const byMarkOnly: string[] = [];
    for (const name of pages) {
      const { replayed } = await compare(`${observation.origin}/${name}?port=${new URL(observation.other).port}`, name);
      byMarkOnly.push(...replayed.byMarkOnly);
    }
    // The cases aimed at are there: counts over frames that replayed green,
    // and that the same pages read without zones would fail.
    assert.deepEqual(byMarkOnly, [
      'frame-cross.html: at least 1 of {"role":"group","name":"Payment"}',
      'frame-same.html: at least 1 of {"role":"group","name":"Payment"}',
      'storage.html: at least 1 of {"role":"group","name":"Own"}',
      'storage.html: at least 1 of {"role":"group","name":"Third party"}',
    ]);
  });

  it('on every page of fixtures/visibility', { timeout: 120_000 }, async () => {
    const pages = (await readdir('fixtures/visibility')).filter((name) => name.endsWith('.html')).sort();
    for (const name of pages) {
      await compare(await serveHtml(await readFile(`fixtures/visibility/${name}`, 'utf8')), name);
    }
  });
});

/**
 * The property itself, on trees built by hand for each rule; `assertSame`
 * checks it on every screen this file reads: each screen of the demo
 * journeys, the pages built on each pruning and visibility rule, the pages
 * with zones, and every iOS source.
 */
describe('every match on the pruned tree is counted on the full one', () => {
  const hidden = { visible: false };
  const zone = (children: UINode[] = [], extra: Partial<UINode> = {}): UINode =>
    node('group', '', children, { unobserved: 'open shadow root of x-card', ...extra });

  /** Each pruning rule, and what goes around it. */
  const rules = (): UINode =>
    node('group', 'page', [
      // Leaves: named, unnamed, a control, a named group, hidden ones.
      node('text', 'Total'),
      node('text', ''),
      node('image', ''),
      node('button', ''),
      node('group', 'Named group'),
      node('text', 'Hidden text', [], { state: hidden }),
      node('button', 'Hidden button', [], { state: hidden }),
      // A value alone: counted on the full tree, absent from the pruned one.
      node('progressbar', '', [], { value: '40' }),
      node('progressbar', '', [], { value: '' }),
      node('textbox', '', [], { value: 'typed' }),
      // Wrappers: flattened, handing down a test id, kept by two children, hidden around a shown child.
      node('listitem', '', [node('text', 'Flattened')], { testId: 'row' }),
      node('listitem', '', [node('group', '', [node('group', '', [node('link', 'Deep')])])]),
      node('listitem', '', [node('text', 'One'), node('text', 'Two')]),
      node('listitem', '', [node('text', 'Shown inside')], { state: hidden }),
      node('listitem', '', [node('text', 'Gone', [], { state: hidden })], { state: hidden }),
      node('listitem', '', [node('image', ''), node('group', '', [node('text', '')])]),
      node('listitem', 'Named row', [node('image', '')]),
      node('button', 'Menu', [node('image', '')]),
      // Containers a count is scoped by.
      node('list', 'Results', [node('listitem', 'Desk'), node('listitem', ''), node('listitem', '', [node('text', 'Chair'), node('button', 'Add')])]),
      node('list', '', [node('listitem', ''), node('listitem', '')]),
      node('table', '', [node('row', '', [node('cell', ''), node('cell', 'Paid')]), node('row', '', [node('cell', ''), node('cell', '')])]),
      // Zone anchors: visible, hidden, under a hidden wrapper, around light content.
      zone(),
      zone([], { state: hidden }),
      node('group', '', [zone([], { state: hidden })], { state: hidden }),
      node('listitem', '', [zone([node('text', 'Light child')])]),
      zone([], { name: 'Named host', role: 'listitem' }),
      // Names nobody sees: the pruning keeps them, a count does not.
      node('list', 'Orders', [
        node('listitem', 'Order 1042'),
        node('listitem', '\u200c'),
        node('listitem', '', [node('cell', '\u200b'), node('cell', '\u00ad')]),
        node('listitem', '\u200c', [node('text', 'Behind a blank name')]),
        node('listitem', '', [node('button', '\u200c')]),
        zone([], { name: '\u200c', role: 'listitem' }),
      ]),
    ]);

  it('on a tree built on each pruning rule', () => {
    const full = rules();
    const pruned = pruneInteractive(full);
    // The cases aimed at are there: otherwise the property would prove nothing.
    assert.ok(everyNode(pruned).length < everyNode(full).length);
    assert.ok(everyNode(pruned).some((each) => each.testId === 'row' && each.name === 'Flattened'));
    assert.equal(matchNodes(pruned, { role: 'listitem' }).length < matchNodes(full, { role: 'listitem' }).length, true);
    assertCountedOnFull(full, pruned, 'rules');
  });

  it('counts, on the full tree, exactly the list items the pruned tree holds or flattens', () => {
    const full = rules();
    const pruned = pruneInteractive(full);
    const within = { role: 'list' as const, name: 'Results' };
    assert.equal(matchNodes(full, { role: 'listitem', within }).length, 3);
    assert.equal(counted(matchNodes(full, { role: 'listitem', within })).length, 2);
    assert.equal(matchNodes(pruned, { role: 'listitem', within }).length, 2);
    // A row flattened into its only child is not a match on the pruned tree, and still counts on the full one.
    assert.equal(counted(matchNodes(full, { role: 'listitem' })).length > matchNodes(pruned, { role: 'listitem' }).length, true);
  });

  it('leaves out, on both trees, what only a name nobody sees keeps on the pruned one', () => {
    const full = rules();
    const pruned = pruneInteractive(full);
    const rows = { role: 'listitem' as const, within: { role: 'list' as const, name: 'Orders' } };
    // The skeleton rows are in the tree shown to the model (the row around a
    // lone button is flattened into it)...
    assert.equal(matchNodes(full, rows).length, 6);
    assert.equal(matchNodes(pruned, rows).length, 5);
    // ...and are counted on neither: the row named by a zero-width character,
    // and the row of two such cells. A blank name around something shown, a
    // control or a zone still counts for what it holds or is.
    const names = (tree: UINode): string[] => counted(matchNodes(tree, rows)).map((each) => each.name);
    assert.deepEqual(names(full), ['Order 1042', '\u200c', '', '\u200c']);
    assert.deepEqual(names(pruned), ['Order 1042', '\u200c', '\u200c']);
  });

  it('is broken by a tree that keeps what a count leaves out', () => {
    // What a pruning rule changed alone would do: an unnamed leaf kept in the tree shown to the model.
    const full = node('group', 'page', [node('list', 'Results', [node('listitem', 'Desk'), node('listitem', '')])]);
    assert.throws(() => assertCountedOnFull(full, full, 'kept'), /would not be counted on the full one/);
    // …and a count rule changed alone: a named leaf dropped from the tree, which the count still keeps.
    const dropped = { ...full, children: [{ ...(full.children[0] as UINode), children: [] }] };
    assert.throws(() => assertCountedOnFull(full, dropped, 'dropped'), /against what the pruning keeps/);
  });

  it('on every iOS example source, each projected type and each visibility rule', async () => {
    const files = (await readdir(FIXTURES)).filter((file) => file.endsWith('.xml')).sort();
    assert.ok(files.length > 0);
    const sources = [...files.map((file) => [file, fixture(file)] as const), ['matrix', IOS_MATRIX], ['bare root', IOS_BARE_ROOT], ['visibility', IOS_VISIBILITY]] as const;
    for (const [label, xml] of sources) {
      for (const mode of ['observe', 'complete'] as const) {
        const full = readScreen(xml, { mode }).root;
        // `complete` keeps the unrendered leaves `observe` drops: the rule holds on that tree too.
        assertCountedOnFull(full, pruneInteractive(full), `${label}, ${mode}`);
      }
    }
  });
});
