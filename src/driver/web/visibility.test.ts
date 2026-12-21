import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { evaluateCheck } from '../../engine/assert.ts';
import { renderTree } from '../../generate/render.ts';
import type { Check } from '../../resolution/types.ts';
import type { Locator, UINode } from '../types.ts';
import { PlaywrightWebDriver } from './PlaywrightWebDriver.ts';
import { collectTree } from './observe-script.ts';

/**
 * Une boîte vide ne dit pas, à elle seule, si son contenu se voit.
 *
 * `display:contents` et un conteneur de flottants mesurent 0 et montrent leurs
 * enfants ; un accordéon replié mesure 0 et les cache. Dans les deux cas les
 * enfants gardent leur propre boîte. Avant, le premier cas sortait du rendu
 * envoyé au modèle — le rendu écarte un nœud invisible avec ses descendants —,
 * et le second passait `visible` au vert alors que personne ne voit rien.
 *
 * Tout est vérifié sur Chromium : ce sont ses boîtes qui font la différence,
 * aucun DOM factice ne les calcule.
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

    it('opacity:0 cache ses descendants, dont les enfants gardent une opacité de 1', async () => {
      assert.equal(check(root, 'absent', { role: 'text', name: 'Texte transparent' }), true);
      assert.equal(check(root, 'visible', { role: 'button', name: 'Action transparente' }), false);
      assert.doesNotMatch(rendered, /Texte transparent|Action transparente/);
      const outcome = await driver.resolve({ primary: { role: 'button', name: 'Action transparente' } });
      assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
    });

    it('le contenu d\'un <details> fermé est caché, résumé excepté', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Plus de détails' }));
      assert.equal(check(root, 'absent', { role: 'text', name: 'Détail fermé' }), true);
      assert.doesNotMatch(rendered, /Détail fermé|Texte fermé/);
    });
  });

  describe('ce qui échappe au rognage reste visible', () => {
    it('un absolute dont le bloc conteneur est au-dessus du rogneur', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe en absolu' }));
      assert.equal(check(root, 'absent', { role: 'text', name: 'Échappe en absolu' }), false);
    });

    it('mais pas un absolute dont le rogneur est le bloc conteneur', () => {
      assert.equal(check(root, 'visible', { role: 'text', name: 'Retenu en absolu' }), false);
    });

    it('un fixed sans ancêtre transformé', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe en fixe' }));
    });

    /**
     * Les emballages entre le rogneur et l'échappé sont eux-mêmes rognés : les
     * juger invisibles sans regarder leurs enfants retirait l'échappé du rendu,
     * puisque le rendu écarte un nœud invisible avec ses descendants.
     */
    it('à travers des emballages rognés, et le rendu au modèle le garde', () => {
      assert.ok(check(root, 'visible', { role: 'text', name: 'Échappe de loin' }));
      // Sur l'arbre complet : l'aplatissement des emballages anonymes, en
      // `interactiveOnly`, masquerait le défaut.
      assert.match(renderTree(root), /text "Échappe de loin"/);
      assert.match(rendered, /text "Échappe de loin"/);
    });

    it('un dialogue modal, peint dans la top layer, échappe à l\'opacité de son ancêtre', async () => {
      assert.equal(byName(root, 'Dans la modale').length, 0, 'fermé, il n\'est pas rendu');

      await driver.act({ kind: 'click', target: { primary: { role: 'button', name: 'Ouvrir la modale' } } });
      try {
        const opened = (await driver.observe()).root;
        assert.ok(check(opened, 'visible', { role: 'text', name: 'Dans la modale' }));
        assert.match(renderTree(opened), /text "Dans la modale"/);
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
 * Un enfant slotté est peint là où son slot le place : le contexte suit l'arbre
 * aplati, pas seulement les ancêtres light DOM de l'hôte. Sans cela, une modale
 * de composant sous un menu replié passait pour cachée — `absent` vert sur une
 * modale à l'écran, clic refusé — là où 0.5.0 la voyait.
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
    assert.match(page.rendered(), /button "Confirm"/);
    const target = { primary: { role: 'button' as const, name: 'Confirm' } };
    const outcome = await page.driver().resolve(target);
    assert.equal(outcome.found, true);
    await page.driver().act({ kind: 'click', target });
  });

  it('un fixed, un absolute, un popover de la racine shadow échappent aux ancêtres de l\'hôte', () => {
    for (const name of ['Saved as draft', 'Tooltip text', 'Popover text']) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
      assert.match(page.rendered(), new RegExp(`text "${name}"`), name);
    }
  });

  it('un rogneur de la racine shadow cache le contenu slotté, et l\'hôte qui ne montre rien', async () => {
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Refund policy' }), false);
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Refunds within 30 days' }));
    assert.doesNotMatch(renderTree(page.root()), /Refund|Request refund/);
    assert.doesNotMatch(page.rendered(), /Refund|Request refund/);
    // `resolve` juge l'élément seul comme l'arbre : à travers l'hôte, jusqu'au slot.
    const outcome = await page.driver().resolve({ primary: { role: 'button', name: 'Request refund' } });
    assert.deepEqual(outcome, { found: false, reason: 'not-visible', matches: 1 });
    // À travers deux slots imbriqués.
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Nested policy' }), false);
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Slotted twice' }));
  });

  /**
   * Une racine fermée ne dit pas où elle peint ses enfants : jugés sur leur
   * propre boîte, comme en 0.5.0, sans rendre l'hôte visible.
   */
  it('sous une racine fermée, le jugement de 0.5.0', () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Closed toast' }));
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Closed policy' }), false);
  });
});

