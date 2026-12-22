import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium, type Page } from 'playwright';
import { evaluateCheck } from '../../engine/assert.ts';
import { runScenario } from '../../engine/run.ts';
import { renderTree } from '../../generate/render.ts';
import type { Check } from '../../resolution/types.ts';
import type { Locator, UINode } from '../types.ts';
import { markClosedHosts, PlaywrightWebDriver } from './PlaywrightWebDriver.ts';
import { collectTree } from './observe-script.ts';
import { ENTRANCES, PREHIDDEN, serveStyles, unreadable, unreadableHeads } from './visibility-pages.ts';

/**
 * Le collecteur dans la page, avec les hôtes de racine fermée que Chromium
 * liste, comme le pilote les lui passe : `globalThis.__collect(root, options)`.
 */
async function injectCollector(tab: Page): Promise<void> {
  await tab.evaluate(`globalThis.__collector = ${collectTree.toString()}; globalThis.__qaiClosedHosts ??= new WeakSet();
    globalThis.__collect = (root, options) => globalThis.__collector(root, { ...options, closed: globalThis.__qaiClosedHosts });`);
  await markClosedHosts(await tab.context().newCDPSession(tab));
}

/**
 * Une boîte vide ne dit pas, à elle seule, si son contenu se voit.
 *
 * `display:contents` et un conteneur de flottants mesurent 0 et montrent leurs
 * enfants ; un accordéon replié mesure 0 et les cache. Dans les deux cas les
 * enfants gardent leur propre boîte. Avant, le premier cas sortait du rendu
 * envoyé au modèle — le rendu écarte un nœud invisible avec ses descendants —,
 * et le second passait `visible` au vert alors que personne ne voit rien.
 *
 * Les règles nouvelles ne s'appliquent que sur un chemin simple ; ailleurs,
 * l'élément garde le jugement de 0.5.0. Tout est vérifié sur Chromium : ce
 * sont ses boîtes, et ce qu'il peint, qui font la différence.
 */
const PAGE = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Visibilité</title></head>
<body>
  <div data-testid="contents" style="display:contents"><button>Dans un contents</button></div>
  <div data-testid="contents-texte" style="display:contents">Texte sans boîte</div>
  <button style="display:contents" onclick="document.title = 'cliqué'">Bouton sans boîte</button>
  <div data-testid="flottants"><button style="float:left">Flottant</button></div>
  <div style="clear:both"></div>

  <div data-testid="accordeon" style="height:0;overflow:hidden">
    <p>Détail replié</p>
    <button>Action repliée</button>
  </div>
  <div data-testid="deborde" style="height:0;overflow-x:clip;overflow-y:visible"><p>Déborde vers le bas</p></div>

  <div data-testid="masque" style="visibility:hidden">
    <p>Texte masqué</p>
    <button>Action masquée</button>
    <p style="visibility:visible">Texte remis</p>
  </div>

  <div data-testid="transparent" style="opacity:0">
    <p>Texte transparent</p>
    <button>Action transparente</button>
  </div>

  <div style="height:0;overflow:hidden"><p style="position:absolute;top:600px">Échappe en absolu</p></div>
  <div style="height:0;overflow:hidden;position:relative"><p style="position:absolute;top:0">Retenu en absolu</p></div>
  <div style="height:0;overflow:hidden"><p style="position:fixed;bottom:0">Échappe en fixe</p></div>
  <div style="height:0;overflow:hidden"><section><div><p style="position:absolute;top:650px">Échappe de loin</p></div></section></div>

  <details><summary>Plus de détails</summary><p>Détail fermé</p><span style="display:contents">Texte fermé</span></details>

  <div style="opacity:0"><section>
    <dialog id="modale"><p>Dans la modale</p><button onclick="this.closest('dialog').close()">Fermer</button></dialog>
  </section></div>
  <button onclick="document.getElementById('modale').showModal()">Ouvrir la modale</button>
</body></html>`;

function flatten(node: UINode): UINode[] {
  return [node, ...node.children.flatMap(flatten)];
}

function byTestId(root: UINode, testId: string): UINode | undefined {
  return flatten(root).find((node) => node.testId === testId);
}

function byName(root: UINode, name: string): UINode[] {
  return flatten(root).filter((node) => node.name === name);
}

function check(root: UINode, kind: 'visible' | 'absent', target: Locator): boolean {
  const result = evaluateCheck({ check: kind, target } as Check, { root, location: '', bag: {} });
  return result.ok;
}

describe('visibilité observée sur Chromium', () => {
  let server: Server;
  let driver: PlaywrightWebDriver;
  let root: UINode;
  let rendered: string;

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    driver = new PlaywrightWebDriver(() => chromium.launch());
    await driver.launch({ entry: baseUrl, viewport: { width: 1280, height: 800 } });
    await driver.settle();
    root = (await driver.observe()).root;
    rendered = renderTree((await driver.observe({ interactiveOnly: true })).root);
  });

  after(async () => {
    await driver.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('une boîte vide qui ne rogne pas montre ses enfants', () => {
    it('display:contents : l\'emballage est visible, et son contenu rendu au modèle', async () => {
      assert.equal(byTestId(root, 'contents')?.state.visible, true);
      assert.match(rendered, /button "Dans un contents"/);
      // Le texte nu n'a pas de boîte à lui : c'est sa ligne qui le rend visible.
      assert.equal(byTestId(root, 'contents-texte')?.state.visible, true);
      assert.match(rendered, /text "Texte sans boîte"/);
    });

    it('un conteneur de flottants, de hauteur nulle, est visible avec son contenu', () => {
      const floats = byTestId(root, 'flottants');
      assert.equal(floats?.rect.height, 0, 'la page doit bien produire une boîte de hauteur nulle');
      assert.equal(floats?.state.visible, true);
      assert.match(rendered, /button "Flottant"/);
    });

    it('overflow-x:clip seul laisse déborder sur l\'axe vertical', () => {
      assert.equal(byTestId(root, 'deborde')?.state.visible, true);
      assert.ok(check(root, 'visible', { role: 'text', name: 'Déborde vers le bas' }));
    });

    /**
     * `resolve` décrit l'élément seul, sans parcourir ses enfants : il doit
     * pourtant le juger comme l'arbre complet. Le bouton n'a pas de boîte, son
     * texte en a une — Playwright le clique, et le refuser comme « non
     * visible » arrêtait le parcours sur une cible que l'utilisateur voit.
     */
    it('resolve trouve un bouton sans boîte dont le texte se voit, et le clic aboutit', async () => {
      const target = { primary: { role: 'button' as const, name: 'Bouton sans boîte' } };
      const outcome = await driver.resolve(target);
      assert.equal(outcome.found, true);
      assert.equal(outcome.found && outcome.node.state.visible, true);
      await driver.act({ kind: 'click', target });
    });
  });

  describe('un ancêtre qui rogne cache ses descendants', () => {
    it('accordéon replié : `visible` échoue et `absent` passe, comme l\'utilisateur le voit', () => {
      assert.equal(check(root, 'visible', { role: 'text', name: 'Détail replié' }), false);
      assert.equal(check(root, 'absent', { role: 'text', name: 'Détail replié' }), true);
      assert.equal(check(root, 'visible', { role: 'button', name: 'Action repliée' }), false);
      assert.doesNotMatch(rendered, /Détail replié|Action repliée/);
    });

    it('accordéon replié : resolve refuse d\'agir sur ce qui ne se voit pas', async () => {
      const outcome = await driver.resolve({ primary: { role: 'button', name: 'Action repliée' } });
      assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
    });

    it('visibility:hidden cache ses descendants, sauf celui qui la remet à visible', async () => {
      assert.equal(check(root, 'absent', { role: 'text', name: 'Texte masqué' }), true);
      assert.equal(check(root, 'visible', { role: 'button', name: 'Action masquée' }), false);
      // Le navigateur peint ce descendant : le cacher serait un faux rouge.
      assert.equal(check(root, 'visible', { role: 'text', name: 'Texte remis' }), true);
      assert.equal(byTestId(root, 'masque')?.state.visible, true);
      assert.match(rendered, /text "Texte remis"/);
      assert.doesNotMatch(rendered, /Texte masqué|Action masquée/);
      const outcome = await driver.resolve({ primary: { role: 'button', name: 'Action masquée' } });
      assert.equal(outcome.found, false);
    });

    /**
     * Pour la cible d'un geste, le jugement de 0.5.0 : Playwright la survole
     * avant d'agir, et un script peut alors lever l'opacité de l'ancêtre.
     */
    it('opacity:0 cache ses descendants, dont les enfants gardent une opacité de 1 ; resolve garde 0.5.0', async () => {
      assert.equal(check(root, 'absent', { role: 'text', name: 'Texte transparent' }), true);
      assert.equal(check(root, 'visible', { role: 'button', name: 'Action transparente' }), false);
      assert.doesNotMatch(rendered, /Texte transparent|Action transparente/);
      const outcome = await driver.resolve({ primary: { role: 'button', name: 'Action transparente' } });
      assert.equal(outcome.found, true);
    });

    it('le contenu d\'un <details> fermé est caché, résumé excepté', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Plus de détails' }));
      assert.equal(check(root, 'absent', { role: 'text', name: 'Détail fermé' }), true);
      assert.doesNotMatch(rendered, /Détail fermé|Texte fermé/);
    });
  });

  /**
   * Un élément positionné hors du flux, ou dans la top layer : le chemin
   * jusqu'au rogneur ou à l'ancêtre transparent n'est pas simple, l'élément
   * garde le jugement de 0.5.0 — visible, ce qu'il est quand il s'échappe.
   */
  describe('un élément positionné ou dans la top layer garde le jugement de 0.5.0', () => {
    it('un absolute dont le bloc conteneur est au-dessus du rogneur', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe en absolu' }));
      assert.equal(check(root, 'absent', { role: 'text', name: 'Échappe en absolu' }), false);
    });

    /**
     * Un élément positionné hors du flux sur le chemin du rogneur : QAI ne
     * calcule pas son bloc conteneur, il garde le jugement de 0.5.0 — ici un
     * faux vert de 0.5.0, connu et listé, plutôt qu'un jugement nouveau faux.
     */
    it('un absolute retenu par le rogneur garde le jugement de 0.5.0', () => {
      assert.equal(check(root, 'visible', { role: 'text', name: 'Retenu en absolu' }), true);
    });

    it('un fixed sans ancêtre transformé', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe en fixe' }));
    });

    /**
     * Les emballages entre le rogneur et l'échappé sont sur un chemin simple :
     * rognés, cachés. L'échappé, positionné, garde le jugement de 0.5.0 ; le
     * rendu au modèle le perd avec le rogneur, de taille nulle, comme en 0.5.0.
     */
    it('à travers des emballages rognés : l\'échappé visible, ses emballages cachés', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe de loin' }));
      assert.doesNotMatch(renderTree(root), /Échappe de loin/);
    });

    /**
     * La top layer échappe à l'opacité de ses ancêtres : l'opacité nulle ne
     * cache donc rien à travers elle, la modale garde le jugement de 0.5.0 —
     * visible, résolue, cliquable. L'emballage transparent qui la porte ne se
     * montre pas par elle ; l'arbre élagué l'efface, et le modèle la voit.
     */
    it('un dialogue modal, peint dans la top layer, échappe à l\'opacité de son ancêtre', async () => {
      assert.equal(byName(root, 'Dans la modale').length, 0, 'fermé, il n\'est pas rendu');

      await driver.act({ kind: 'click', target: { primary: { role: 'button', name: 'Ouvrir la modale' } } });
      try {
        const opened = (await driver.observe()).root;
        assert.ok(check(opened, 'visible', { role: 'text', name: 'Dans la modale' }));
        assert.match(renderTree((await driver.observe({ interactiveOnly: true })).root), /text "Dans la modale"/);
        const outcome = await driver.resolve({ primary: { role: 'button', name: 'Fermer' } });
        assert.equal(outcome.found, true);
      } finally {
        await driver.act({ kind: 'click', target: { primary: { role: 'button', name: 'Fermer' } } });
      }
    });
  });
});

/** Une page servie et observée une fois, pour les groupes de cas qui suivent. */
function observedPage(page: string): {
  driver: () => PlaywrightWebDriver;
  root: () => UINode;
  rendered: () => string;
} {
  let server: Server;
  let driver: PlaywrightWebDriver;
  let root: UINode;
  let rendered: string;

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    driver = new PlaywrightWebDriver(() => chromium.launch());
    await driver.launch({
      entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      viewport: { width: 1280, height: 800 },
    });
    await driver.settle();
    root = (await driver.observe()).root;
    rendered = renderTree((await driver.observe({ interactiveOnly: true })).root);
  });

  after(async () => {
    await driver.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { driver: () => driver, root: () => root, rendered: () => rendered };
}

/**
 * Un enfant slotté est peint là où son slot le place, à travers une racine
 * shadow que le parcours ne voit pas : une frontière. Ce que les ancêtres de
 * l'hôte décident ne s'y applique plus, et rien ne s'y montre par lui. Une
 * modale de composant sous un menu replié reste donc visible, résolue et
 * cliquable, comme en 0.5.0 ; un rogneur de la racine shadow ne cache pas le
 * contenu slotté, comme en 0.5.0, et ne rend pas l'hôte visible.
 */
const SHADOW = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Shadow</title></head>
<body>
  <script>
    const define = (name, mode, html) => customElements.define(name, class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode }).innerHTML = html; }
    });
    define('x-dialog', 'open', '<dialog><slot></slot></dialog>');
    define('x-toast', 'open', '<div style="position:fixed;bottom:10px;left:10px"><slot></slot></div>');
    define('x-tip', 'open', '<div style="position:absolute;top:400px;left:10px"><slot></slot></div>');
    define('x-pop', 'open', '<div popover="manual"><slot></slot></div>');
    define('x-collapse', 'open', '<div style="height:0;overflow:hidden"><slot></slot></div>');
    define('x-frame', 'open', '<x-collapse><slot></slot></x-collapse>');
    define('c-toast', 'closed', '<div style="position:fixed;bottom:60px;left:10px"><slot></slot></div>');
    define('c-collapse', 'closed', '<div style="height:0;overflow:hidden"><slot></slot></div>');
  </script>
  <div style="height:0;overflow:hidden"><x-toast><p>Saved as draft</p></x-toast></div>
  <div style="height:0;overflow:hidden"><x-tip><p>Tooltip text</p></x-tip></div>
  <div style="opacity:0"><x-pop><p>Popover text</p></x-pop></div>
  <x-collapse style="display:block" role="region" aria-label="Refund policy"><p>Refunds within 30 days</p><button>Request refund</button></x-collapse>
  <x-frame style="display:block" role="region" aria-label="Nested policy"><p>Slotted twice</p></x-frame>
  <div style="height:0;overflow:hidden"><c-toast><p>Closed toast</p></c-toast></div>
  <c-collapse style="display:block" role="region" aria-label="Closed policy"><p>Closed slotted text</p></c-collapse>
  <div style="height:0;overflow:hidden"><x-dialog><p>Delete this file?</p><button>Confirm</button></x-dialog></div>
  <script>
    document.querySelector('x-dialog').shadowRoot.querySelector('dialog').showModal();
    document.querySelector('x-pop').shadowRoot.querySelector('div').showPopover();
  </script>
</body></html>`;

describe('visibilité observée sur Chromium, à travers le shadow DOM', () => {
  const page = observedPage(SHADOW);

  it('une modale de composant sous un menu replié est visible, résolue et cliquable', async () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Delete this file?' }));
    assert.equal(check(page.root(), 'absent', { role: 'text', name: 'Delete this file?' }), false);
    const target = { primary: { role: 'button' as const, name: 'Confirm' } };
    const outcome = await page.driver().resolve(target);
    assert.equal(outcome.found, true);
    await page.driver().act({ kind: 'click', target });
  });

  it('un fixed, un absolute, un popover de la racine shadow gardent le jugement de 0.5.0 : visibles', () => {
    for (const name of ['Saved as draft', 'Tooltip text', 'Popover text']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
    }
  });

  it('un rogneur de la racine shadow : le contenu slotté garde le jugement de 0.5.0, l\'hôte reste caché', async () => {
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Refund policy' }), false);
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Refunds within 30 days' }));
    assert.doesNotMatch(renderTree(page.root()), /Refund|Request refund/);
    // `resolve` juge l'élément seul comme l'arbre : derrière la même frontière.
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Request refund' } });
    assert.equal(outcome.found, true);
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Nested policy' }), false);
  });

  it('sous une racine fermée, le jugement de 0.5.0', () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Closed toast' }));
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Closed policy' }), false);
  });
});

/**
 * `body` ne rogne pas tant que la racine laisse son débordement `visible` : il
 * est reporté sur la fenêtre. C'est le motif « modale ouverte », où `body`
 * mesure 0 parce que son contenu flotte ou est en `fixed`.
 */