/**
 * Les règles là où la propriété s'applique, chacune vérifiée sur ce que
 * Chromium peint : une position ou un effet sur un élément sans boîte, une
 * transformation sur une boîte en ligne, un `container-type` ne retiennent pas
 * un `fixed` ; une marge de rognage, un `::details-content` rendu visible
 * laissent voir ; un `<svg>` de taille nulle, `content-visibility:auto` sur une
 * boîte vide cachent.
 */
const RULES = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Rules</title>
<style>details.teaser::details-content { content-visibility: visible; display: block; }</style></head>
<body>
  <div style="height:0;overflow:hidden"><div style="display:contents;position:relative"><p style="position:absolute;top:300px;margin:0">Escapes a positioned contents</p></div></div>
  <div style="height:0;overflow:hidden"><span style="transform:translateX(0)"><b style="position:fixed;top:330px;left:10px">Escapes an inline transform</b></span></div>
  <div style="height:0;overflow:hidden"><div style="container-type:inline-size"><p style="position:fixed;top:360px;left:10px;margin:0">Escapes a size container</p></div></div>
  <div style="height:0;overflow:hidden"><span style="contain:paint"><b style="position:fixed;top:390px;left:10px">Escapes an inline containment</b></span></div>
  <div style="height:0;overflow:hidden"><div style="will-change:transform"><p style="position:fixed;top:420px;left:10px;margin:0">Held by will-change</p></div></div>
  <div style="height:0;overflow:hidden"><div style="translate:0 0"><p style="position:fixed;top:450px;left:10px;margin:0">Held by translate</p></div></div>
  <div style="height:0;overflow:hidden"><span style="filter:blur(0)"><b style="position:fixed;top:480px;left:10px">Held by an inline filter</b></span></div>
  <div style="height:0;overflow:hidden"><div style="content-visibility:auto"><p style="position:fixed;top:510px;left:10px;margin:0">Held by content-visibility</p></div></div>
  <div style="height:0;overflow:clip;overflow-clip-margin:40px"><p style="margin:0">Painted in the clip margin</p></div>
  <div style="height:40px"></div>
  <div style="height:0;overflow:hidden;overflow-clip-margin:40px"><p style="margin:0">Hidden despite a clip margin</p></div>
  <div style="height:0;content-visibility:auto"><p>Collapsed under content-visibility</p></div>
  <details class="teaser"><summary>Teaser</summary><p>Shown although closed</p></details>
  <svg width="0" height="0" role="img" aria-label="Brand"><text x="0" y="15">Brand mark</text></svg>
  <button style="display:contents" aria-label="Close"><svg aria-hidden="true" width="16" height="16"><rect width="16" height="16"></rect></svg></button>
  <div style="display:contents;overflow:hidden"><button>Inside a clipping contents</button></div>