describe('visibilité observée sur Chromium, sous un body en overflow:hidden', () => {
  const page = observedPage(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Body</title></head>
<body style="overflow:hidden"><div style="float:left"><button>Float in a hidden body</button></div></body></html>`);

  it('un flottant reste visible', () => {
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Float in a hidden body' }));
    assert.match(page.rendered(), /button "Float in a hidden body"/);
  });
});

/**
 * Une propriété ne cache que là où Chromium l'applique. `opacity` ne
 * s'applique pas à un élément sans boîte ; ce que `content-visibility:hidden`
 * et un `<details>` fermé sautent, c'est Chromium qui le dit
 * (`checkVisibility()`) : ni une boîte en ligne, ni une ligne de table, ni un
 * groupe SVG, ni un `::details-content` en `display:contents`. Les cacher quand
 * même donnait un faux rouge — et `absent` vert — sur ce que l'utilisateur
 * voit, là où 0.5.0 voyait juste.
 *
 * `content-visibility:auto` loin de l'écran saute son contenu : la section,
 * qui n'est pas simple, garde le jugement de 0.5.0, et son contenu aussi.
 */
const APPLIES = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Applies</title>
<style>details.flat::details-content { display: contents; }</style></head>
<body>
  <div style="display:contents;opacity:0"><button onclick="document.title = 'bought'">Buy now</button></div>
  <div style="display:contents;content-visibility:hidden"><p>Contents ignores content-visibility</p></div>
  <span style="content-visibility:hidden"><b>Inline ignores content-visibility</b></span>
  <table><tr style="content-visibility:hidden"><td>Row ignores content-visibility</td></tr></table>
  <details class="flat"><summary>Flat</summary><p>Shown through a flat details content</p></details>
  <div style="content-visibility:hidden"><p>Block applies content-visibility</p></div>
  <svg width="200" height="20"><g style="content-visibility:hidden"><text x="0" y="15">Hidden SVG group</text></g></svg>
  <div style="height:0;overflow:hidden;border-top:1px solid"><p>Clipped under a border</p></div>
  <div style="height:0;width:0;overflow:hidden;border:1px solid"><p>Clipped in an empty padding box</p></div>
  <div style="height:0;overflow:hidden"><div style="transform-style:preserve-3d"><p style="position:fixed;top:300px;margin:0">Held by preserve-3d</p></div></div>
  <div style="height:0;overflow:hidden"><div style="will-change:contain"><p style="position:fixed;top:330px;margin:0">Held by will-change contain</p></div></div>
  <button style="display:contents" aria-label="Copy"><link style="display:block;width:40px;height:40px"></button>
  <button style="display:contents" aria-label="Paste"><span aria-hidden="true" style="display:contents"><link style="display:block;width:40px;height:40px"></span></button>
  <div style="height:3000px"></div>
  <section data-testid="plus" style="content-visibility:auto"><button onclick="document.title = 'more'">Load more</button><p>Order total 42</p></section>
</body></html>`;

describe('visibilité observée sur Chromium, seulement là où la propriété s\'applique', () => {
  const page = observedPage(APPLIES);

  it('opacity:0 sur un élément sans boîte ne cache rien : visible, résolu, cliquable', async () => {
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Buy now' }));
    assert.equal(check(page.root(), 'absent', { role: 'button', name: 'Buy now' }), false);
    assert.match(page.rendered(), /button "Buy now"/);
    const target = { primary: { role: 'button' as const, name: 'Buy now' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
  });

  it('content-visibility:hidden ne cache que là où la containment de taille s\'applique', async () => {
    for (const name of [
      'Contents ignores content-visibility',
      'Inline ignores content-visibility',
      'Shown through a flat details content',
    ]) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
      assert.match(page.rendered(), new RegExp(`text "${name}"`), name);
    }
    assert.ok(check(page.root(), 'visible', { role: 'cell', name: 'Row ignores content-visibility' }));
    const outcome = await page.driver().resolve({ primary: { role: 'cell', name: 'Row ignores content-visibility' } });
    assert.equal(outcome.found, true);
    // Là où elle s'applique, elle cache : sur un bloc. Chromium peint le groupe SVG.
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Block applies content-visibility' }));
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Hidden SVG group' }));
  });

  /** `overflow` rogne au bord de la boîte de remplissage : une bordure ne la remplit pas. */
  it('une boîte bordée dont la boîte de remplissage est vide cache son contenu', () => {
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Clipped under a border' }));
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Clipped in an empty padding box' }));
  });

  /**
   * Un `fixed` sous un rogneur : QAI ne cherche pas son bloc conteneur. Le
   * jugement de 0.5.0 — un faux vert connu —, et rien de plus : le rogneur et
   * l'emballage restent cachés, le texte reste hors du rendu au modèle.
   */
  it('un fixed sous un rogneur garde le jugement de 0.5.0, et ses emballages aussi', () => {
    for (const name of ['Held by preserve-3d', 'Held by will-change contain']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
      assert.doesNotMatch(renderTree(page.root()), new RegExp(name), name);
    }
  });

  /**
   * L'arbre ne rend jamais une balise écartée (`link`, `style`…) : seule, elle ne
   * rend pas visible l'emballage sans boîte qui la porte — ni dans l'arbre, ni
   * pour `resolve`, ni sous un enfant `aria-hidden`. Le jugement de 0.5.0.
   */
  it('une balise écartée ne rend visible son parent ni dans l\'arbre, ni seul', async () => {
    assert.equal(check(page.root(), 'visible', { role: 'button', name: 'Copy' }), false);
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Copy' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
    assert.equal(check(page.root(), 'visible', { role: 'button', name: 'Paste' }), false);
  });

  it('content-visibility:auto loin de l\'écran : le contenu reste visible, résolu et cliquable', async () => {
    assert.equal(byTestId(page.root(), 'plus')?.rect.height, 0, 'la section doit bien sauter son contenu');
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Load more' }));
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Order total 42' }));
    assert.equal(check(page.root(), 'absent', { role: 'text', name: 'Order total 42' }), false);
    // La section, de hauteur nulle, garde le jugement de 0.5.0 : hors du rendu, avec son contenu.
    assert.equal(byTestId(page.root(), 'plus')?.state.visible, false);
    const target = { primary: { role: 'button' as const, name: 'Load more' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
  });
});

/**
 * Un slot est une frontière : aucun maillon de la racine shadow n'est lu. Le
 * coût reste celui des éléments de la page, quelle que soit la profondeur du
 * slot — il croissait en enfants × profondeur quand le contexte la traversait.
 */
describe('visibilité à travers un slot profond', () => {
  it('le nombre de boîtes lues ne croît pas avec la profondeur du slot', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage();
      const rows = 200;
      await tab.setContent(`<!doctype html><html><body>
        <script>customElements.define('x-deep', class extends HTMLElement {
          constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div><div><div><div><div><div><slot></slot></div></div></div></div></div></div>'; }
        });</script>
        <x-deep>${Array.from({ length: rows }, (_, index) => `<p>Row ${index}</p>`).join('')}</x-deep></body></html>`);
      await injectCollector(tab);
      const { reads, visible } = await tab.evaluate(() => {
        const original = Element.prototype.getBoundingClientRect;
        let count = 0;
        Element.prototype.getBoundingClientRect = function (this: Element) {
          count += 1;
          return original.call(this);
        };
        try {
          const collect = (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect;
          const tree = collect(document.body, {});
          const all: UINode[] = [];
          const visit = (node: UINode): void => {
            all.push(node);
            node.children.forEach(visit);
          };
          visit(tree);
          return { reads: count, visible: all.filter((node) => node.name.startsWith('Row ') && node.state.visible).length };
        } finally {
          Element.prototype.getBoundingClientRect = original;
        }
      });
      assert.equal(visible, rows);
      // Une lecture par élément de la page, rien de la racine shadow.
      assert.ok(reads < rows + 10, `${reads} boîtes lues pour ${rows} lignes`);
    } finally {
      await browser.close();
    }
  });
});

/** Ce qu'une sonde dit d'un élément marqué `data-testid`. */
interface Probe {
  id: string;
  /** Le verdict de QAI dans l'arbre complet (absent de l'arbre : invisible). */
  tree: boolean;
  /** Le verdict de QAI sur l'élément seul, comme l'arbre le juge. */
  alone: boolean;
  /** Le verdict de QAI sur l'élément cible d'un geste, comme `resolve` le décrit. */
  acted: boolean;
  /** Le verdict de 0.5.0 : sa boîte et son propre style. */
  legacy: boolean;
  /** Ce que Chromium peint : cacher l'élément et ses descendants change la capture. */
  painted: boolean;
  /** `data-expect` : le verdict attendu. */
  expect?: boolean;
  /** `data-legacy` : un élément non simple est sur le chemin, le verdict doit être celui de 0.5.0. */
  mustLegacy: boolean;
}

/**
 * Une capture de la page. Une machine très chargée fait parfois refuser une
 * capture à Chromium : rien n'a été lu, la reprendre ne change aucune mesure.
 */
async function captureOf(tab: Pick<Page, 'screenshot'>): Promise<Buffer> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await tab.screenshot({ caret: 'hide', animations: 'disabled' });
    } catch (error) {
      if (tries === 5 || !String(error).includes('Unable to capture screenshot')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * tries));
    }
  }
}

describe('les sondes de visibilité', () => {
  it('reprennent une capture que Chromium refuse sous la charge, et rien d\'autre', async () => {
    let calls = 0;
    const loaded = {
      screenshot: async (): Promise<Buffer> => {
        calls += 1;
        if (calls < 3) throw new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');
        return Buffer.from('captured');
      },
    };
    assert.equal((await captureOf(loaded)).toString(), 'captured');
    assert.equal(calls, 3);
    const closed = {
      screenshot: async (): Promise<Buffer> => {
        throw new Error('Target page, context or browser has been closed');
      },
    };
    await assert.rejects(captureOf(closed), /has been closed/);
  });
});

/**
 * Chaque sonde d'une page, jugée par QAI, par 0.5.0 et par les pixels.
 *
 * La page est servie : une racine shadow déclarative ne se lit qu'au
 * chargement d'un document. La vérité peinte vient de Chromium lui-même : une
 * capture, puis une autre où l'élément et ses descendants sont en
 * `visibility:hidden`. Les verdicts lus, la fenêtre est agrandie une fois à la
 * page entière : une capture « pleine page » la redimensionne à chaque prise,
 * et `content-visibility:auto` redécide alors ce qu'il saute. Une mesure n'est
 * retenue que si la capture de référence est la même avant et après ; un
 * verdict ni de 0.5.0 ni peint est mesuré trois fois, et la majorité l'emporte.
 */
async function probe(html: string): Promise<Probe[]> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await tab.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await injectCollector(tab);
    const rows: Probe[] = await tab.evaluate(() => {
      const collect = (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect;
      const tree = new Map<string, boolean>();
      const visit = (node: UINode): void => {
        if (node.testId !== undefined) tree.set(node.testId, node.state.visible);
        node.children.forEach(visit);
      };
      visit(collect(document.body, { interactiveOnly: false }));
      return Array.from(document.querySelectorAll<HTMLElement>('[data-testid]')).map((el) => {
        const id = el.dataset['testid'] ?? '';
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const expect = el.dataset['expect'];
        return {
          id,
          tree: tree.get(id) ?? false,
          alone: collect(el, { interactiveOnly: false, maxDepth: 0 }).state.visible,
          acted: collect(el, { interactiveOnly: false, maxDepth: 0, action: true }).state.visible,
          legacy:
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            Number.parseFloat(style.opacity) !== 0,
          painted: false,
          ...(expect === undefined ? {} : { expect: expect === '1' }),
          mustLegacy: el.hasAttribute('data-legacy'),
        };
      });
    });
    for (let last = 0, height = 800; height !== last; ) {
      last = height;
      await tab.setViewportSize({ width: 1280, height });
      height = Math.max(800, await tab.evaluate(() => document.documentElement.scrollHeight));
    }
    const capture = () => captureOf(tab);
    const stable = async (): Promise<Buffer> => {
      let last = await capture();
      for (let next = await capture(); !next.equals(last); next = await capture()) last = next;
      return last;
    };
    const hide = (id: string) =>
      tab.evaluate((target) => {
        const el = document.querySelector(`[data-testid="${target}"]`);
        if (el === null) return;
        const saved = [el, ...Array.from(el.querySelectorAll('*'))].map((each) => [each, each.getAttribute('style')] as const);
        (globalThis as unknown as { __saved: typeof saved }).__saved = saved;
        for (const [each] of saved) (each as HTMLElement).style.setProperty('visibility', 'hidden', 'important');
      }, id);
    const restore = () =>
      tab.evaluate(() => {
        const saved = (globalThis as unknown as { __saved: (readonly [Element, string | null])[] }).__saved;
        for (const [each, style] of saved) {
          if (style === null) each.removeAttribute('style');
          else each.setAttribute('style', style);
        }
      });
    const painted = async (id: string): Promise<boolean> => {
      for (let tries = 0; ; tries += 1) {
        const before = await stable();
        await hide(id);
        const hidden = await stable();
        await restore();
        const after = await stable();
        if (before.equals(after)) return !hidden.equals(before);
        assert.ok(tries < 5, `${id}: the page never held still around the probe`);
      }
    };
    for (const row of rows) {
      row.painted = await painted(row.id);
      if (row.tree !== row.legacy && row.tree !== row.painted) {
        const again = [await painted(row.id), await painted(row.id)];
        row.painted = again.filter(Boolean).length + (row.painted ? 1 : 0) >= 2;
      }
    }
    return rows;
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * Les invariants de la visibilité prudente, sur chaque sonde : jamais un
 * verdict à la fois différent de 0.5.0 et faux ; le même verdict seul et dans
 * l'arbre ; celui de 0.5.0 dès qu'un élément non simple est sur le chemin ;
 * pour la cible d'un geste, celui de 0.5.0 ou celui de l'arbre.
 */
function assertPrudent(rows: readonly Probe[]): void {
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const where = `${row.id} (QAI ${row.tree}, 0.5.0 ${row.legacy}, painted ${row.painted})`;
    assert.ok(row.tree === row.legacy || row.tree === row.painted, `${where}: a new verdict, and a wrong one`);
    assert.equal(row.alone, row.tree, `${where}: judged otherwise alone`);
    assert.ok(row.acted === row.legacy || row.acted === row.tree, `${where}: a gesture target judged ${row.acted}`);
    if (row.mustLegacy) assert.equal(row.tree, row.legacy, `${where}: not 0.5.0's verdict on a non-plain path`);
    if (row.expect !== undefined) assert.equal(row.tree, row.expect, where);
  }
}

const fixturePage = (name: string): Promise<string> => readFile(`fixtures/visibility/${name}`, 'utf8');

/**
 * Chaque constat des trois relectures de #53 sur la visibilité web
 * (fixtures/visibility/findings.html, un bloc par constat) : la vérité peinte
 * par une règle sûre, ou exactement le jugement de 0.5.0.
 */
describe('visibilité prudente : chaque constat des relectures de #53', () => {
  let rows: Probe[];
  before(async () => {
    rows = await probe(await fixturePage('findings.html'));
  });

  it('jamais un verdict nouveau et faux, le même seul et dans l\'arbre', () => {
    assertPrudent(rows);
  });

  it('la page exerce bien des jugements nouveaux, montrés et cachés', () => {
    const changed = rows.filter((row) => row.tree !== row.legacy);
    assert.ok(changed.some((row) => row.tree), 'shown where 0.5.0 hid');
    assert.ok(changed.some((row) => !row.tree), 'hidden where 0.5.0 showed');
  });
});

/**
 * Chaque constat des relectures de la visibilité prudente
 * (fixtures/visibility/prudent.html, un bloc par constat) : un élément dont la
 * propre opacité est nulle et qui porte son texte, une racine shadow fermée,
 * déclarative ou non, les parties d'une racine d'agent utilisateur qu'un auteur
 * stylise, ce que la liste blanche oubliait, un contenu peint là où aucun
 * défilement n'amène, une boîte qui peut ne rien peindre, la légende d'un
 * fieldset, une annotation ruby, un texte nu sous un élément transparent hors
 * du repos.
 */
describe('visibilité prudente : chaque constat de ses trois premières relectures', () => {
  let rows: Probe[];
  before(async () => {
    rows = await probe(await fixturePage('prudent.html'));
  });

  it('jamais un verdict nouveau et faux, le même seul et dans l\'arbre', () => {
    assertPrudent(rows);
  });
});

describe('visibilité prudente : ce que lisent visible, absent et resolve sur ces constats', async () => {
  const page = observedPage(await fixturePage('prudent.html'));

  /** Le motif de Bootstrap `.fade:not(.show)`, un toast statique, une action révélée au survol. */
  it('un élément transparent porteur de son propre texte : absent avant le geste, et resolve refuse', async () => {
    for (const target of [
      { role: 'alert', name: 'Card declined' },
      { role: 'button', name: 'Delete account' },
      { role: 'link', name: 'Transparent link' },
      { role: 'heading', name: 'Transparent heading' },
      { role: 'text', name: 'Zero height status' },
      { role: 'text', name: 'Transparent in a box-less wrapper' },
    ] as const) {
      assert.equal(check(page.root(), 'visible', target), false, target.name);
      assert.ok(check(page.root(), 'absent', target), target.name);
    }
    assert.doesNotMatch(page.rendered(), /Card declined|Delete account|Transparent link|Zero height status/);
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Delete account' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
  });

  it('une racine fermée qui peint son contenu ailleurs : le jugement de 0.5.0, visible et résolu', async () => {
    for (const name of ['Payment accepted', 'Absolute through a closed root', 'Undefined custom element', 'Saved as draft', 'In a closed popover']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
      assert.equal(check(page.root(), 'absent', { role: 'text', name }), false, name);
    }
    const outcome = await page.driver().resolve({ primary: { role: 'text', name: 'Payment accepted' } });
    assert.equal(outcome.found, true);
    // Une racine fermée transparente ne montre pas l'hôte vide qui la porte.
    assert.equal(check(page.root(), 'visible', { role: 'heading', name: 'Order summary' }), false);
  });

  /** Le pilote demande à Chromium les hôtes de racine fermée, déclarative ou non, élément personnalisé ou non. */
  it('ce que slotte une racine fermée : le bouton échappé est résolu, l\'hôte qui le rogne ou l\'estompe n\'est pas montré', async () => {
    for (const name of ['Escaped absolute through a closed div root', 'Escaped through an imperative closed root']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
    }
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Delete order' } });
    assert.equal(outcome.found, true);
    // Un `role="status"` n'est pas un rôle que l'arbre retient : ces hôtes y sont des groupes.
    for (const name of ['Changes saved', 'Clipped by a closed root', 'Faded by a closed root', 'Undefined banner']) {
      assert.equal(check(page.root(), 'visible', { role: 'group', name }), false, name);
      assert.doesNotMatch(page.rendered(), new RegExp(`"${name}"`), name);
    }
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Order total' }), false);
    const host = await page.driver().resolve({ primary: { role: 'group', name: 'Order total' } });
    assert.deepEqual(host, { found: false, reason: 'not-visible', matches: 1 });
  });

  it('une boîte qui ne peint rien ne montre pas son emballage ; une icône, une bordure, si', () => {
    for (const name of ['Upload complete', 'Upload filled', 'Empty box', 'Transparent child', 'Transparent floats']) {
      assert.equal(check(page.root(), 'visible', { role: 'group', name }), false, name);
    }
    assert.equal(check(page.root(), 'visible', { role: 'heading', name: 'Indented away' }), false);
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Painted icon' }));
    for (const name of ['Bordered', 'Inked deeper']) {
      assert.ok(check(page.root(), 'visible', { role: 'group', name }), name);
    }
  });

  /** Une vignette dont l'image ne charge pas (le CDN en panne), un champ sans fond ni bordure : rien n'est peint. */
  it('une boîte qui peut ne rien peindre ne montre pas son emballage : le jugement de 0.5.0, et resolve refuse', async () => {
    assert.equal(check(page.root(), 'visible', { role: 'link', name: 'Product 1' }), false);
    assert.ok(check(page.root(), 'absent', { role: 'link', name: 'Product 1' }));
    const outcome = await page.driver().resolve({ primary: { role: 'link', name: 'Product 1' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
    for (const name of ['Transparent gradient', 'Broken picture', 'Ghost field', 'Clipped fill', 'Border image']) {
      assert.equal(check(page.root(), 'visible', { role: 'button', name }), false, name);
    }
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Pictured' }), false);
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Bordered field' }));
  });

  /** La légende d'un fieldset replié sur l'axe en ligne est peinte, et son bouton se clique. */
  it('la légende d\'un fieldset qui rogne : le jugement de 0.5.0, visible et résolue', async () => {
    for (const name of ['Auto legend', 'Flex legend', 'Vertical']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
    }
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Change delivery' }));
    assert.equal(check(page.root(), 'absent', { role: 'button', name: 'Change delivery' }), false);
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Change delivery' } });
    assert.equal(outcome.found, true);
  });

  /** Une réponse de quiz en ruby sous un `span` transparent : l'annotation reste peinte. */
  it('une annotation ruby sous l\'opacité nulle d\'un ancêtre en ligne : le jugement de 0.5.0, visible', () => {
    for (const name of ['span reading', 'ruby reading', 'link reading']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
      assert.equal(check(page.root(), 'absent', { role: 'text', name }), false, name);
    }
    // Sa propre opacité nulle la cache toujours.
    assert.equal(check(page.root(), 'visible', { role: 'text', name: 'kan' }), false);
  });

  it('::details-content positionné : visible ; transparent ou filtré : l\'emballage n\'est pas montré', () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Returns within 30 days' }));
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Exchanges within 60 days' }));
    assert.equal(check(page.root(), 'visible', { role: 'alert', name: 'Free shipping' }), false);
    assert.equal(check(page.root(), 'visible', { role: 'alert', name: 'Taxes included' }), false);
  });

  it('un masque de bordure, une encre transparente, un texte hors d\'atteinte ne montrent pas leur emballage', () => {
    assert.equal(check(page.root(), 'visible', { role: 'heading', name: 'Offer expired' }), false);
    assert.equal(check(page.root(), 'visible', { role: 'alert', name: 'Promo' }), false);
    for (const name of ['Fill transparent', 'Color transparent']) {
      assert.equal(check(page.root(), 'visible', { role: 'text', name }), false, name);
    }
    assert.equal(check(page.root(), 'visible', { role: 'heading', name: 'Indented heading' }), false);
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Plain box-less text' }));
  });

  /** Sous un élément transparent sous la ligne de flottaison, qui n'est pas au repos : rien n'est montré à travers lui. */
  it('un texte nu sans boîte sous un élément transparent hors du repos : le jugement de 0.5.0, absent, et resolve refuse', async () => {
    for (const name of ['Coupon SAVE20 applied', 'Payment failed', 'Payment declined', 'Card expired']) {
      assert.equal(check(page.root(), 'visible', { role: 'text', name }), false, name);
      assert.ok(check(page.root(), 'absent', { role: 'text', name }), name);
    }
    // La cellule qui porte le bouton tire son nom de son contenu, comme en 0.5.0.
    assert.doesNotMatch(page.rendered(), /text "(Coupon SAVE20 applied|Payment failed|Payment declined|Card expired)"|button "Cancel order 1042"/);
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Cancel order 1042' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
  });
});

/**
 * Un `<select>` personnalisable peint ses options dans un `::picker(select)` de
 * la top layer, hors d'atteinte de l'opacité de ses ancêtres : elles gardent le
 * jugement de 0.5.0, le bouton transparent qui l'ouvre est caché.
 */
describe('visibilité prudente : un select personnalisable ouvert sous opacity:0', () => {
  it('ses options, peintes dans la top layer, gardent le jugement de 0.5.0', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await tab.setContent(`<!doctype html><html><head><style>.picker, .picker::picker(select) { appearance: base-select; }</style></head>
        <body><div style="opacity:0"><select class="picker" aria-label="Plan"><option>Alpha plan</option><option>Beta plan</option></select></div></body></html>`);
      await tab.click('select', { force: true });
      assert.ok(await tab.evaluate(() => document.querySelector('select')?.matches(':open')), 'the picker must be open');
      await injectCollector(tab);
      const tree = await tab.evaluate(() =>
        (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect(document.body, { interactiveOnly: false }),
      );
      assert.ok(check(tree, 'visible', { role: 'text', name: 'Alpha plan' }));
      assert.ok(check(tree, 'visible', { role: 'text', name: 'Beta plan' }));
      assert.equal(check(tree, 'visible', { role: 'combobox', name: 'Plan' }), false);
    } finally {
      await browser.close();
    }
  });
});

/**
 * Un dialogue ou un popover qui se ferme par une transition de sortie
 * (`overlay … allow-discrete`) quitte `:modal` et `:popover-open`, mais reste
 * peint dans la top layer, hors de l'opacité de ses ancêtres, le temps de la
 * transition : Chromium le dit par `overlay: auto`. Il garde le jugement de
 * 0.5.0.
 */
describe('visibilité prudente : un dialogue et un popover qui se ferment sous opacity:0', () => {
  it('restent visibles tant que Chromium les peint dans la top layer', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await tab.setContent(`<!doctype html><html><head><style>
        .leaving { transition: overlay 600s allow-discrete, display 600s allow-discrete; margin: 0; padding: 0; border: 0; }
        p { background: #c00; color: #fff; margin: 0; }
      </style></head><body><div style="opacity:0">
        <dialog id="dialog" class="leaving" style="top:40px;left:40px"><p>Closing dialog</p></dialog>
        <div id="popover" popover="manual" class="leaving" style="top:120px;left:40px"><p>Closing popover</p></div>
      </div></body></html>`);
      const states = await tab.evaluate(() => {
        const dialog = document.getElementById('dialog') as HTMLDialogElement;
        const popover = document.getElementById('popover') as HTMLElement;
        dialog.showModal();
        dialog.close();
        popover.showPopover();
        popover.hidePopover();
        return [dialog, popover].map((el) => ({ overlay: getComputedStyle(el).getPropertyValue('overlay'), open: el.matches(':modal, :popover-open') }));
      });
      assert.deepEqual(states, [{ overlay: 'auto', open: false }, { overlay: 'auto', open: false }], 'both must be leaving the top layer');
      await injectCollector(tab);
      const tree = await tab.evaluate(() =>
        (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect(document.body, { interactiveOnly: false }),
      );
      const shown = await tab.screenshot();
      await tab.addStyleTag({ content: 'p { visibility: hidden; }' });
      assert.ok(!(await tab.screenshot()).equals(shown), 'Chromium paints them');
      for (const name of ['Closing dialog', 'Closing popover']) assert.ok(check(tree, 'visible', { role: 'text', name }), name);
    } finally {
      await browser.close();
    }
  });
});

/**
 * Sans la liste des racines fermées — hors de Chromium, ou si elle échoue —,
 * tout élément qui peut en porter une est tenu pour hôte : sous `body`, tout
 * garde le jugement de 0.5.0. Le pilote la redemande dès qu'un verdict diffère
 * de celui de 0.5.0 : une racine fermée posée après une première lecture est
 * vue à la suivante.
 */
describe('visibilité prudente : sans la liste des racines fermées', async () => {
  const traps = await fixturePage('traps.html');

  /** Le jugement de 0.5.0 sur chaque piège, l'inverse de ce que corrige la visibilité prudente. */
  function assertLegacy(root: UINode): void {
    assert.equal(check(root, 'visible', { role: 'group', name: 'Tarif' }), false);
    assert.ok(check(root, 'visible', { role: 'text', name: 'Livraison offerte' }));
    assert.ok(check(root, 'visible', { role: 'text', name: 'Code BIENVENUE10' }));
    assert.equal(check(root, 'visible', { role: 'group', name: 'Offre membre' }), false);
  }

  it('le collecteur seul garde le jugement de 0.5.0 sous tout hôte possible', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage();
      await tab.setContent(traps);
      await tab.evaluate(`globalThis.__bare = ${collectTree.toString()}`);
      const tree = await tab.evaluate(() =>
        (globalThis as unknown as { __bare: (root: Element, options: object) => UINode }).__bare(document.body, { interactiveOnly: false }),
      );
      assertLegacy(tree);
    } finally {
      await browser.close();
    }
  });

  it('le pilote aussi, quand Chromium ne peut pas les lister', async () => {
    const driver = new PlaywrightWebDriver(async () => {
      const browser = await chromium.launch();
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        context.newCDPSession = () => Promise.reject(new Error('not Chromium'));
        return context;
      };
      return browser;
    });
    try {
      await driver.launch({ entry: `data:text/html,${encodeURIComponent(traps)}` });
      assertLegacy((await driver.observe()).root);
    } finally {
      await driver.dispose();
    }
  });

  it('le pilote voit une racine fermée posée après sa première lecture', async () => {
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    const page = `<!doctype html><html><body>
      <div id="host" role="status" aria-label="Saved later" style="display:contents"><p>Saved later</p></div>
      <button onclick="document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<div style=&quot;height:0;overflow:hidden&quot;><slot></slot></div>'">Collapse</button>
    </body></html>`;
    try {
      await driver.launch({ entry: `data:text/html,${encodeURIComponent(page)}` });
      assert.ok(check((await driver.observe()).root, 'visible', { role: 'group', name: 'Saved later' }));
      await driver.act({ kind: 'click', target: { primary: { role: 'button', name: 'Collapse' } } });
      assert.equal(check((await driver.observe()).root, 'visible', { role: 'group', name: 'Saved later' }), false);
    } finally {
      await driver.dispose();
    }
  });

  /** Chaque lecture qui diffère de 0.5.0 relit la liste : un hôte déjà rangé ne coûte plus d'aller-retour. */
  it('le pilote ne range qu\'une fois chaque hôte d\'un document, et range ceux d\'un nouveau document', async () => {
    const page = `<!doctype html><html><body>
      <div role="group" aria-label="Shown by its text" style="display:contents"><p>Wrapped text</p></div>
      ${[0, 1, 2].map((index) => `<div><template shadowrootmode="closed"><div style="height:0;overflow:hidden"><slot></slot></div></template><p>Closed ${index}</p></div>`).join('')}
    </body></html>`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    let resolved = 0;
    const driver = new PlaywrightWebDriver(async () => {
      const browser = await chromium.launch();
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        const newSession = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const session = await newSession(target);
          const send = session.send.bind(session);
          session.send = ((method: string, params?: object) => {
            if (method === 'DOM.resolveNode') resolved += 1;
            return send(method as 'DOM.resolveNode', params as never);
          }) as typeof session.send;
          return session;
        };
        return context;
      };
      return browser;
    });
    try {
      await driver.launch({ entry: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      const reads: number[] = [];
      for (const to of [undefined, undefined, '/again', undefined]) {
        if (to !== undefined) await driver.act({ kind: 'navigate', to });
        const root = (await driver.observe()).root;
        assert.ok(check(root, 'visible', { role: 'group', name: 'Shown by its text' }));
        // Slotté par une racine fermée qui le rogne : le jugement de 0.5.0.
        assert.ok(check(root, 'visible', { role: 'text', name: 'Closed 2' }));
        reads.push(resolved);
      }
      assert.deepEqual(reads, [3, 3, 6, 6]);
    } finally {
      await driver.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /**
   * Un identifiant Chromium ne vaut que dans son processus : après une
   * navigation qui en change, un nouveau document peut porter ceux du
   * précédent. Il n'a pas reçu les hôtes : sa page neuve le dit.
   */
  it('une page qui ne porte pas la marque des hôtes rangés les reçoit tous, sous les mêmes identifiants', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage();
      await tab.setContent('<div><p>A</p></div><div><p>B</p></div>');
      await tab.evaluate(() => {
        for (const host of Array.from(document.querySelectorAll('div'))) host.attachShadow({ mode: 'closed' }).innerHTML = '<slot></slot>';
      });
      const session = await tab.context().newCDPSession(tab);
      const marked = { hosts: new Set<number>() };
      const known = () =>
        tab.evaluate(() => {
          const hosts = (globalThis as { __qaiClosedHosts?: WeakSet<Element> }).__qaiClosedHosts;
          return Array.from(document.querySelectorAll('div')).filter((host) => hosts?.has(host) === true).length;
        });
      assert.equal(await markClosedHosts(session, marked), true);
      assert.equal(await markClosedHosts(session, marked), false);
      assert.equal(await known(), 2);
      // Les globales d'un document neuf, sous les identifiants du précédent.
      await tab.evaluate(() => {
        const globals = globalThis as { __qaiClosedHosts?: unknown; __qaiClosedMark?: unknown };
        delete globals.__qaiClosedHosts;
        delete globals.__qaiClosedMark;
      });
      assert.equal(await known(), 0);
      assert.equal(await markClosedHosts(session, marked), true);
      assert.equal(await known(), 2);
    } finally {
      await browser.close();
    }
  });
});

/**
 * Une CSS exotique sur le chemin — positionnement, transformations, effets,
 * SVG, top layer, `content-visibility:auto`, shadow DOM, iframes : le jugement
 * de 0.5.0, à l'identique (fixtures/visibility/exotic.html).
 */
describe('visibilité prudente : le jugement de 0.5.0 sur tout chemin non simple', () => {
  let rows: Probe[];
  before(async () => {
    rows = await probe(await fixturePage('exotic.html'));
  });

  it('jamais un verdict nouveau et faux, et celui de 0.5.0 partout où le chemin n\'est pas simple', () => {
    assertPrudent(rows);
    assert.ok(rows.filter((row) => row.mustLegacy).length >= 30);
  });

  /** `content-visibility:auto` loin de l'écran : non peint, mais à un défilement. */
  it('content-visibility:auto loin de l\'écran : le jugement de 0.5.0', async () => {
    const far = await probe(`<!doctype html><html><head><style>p, button { background: #c00; }</style></head><body>
      <div style="height:1500px"></div>
      <section data-testid="far-section" data-legacy style="content-visibility:auto"><button data-testid="far-button" data-legacy>Load more</button></section>
      <section data-testid="far-collapsed" data-legacy style="content-visibility:auto;height:0;overflow:hidden"><p data-testid="far-collapsed-text" data-legacy>Collapsed answer</p></section>
    </body></html>`);
    assertPrudent(far);
  });
});