</body></html>`;

describe('visibilité observée sur Chromium, là où chaque propriété s\'applique', () => {
  const page = observedPage(RULES);

  it('ce qui ne fournit pas de bloc conteneur laisse échapper un absolute ou un fixed', () => {
    for (const name of [
      'Escapes a positioned contents',
      'Escapes an inline transform',
      'Escapes a size container',
      'Escapes an inline containment',
    ]) {
      assert.ok(check(page.root(), 'visible', { role: 'text', name }), name);
    }
  });

  it('ce qui en fournit un retient le fixed dans le rogneur', () => {
    for (const name of ['Held by will-change', 'Held by translate', 'Held by an inline filter', 'Held by content-visibility']) {
      assert.ok(check(page.root(), 'absent', { role: 'text', name }), name);
    }
  });

  it('une marge de rognage laisse voir, overflow:hidden non', () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Painted in the clip margin' }));
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Hidden despite a clip margin' }));
  });

  it('content-visibility:auto sur une boîte vide rogne comme contain:paint', () => {
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Collapsed under content-visibility' }));
  });

  it('un <details> fermé dont la feuille montre ::details-content laisse voir son contenu', () => {
    assert.ok(check(page.root(), 'visible', { role: 'text', name: 'Shown although closed' }));
    assert.match(page.rendered(), /text "Shown although closed"/);
  });

  it('un <svg> de taille nulle ne montre rien, ni lui ni son texte', () => {
    assert.equal(check(page.root(), 'visible', { role: 'group', name: 'Brand' }), false);
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Brand mark' }));
    assert.doesNotMatch(renderTree(page.root()), /Brand/);
  });

  /**
   * L'icône est `aria-hidden` : hors de l'arbre, mais c'est elle qui peint le
   * bouton sans boîte. Ne pas la compter cachait un bouton que l'on voit.
   */
  it('un bouton sans boîte peint par une icône aria-hidden est visible', () => {
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Close' }));
    assert.match(page.rendered(), /button "Close"/);
  });

  it('display:contents ne rogne pas, même en overflow:hidden', () => {
    assert.ok(check(page.root(), 'visible', { role: 'button', name: 'Inside a clipping contents' }));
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
 * s'applique pas à un élément sans boîte ; `content-visibility` pas davantage,
 * ni à une boîte en ligne, ni à une ligne de table, ni à un `::details-content`
 * en `display:contents`. Les cacher quand même donnait un faux rouge — et
 * `absent` vert — sur ce que l'utilisateur voit, là où 0.5.0 voyait juste.
 *
 * `content-visibility:auto` loin de l'écran saute son contenu : sa boîte vide
 * vient de la containment, pas de l'auteur, et le contenu reste rendu une fois
 * la page défilée.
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
    // Là où elle s'applique, elle cache : sur un bloc, et sur un groupe SVG.
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Block applies content-visibility' }));
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Hidden SVG group' }));
  });

  /** `overflow` rogne au bord de la boîte de remplissage : une bordure ne la remplit pas. */
  it('une boîte bordée dont la boîte de remplissage est vide cache son contenu', () => {
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Clipped under a border' }));
    assert.ok(check(page.root(), 'absent', { role: 'text', name: 'Clipped in an empty padding box' }));
  });

  it('preserve-3d et will-change:contain retiennent le fixed dans le rogneur', () => {
    for (const name of ['Held by preserve-3d', 'Held by will-change contain']) {
      assert.ok(check(page.root(), 'absent', { role: 'text', name }), name);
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
    assert.match(page.rendered(), /button "Load more"/);
    const target = { primary: { role: 'button' as const, name: 'Load more' } };
    assert.equal((await page.driver().resolve(target)).found, true);
    await page.driver().act({ kind: 'click', target });
  });
});

/**
 * Le contexte au bout d'un slot ne dépend pas de l'enfant slotté : calculé une
 * fois par slot, et chaque maillon de la racine shadow jugé une fois. Sans cela,
 * chaque enfant refaisait la chaîne entière — un coût en enfants × profondeur.
 */
describe('visibilité à travers un slot profond, jugée une fois par slot', () => {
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
      await tab.evaluate(`globalThis.__collect = ${collectTree.toString()}`);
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
      // Une lecture par élément de la page, plus la chaîne du slot une fois.
      assert.ok(reads < rows + 30, `${reads} boîtes lues pour ${rows} lignes`);
    } finally {
      await browser.close();
    }
  });
});