/**
 * Trois règles de ce qui montre un emballage, sur les motifs qui les exercent
 * partout : une bordure de largeur nulle (le `preflight` de Tailwind pose
 * `border-style:solid` sur tout élément), des espaces entre deux boîtes qui ne
 * peignent rien, une racine en `overflow-y:scroll`, qui ne rogne pas.
 */
describe('visibilité prudente : bordure nulle, espaces, racine qui défile', () => {
  it('jamais un verdict nouveau et faux, et le verdict attendu', async () => {
    assertPrudent(
      await probe(`<!doctype html><html lang="en" style="overflow-y:scroll"><head><style>body { margin: 0; font: 14px/18px sans-serif; }</style></head><body>
        <div data-testid="zero-border" data-expect="0" role="button" style="display:contents"><div style="width:16px;height:16px;border-style:solid;border-width:0;border-color:#333"></div></div>
        <div data-testid="spaced" data-expect="0" role="button" style="display:contents"> <span style="display:inline-block;width:16px;height:16px"></span> <span style="display:inline-block;width:16px;height:16px"></span> </div>
        <div style="height:2000px"></div>
        <button data-testid="below-root-scroll" data-expect="1" style="display:contents;color:#c00">Below the fold</button>
      </body></html>`),
    );
  });
});

/**
 * Une opacité nulle qu'un défilement ou un délai peut encore lever : une
 * section révélée au défilement (AOS, Framer Motion `whileInView`, un
 * IntersectionObserver), sous la ligne de flottaison, à peine entrée dans la
 * fenêtre, trop haute pour y tenir, hors d'un carrousel sur la droite ou sur la
 * gauche, ou sautée par un défilement ; une entrée échelonnée qui n'a pas encore
 * atteint un élément de la liste. L'utilisateur verra leur contenu : ses
 * descendants gardent le jugement de 0.5.0, leur propre opacité de 1. Seul
 * l'élément transparent lui-même est caché, comme en 0.5.0.
 */
const REVEAL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Reveal</title>
<style>
  body { margin: 0; font: 16px/20px sans-serif; }
  .results { height: 80px; margin: 0; }
  @keyframes rise { from { opacity: 0; transform: translateY(8px); } }
  .results li { animation: rise .3s ease both; animation-delay: calc(var(--i) * 30s); }
  .row { display: flex; height: 40px; overflow-x: auto; scrollbar-width: none; }
  .row > div { flex: 0 0 400px; }
  .fade { opacity: 0; transition: opacity .3s; }
  .reveal { opacity: 0; transform: translateY(40px); transition: opacity .3s, transform .3s; }
  .in { opacity: 1; transform: none; }
</style></head>
<body>
  <ul class="results"></ul>
  <div class="row"><div class="fade">A</div><div class="fade">B</div><div class="fade">C</div><div class="fade">D</div><div class="fade"><a href="#walnut">Walnut shelf</a></div></div>
  <div class="row" dir="rtl"><div class="fade">E</div><div class="fade">F</div><div class="fade">G</div><div class="fade">H</div><div class="fade"><a href="#maple">Maple stool</a></div></div>
  <div style="height:240px"></div>
  <section class="fade" style="height:1000px;width:600px"><a href="#reviews">Read reviews</a></section>
  <div class="reveal" style="position:absolute;top:660px;right:0;width:200px"><button>Subscribe</button></div>
  <section class="reveal">
    <h2>Linen shirt</h2>
    <button onclick="location.hash = 'added'">Add to cart</button>
    <p>Sold out</p>
  </section>
  <script>
    setTimeout(() => {
      document.querySelector('.results').innerHTML = ['Oak desk', 'Discontinued: Teak desk']
        .map((name, i) => '<li style="--i:' + i + '"><a href="#' + i + '">' + name + '</a></li>').join('');
    }, 100);
    const observer = new IntersectionObserver(
      (entries) => entries.forEach((entry) => entry.intersectionRatio >= 0.5 && entry.target.classList.add('in')),
      { rootMargin: '0px 0px -120px 0px', threshold: 0.5 },
    );
    document.querySelectorAll('.fade, .reveal').forEach((each) => observer.observe(each));
  </script>
</body></html>`;

describe('visibilité prudente : une opacité nulle qu\'un défilement ou un délai peut lever', () => {
  const page = observedPage(REVEAL);
  const found = async (role: 'button' | 'link', name: string): Promise<boolean> =>
    (await page.driver().resolve({ primary: { role, name } })).found;

  it('une section révélée au défilement, sous la ligne de flottaison : son contenu est visible, absent échoue', () => {
    assert.ok(check(page.root(), 'visible', { role: 'heading', name: 'Linen shirt' }));
    assert.equal(check(page.root(), 'absent', { role: 'text', name: { contains: 'Sold out' } }), false);
  });

  it('une boîte transparente à peine entrée dans la fenêtre, ou trop haute pour y tenir : son contenu est résolu', async () => {
    assert.ok(await found('button', 'Subscribe'));
    assert.ok(await found('link', 'Read reviews'));
  });

  it('une carte transparente hors de la fenêtre, à droite ou à gauche d\'un carrousel : son contenu est résolu', async () => {
    assert.ok(await found('link', 'Walnut shelf'));
    assert.ok(await found('link', 'Maple stool'));
  });

  it('une entrée échelonnée en attente : le lien de l\'élément pas encore atteint est visible, absent échoue', () => {
    assert.ok(check(page.root(), 'visible', { role: 'link', name: 'Discontinued: Teak desk' }));
    assert.equal(check(page.root(), 'absent', { role: 'link', name: { contains: 'Discontinued' } }), false);
  });

  it('le bouton de la section révélée est résolu, le clic aboutit, et ce que le défilement a sauté reste résolu', async () => {
    const target = { primary: { role: 'button' as const, name: 'Add to cart' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
    assert.match((await page.driver().observe()).location, /#added$/);
    assert.ok(await found('button', 'Subscribe'));
  });
});

/**
 * Une opacité nulle qu'un geste peut lever (fixtures/visibility/gestures.html) :
 * un calque révélé au survol de sa carte (le « quick view » d'une boutique,
 * `opacity-0 group-hover:opacity-100`), un menu déroulant, les actions d'une
 * ligne, des suggestions au focus, une propriété personnalisée posée au survol
 * d'un ancêtre, `:not(:hover)`, une animation, une règle sous `@media`,
 * importée ou dans une feuille adoptée, ce que slotte un composant dont la
 * feuille, illisible de la page, l'estompe. Playwright survole la cible avant
 * de cliquer : ses descendants gardent le jugement de 0.5.0. Un élément qu'un
 * script révèle au survol est caché dans l'arbre, mais `resolve`, qui juge la
 * cible d'un geste, le trouve comme 0.5.0. Ce qu'un clic seul révèle reste
 * absent.
 */
describe('visibilité prudente : une opacité nulle qu\'un geste peut lever', async () => {
  const gestures = await fixturePage('gestures.html');
  const page = observedPage(gestures);

  it('jamais un verdict nouveau et faux : le jugement de 0.5.0 sous un geste, caché sans lui', async () => {
    assertPrudent(await probe(gestures));
  });

  it('le bouton d\'un calque révélé au survol est rendu au modèle et résolu, et le clic aboutit', async () => {
    assert.match(page.rendered(), /button "Quick view"/);
    assert.match(page.rendered(), /link "Laptops"/);
    const target = { primary: { role: 'button' as const, name: 'Quick view' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
    assert.match((await page.driver().observe()).location, /#quick$/);
  });

  it('dans une racine shadow, le jugement de 0.5.0 ; ce qu\'un clic seul révèle reste absent', async () => {
    assert.equal((await page.driver().resolve({ primary: { role: 'button', name: 'Shadow action' } })).found, true);
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Report saved' }));
  });

  /**
   * Les actions d'une ligne qu'un script révèle au survol — une classe posée
   * sur `mouseenter` (AG Grid), un attribut sur `pointerenter` (React Aria,
   * Headless UI), une opacité en ligne (Framer Motion) — et un bandeau qu'une
   * minuterie fera apparaître. Aucune règle ne le dit : l'arbre les cache.
   * Playwright survole la cible avant de cliquer, comme 0.5.0 le rejouait.
   */
  it('révélé par un script au survol : caché dans l\'arbre, mais résolu comme en 0.5.0, et le clic aboutit', async () => {
    for (const [name, hash] of [['Edit 41', 'edit41'], ['Edit 42', 'edit42'], ['Edit 43', 'edit43']] as const) {
      assert.equal(check(page.root(), 'visible', { role: 'button', name }), false, name);
      const target = { primary: { role: 'button' as const, name } };
      assert.equal((await page.driver().resolve(target)).found, true, name);
      await page.driver().act({ kind: 'click', target });
      assert.match((await page.driver().observe()).location, new RegExp(`#${hash}$`), name);
    }
    assert.equal(check(page.root(), 'visible', { role: 'button', name: 'Accept cookies' }), false);
    assert.equal((await page.driver().resolve({ primary: { role: 'button', name: 'Accept cookies' } })).found, true);
  });
});

/**
 * Un panneau qui défile : une boîte transparente dans la fenêtre, mais hors de
 * ce que le panneau montre, peut être révélée quand on le fait défiler. Seule
 * celle qui y tient tout entière est au repos.
 */
const SCROLLER = (observer: boolean): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Scroller</title>
<style>
  body { margin: 0; padding: 8px; font: 16px/20px sans-serif; color: #c00; }
  .panel { height: 200px; overflow-y: auto; width: 320px; border: 1px solid #ccc; }
  .review { height: 60px; margin: 0; opacity: 0; }
  .review p { margin: 0; }
  .review.in { opacity: 1; }
</style></head>
<body>
  <h1 style="margin:0 0 8px">Reviews</h1>
  <div class="panel">
    <div class="review"><p data-testid="s-one" data-expect="0">Review one</p></div>
    <div class="review"><p data-testid="s-two" data-expect="0">Review two</p></div>
    <div class="review"><p data-testid="s-three" data-expect="0">Review three</p></div>
    <div class="review"><p data-testid="s-four" data-legacy>Review four</p></div>
    <div class="review"><p data-testid="s-five" data-legacy>Review five</p></div>
  </div>
  ${observer ? `<script>
    const observer = new IntersectionObserver(
      (entries) => entries.forEach((entry) => entry.intersectionRatio >= 0.5 && entry.target.classList.add('in')),
      { root: document.querySelector('.panel'), threshold: 0.5 },
    );
    document.querySelectorAll('.review').forEach((each) => observer.observe(each));
  </script>` : ''}
</body></html>`;

describe('visibilité prudente : une opacité nulle hors de ce que montre un panneau qui défile', () => {
  const page = observedPage(SCROLLER(true));

  it('jamais un verdict nouveau et faux : caché dans le panneau, le jugement de 0.5.0 au-delà', async () => {
    assertPrudent(await probe(SCROLLER(false)));
  });

  it('la revue sous le bord du panneau est résolue, et visible une fois le panneau défilé', async () => {
    const target = { primary: { role: 'text' as const, name: 'Review five' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'scrollTo', target });
    // L'observateur révèle la revue à l'image suivante.
    let shown = false;
    for (let tries = 0; tries < 40 && !shown; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      shown = check((await page.driver().observe()).root, 'visible', { role: 'text', name: 'Review five' });
    }
    assert.ok(shown);
  });
});

/**
 * Une règle d'un geste que la page ne peut pas lire avec certitude : une
 * feuille d'une autre origine, un `@import` pas encore chargé, une règle
 * imbriquée dont le sélecteur dépend de son parent, sous un parent qui porte
 * le geste ou dans un `@scope`, un geste sous un `:not()` en liste ou autour
 * d'un `:is()` ou d'un `:where()`, un sélecteur que le moteur refuse une fois
 * le geste remplacé (Chromium les accepte tous : un moteur qui refuse est
 * simulé). N'importe quel élément peut alors être révélé : rien n'est au
 * repos, tout garde le jugement de 0.5.0.
 */
describe('visibilité prudente : une règle de geste illisible', () => {
  let styles: Awaited<ReturnType<typeof serveStyles>>;
  before(async () => {
    styles = await serveStyles();
  });
  after(() => styles.close());

  it('jamais au repos : le jugement de 0.5.0', async () => {
    for (const head of unreadableHeads(styles.origin)) {
      const rows = await probe(unreadable(head));
      assert.deepEqual(rows.map((row) => [row.tree, row.alone]), [[true, true]], head);
      assertPrudent(rows);
    }
  });

  it('sur fixtures/visibility/unreadable.html, tout élément transparent de la page garde le jugement de 0.5.0', async () => {
    assertPrudent(await probe(await fixturePage('unreadable.html')));
  });

  /** Chromium ne donne la feuille d'un `@import` qu'une fois chargée : avant, elle est nulle. */
  it('un @import en attente : rien n\'est au repos tant qu\'il ne se lit pas', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await tab.setContent('<style>body { margin: 0; color: #c00; } .veil { opacity: 0; }</style><div class="wrap"><div class="veil"><p>Veiled</p></div></div>');
      await injectCollector(tab);
      const veiled = async (): Promise<boolean> =>
        check(
          await tab.evaluate(() =>
            (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect(document.body, { interactiveOnly: false }),
          ),
          'visible',
          { role: 'text', name: 'Veiled' },
        );
      assert.equal(await veiled(), false, 'at rest while every sheet reads');
      const pending = await tab.evaluate((url) => {
        const style = document.createElement('style');
        style.textContent = `@import url("${url}");`;
        document.head.append(style);
        return (style.sheet?.cssRules[0] as CSSImportRule | undefined)?.styleSheet === null;
      }, `${styles.origin}/slow.css`);
      assert.ok(pending, 'the import must still be loading');
      assert.equal(await veiled(), true);
      const still = await tab.evaluate(() => (document.styleSheets[document.styleSheets.length - 1]?.cssRules[0] as CSSImportRule | undefined)?.styleSheet === null);
      assert.ok(still, 'the import must still be loading after the read');
    } finally {
      await browser.close();
    }
  });
});

/**
 * Des règles qui ne décident qu'à un endroit précis : une annotation ruby
 * (ce qu'affiche `display:ruby-text`, `rt` ou non) et l'opacité d'un groupe
 * SVG sous un élément transparent au repos dans la fenêtre, une boîte de largeur nulle qui rogne, un contenu décalé avant
 * l'origine de la page, une encre transparente écrite avec la barre oblique.
 */
const RULES = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Rules</title>
<style>body { margin: 0; padding: 8px; font: 16px/20px sans-serif; color: #c00; }</style></head>
<body>
  <p style="margin:0 0 8px">Reading: <span style="opacity:0"><ruby>Base<rt data-testid="rest-ruby" data-expect="1">resting reading</rt></ruby></span></p>
  <p style="margin:0 0 8px">Reading: <span style="opacity:0"><ruby>Base<rt data-testid="rest-rt-inline" data-expect="0" style="display:inline">inline reading</rt></ruby></span></p>
  <p style="margin:0 0 8px">Reading: <span style="opacity:0"><span style="display:ruby">Base<span data-testid="rest-ruby-text" data-expect="1" style="display:ruby-text">span reading</span></span></span></p>
  <svg width="200" height="30"><g opacity="0"><text data-testid="rest-svg" data-legacy x="0" y="20" fill="#c00">Faded SVG group</text></g></svg>
  <nav style="width:0;overflow:hidden"><div style="width:240px"><a data-testid="clip-x" data-expect="0" href="#settings">Settings</a></div></nav>
  <div data-testid="above-origin" data-expect="0" role="group" aria-label="Above the origin" style="display:contents"><p data-testid="above-origin-text" data-legacy style="position:relative;top:-2000px;margin:0;background:#c00">Shifted above the page</p></div>
  <div data-testid="slash-srgb" data-expect="0" role="group" aria-label="Slash sRGB" style="display:contents"><em style="color:color(srgb 0 0 0 / 0)">Transparent sRGB ink</em></div>
  <div data-testid="slash-oklch" data-expect="0" role="group" aria-label="Slash OKLCH" style="display:contents"><em style="color:oklch(0.5 0.1 30 / 0)">Transparent OKLCH ink</em></div>
</body></html>`;

describe('visibilité prudente : les règles qui ne décident qu\'à un endroit précis', () => {
  it('jamais un verdict nouveau et faux, et le verdict attendu', async () => {
    assertPrudent(await probe(RULES));
  });
});

/** Une boîte vide qui rogne pendant que sa taille s'anime (voir visibility-pages.ts). */
describe('visibilité prudente : une boîte qui rogne pendant que sa taille s\'anime', () => {
  it('le jugement de 0.5.0 tant qu\'elle ou son parent s\'anime, caché sinon', async () => {
    assertPrudent(await probe(ENTRANCES));
  });
});

/**
 * Seuls des enfants éléments lisent l'opacité qu'un élément transparent leur
 * transmet : sans eux, savoir s'il est au repos ne sert à rien, et les
 * feuilles de la page ne sont pas lues. Le champ natif caché sous une case à
 * cocher stylée (MUI, Ant Design, Bootstrap) ne coûte rien.
 */
describe('visibilité prudente : les feuilles ne sont lues que pour un élément transparent qui a des enfants', () => {
  it('un champ ou un texte transparent sans enfant élément ne les fait pas lire', async () => {
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await tab.setContent(`<style>.row:hover .acts { opacity: 1; }</style>
        <label><input type="checkbox" style="position:absolute;opacity:0"> Remember me</label>
        <span style="opacity:0">Copied!</span>`);
      await injectCollector(tab);
      const reads = (): Promise<number> =>
        tab.evaluate(() => {
          const getter = Object.getOwnPropertyDescriptor(Document.prototype, 'styleSheets')?.get;
          let count = 0;
          Object.defineProperty(document, 'styleSheets', {
            configurable: true,
            get() {
              count += 1;
              return getter?.call(this);
            },
          });
          try {
            (globalThis as unknown as { __collect: (root: Element, options: object) => UINode }).__collect(document.body, { interactiveOnly: false });
          } finally {
            delete (document as { styleSheets?: unknown }).styleSheets;
          }
          return count;
        });
      assert.equal(await reads(), 0);
      await tab.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="opacity:0"><p>Faded</p></div>'));
      assert.ok((await reads()) > 0, 'a transparent element with a child reads them');
    } finally {
      await browser.close();
    }
  });
});

/**
 * Montré par un descendant qui peint, un élément sans boîte se voit, mais
 * Playwright n'agit que sur une boîte, ou à travers `display:contents` : un
 * lien qui ne tient que des flottants. Pour la cible d'un geste, le jugement
 * de 0.5.0 ; le clic attendrait sinon trente secondes, sans réparation.
 */
const ACTIONABLE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Actionable</title>
<style>body { margin: 0; padding: 8px; font: 16px/20px sans-serif; color: #c00; }</style></head>
<body>
  <ul style="list-style:none;margin:0;padding:0"><li><a data-testid="a-floats" data-expect="1" href="#chair"><span style="float:left;width:16px;height:16px;background:#c00"></span><span style="float:left">Office chair</span></a><div style="clear:both"></div></li></ul>
  <a data-testid="a-contents" data-expect="1" href="#desk" style="display:contents"><span>Standing desk</span></a>
</body></html>`;

describe('visibilité prudente : la cible d\'un geste montrée par un descendant', () => {
  const page = observedPage(ACTIONABLE);

  it('jamais un verdict nouveau et faux, et le verdict attendu', async () => {
    assertPrudent(await probe(ACTIONABLE));
  });

  it('un lien de flottants est visible, mais resolve refuse comme 0.5.0 ; à travers display:contents, le clic aboutit', async () => {
    assert.ok(check(page.root(), 'visible', { role: 'link', name: 'Office chair' }));
    const floats = await page.driver().resolve({ primary: { role: 'link', name: 'Office chair' } });
    assert.deepEqual(floats, { found: false, reason: 'not-visible', matches: 1 });
    const target = { primary: { role: 'link' as const, name: 'Standing desk' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
    assert.match((await page.driver().observe()).location, /#desk$/);
  });
});

/**
 * Rien n'est montré à travers un élément transparent, même hors du repos : un
 * texte nu dans un élément sans boîte, ou qui déborde d'un bloc de hauteur
 * nulle, sous une opacité nulle dans la fenêtre qu'une animation en cours, une
 * hauteur plus grande que la fenêtre ou un haut dans son dernier quart laisse
 * hors du repos. Chromium n'en peint rien, et 0.5.0 les cachait.
 */
const FADED = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Faded</title>
<style>
  body { margin: 0; font: 16px/20px sans-serif; color: #c00; }
  @keyframes pulse { 50% { background-color: #eee; } }
</style></head>
<body>
  <div style="opacity:0;animation:pulse 10s infinite"><button data-testid="pulse-button" data-expect="0" data-legacy style="display:contents;color:#c00">Cancel order 1042</button></div>
  <div style="opacity:0;animation:pulse 10s infinite"><div data-testid="pulse-zero" data-expect="0" data-legacy style="height:0">Payment failed</div></div>
  <div style="height:0"><main style="opacity:0;min-height:1000px;padding-top:40px"><div data-testid="tall-contents" data-expect="0" data-legacy style="display:contents">Coupon SAVE20 applied</div></main></div>
  <div style="height:620px"></div>
  <section style="opacity:0;display:grid;grid-template-columns:auto 1fr"><label data-testid="low-label" data-expect="0" data-legacy style="display:contents">Promo code <input aria-label="Promo code field"></label></section>
</body></html>`;

describe('visibilité prudente : rien n\'est montré à travers un élément transparent hors du repos', () => {
  const page = observedPage(FADED);

  it('jamais un verdict nouveau et faux : le jugement de 0.5.0', async () => {
    assertPrudent(await probe(FADED));
  });

  it('visible échoue, absent passe, resolve refuse, et rien n\'est rendu au modèle', async () => {
    for (const name of ['Payment failed', 'Coupon SAVE20 applied', 'Promo code']) {
      assert.equal(check(page.root(), 'visible', { role: 'text', name: { contains: name } }), false, name);
      assert.ok(check(page.root(), 'absent', { role: 'text', name: { contains: name } }), name);
    }
    assert.doesNotMatch(page.rendered(), /Cancel order 1042|Payment failed|Coupon SAVE20 applied|Promo code/);
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Cancel order 1042' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
  });
});

/** Une page masquée avant de se montrer (voir visibility-pages.ts). */
for (const [label, page] of PREHIDDEN) {
  describe(`visibilité prudente : une page masquée avant de se montrer (${label})`, () => {
    const observed = observedPage(page);

    it('le jugement de 0.5.0 : chaque descendant visible, présent et résolu', async () => {
      const below = flatten(observed.root()).slice(1);
      assert.ok(below.length >= 3);
      assert.deepEqual(below.filter((node) => !node.state.visible).map((node) => node.name), []);
      assert.equal(check(observed.root(), 'absent', { role: 'text', name: { contains: 'Payment failed' } }), false);
      assert.ok(check(observed.root(), 'visible', { role: 'button', name: 'Pay again' }));
      assert.equal((await observed.driver().resolve({ primary: { role: 'button', name: 'Pay again' } })).found, true);
    });

    it('une étape qui n\'affirme que l\'absence du texte présent échoue', async () => {
      const report = await runScenario({
        scenario: { id: 'prehide', title: 'Prehide', steps: [{ id: 's1', expect: 'no payment error is shown' }] },
        resolution: {
          scenario: 'prehide',
          platform: 'web',
          recordedAt: '2026-12-22T00:00:00Z',
          steps: {
            s1: {
              actions: [],
              assertions: { 'no payment error is shown': { check: 'absent', target: { role: 'text', name: { contains: 'Payment failed' } } } },
            },
          },
        },
        driver: observed.driver(),
        assertTimeoutMs: 0,
      });
      assert.equal(report.status, 'failed', JSON.stringify(report.steps));
    });
  });
}

/**
 * Les pièges du banc de mesure que la visibilité prudente corrige, sur une page
 * générique qui reproduit chaque motif (fixtures/visibility/traps.html). Les
 * jugements nouveaux portent sur des chemins simples : chacun reste corrigé.
 */


describe('visibilité prudente : les pièges du banc restent corrigés', async () => {
  const page = observedPage(await fixturePage('traps.html'));
  const text = (name: string): Locator => ({ role: 'text', name });

  it('a5 : le contenu d\'un emballage display:contents est visible et rendu au modèle', () => {
    assert.ok(check(page.root(), 'visible', { role: 'group', name: 'Tarif' }));
    assert.ok(check(page.root(), 'visible', text('12,00 €')));
    assert.match(page.rendered(), /group "Tarif"/);
  });

  it('a6 : le doublon replié avant l\'élément visible est caché, et seul le visible est rendu', () => {
    // Caché, sans descendant visible : hors de l'arbre, comme toute feuille cachée.
    const groups = byName(page.root(), 'Solde');
    assert.deepEqual(groups.map((group) => group.state.visible), [true]);
    assert.equal(page.rendered().match(/group "Solde"/g)?.length, 1);
    assert.ok(check(page.root(), 'absent', text('350,00 € replié')));
  });

  it('a7, v1, v2, v3 : ce qui est transparent, replié ou fermé est absent avant le geste', () => {
    for (const name of ['Rapport enregistré', 'Brouillon enregistré', 'Livraison offerte', 'Code BIENVENUE10', 'Retour sous 30 jours']) {
      assert.equal(check(page.root(), 'visible', text(name)), false, name);
      assert.ok(check(page.root(), 'absent', text(name)), name);
      assert.doesNotMatch(page.rendered(), new RegExp(name), name);
    }
  });

  it('v4 : un conteneur de hauteur nulle à enfants flottants est visible et rendu', () => {
    const container = byTestId(page.root(), 'vignettes');
    assert.equal(container?.rect.height, 0, 'la page doit bien produire une boîte de hauteur nulle');
    assert.equal(container?.state.visible, true);
    assert.ok(check(page.root(), 'visible', { role: 'group', name: 'Disponibilité' }));
    assert.match(page.rendered(), /text "En stock"/);
    assert.match(renderTree(page.root()), /text "2 ans"/);
  });

  it('v5 : l\'enfant visibility:visible d\'un parent caché est rendu, avec le parent', () => {
    assert.ok(check(page.root(), 'visible', { role: 'group', name: 'Offre membre' }));
    assert.match(page.rendered(), /text "Prix membre 24,00 €"/);
    assert.equal(check(page.root(), 'visible', { role: 'heading', name: 'Offre réservée' }), false);
  });

  it('a7, v1, v2, v3 : après le geste, le même contenu est visible', async () => {
    await page.driver().act({ kind: 'click', target: { primary: { role: 'button', name: 'Tout montrer' } } });
    const after = (await page.driver().observe()).root;
    for (const name of ['Rapport enregistré', 'Brouillon enregistré', 'Livraison offerte', 'Code BIENVENUE10', 'Retour sous 30 jours']) {
      assert.ok(check(after, 'visible', text(name)), name);
    }
  });
});
