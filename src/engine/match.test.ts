import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Locator } from '../driver/types.ts';
import { node } from './fixtures.ts';
import { matchNodes, matchOne } from './match.ts';

const tree = node('group', 'page', [
  node('list', 'Résultats', [
    node('listitem', '', [node('link', 'Chaise de bureau')]),
    node('listitem', '', [node('link', 'Lampe de bureau')]),
  ]),
  node('list', 'Panier', [node('listitem', '', [node('link', 'Chaise de bureau')])]),
  node('button', 'Valider'),
  node('button', 'Valider'),
]);

describe('matchNodes', () => {
  it('filtre par rôle et nom exact', () => {
    assert.equal(matchNodes(tree, { role: 'button', name: 'Valider' }).length, 2);
    assert.equal(matchNodes(tree, { role: 'button', name: 'Annuler' }).length, 0);
  });

  it('filtre par nom partiel', () => {
    const found = matchNodes(tree, { role: 'link', name: { contains: 'bureau' } });
    assert.equal(found.length, 3);
  });

  it('restreint la recherche au conteneur', () => {
    const inCart = matchNodes(tree, {
      role: 'link',
      within: { role: 'list', name: 'Panier' },
    });
    assert.equal(inCart.length, 1);
    assert.equal(inCart[0]?.name, 'Chaise de bureau');
  });

  it('exclut le conteneur lui-même des résultats', () => {
    const found = matchNodes(tree, { role: 'list', within: { role: 'list', name: 'Panier' } });
    assert.equal(found.length, 0);
  });

  it('désambiguïse par nth', () => {
    assert.equal(matchNodes(tree, { role: 'button', name: 'Valider', nth: 1 }).length, 1);
    assert.equal(matchNodes(tree, { role: 'button', name: 'Valider', nth: 7 }).length, 0);
  });

  it('matchOne refuse de choisir quand plusieurs correspondent', () => {
    assert.equal(matchOne(tree, { role: 'button', name: 'Valider' }), null);
    assert.notEqual(matchOne(tree, { role: 'list', name: 'Panier' }), null);
  });

  it('raises on a locator without a role or a non-empty name, instead of matching the whole tree', () => {
    for (const locator of [{}, { nth: 0 }, { name: '' }, { name: { contains: ' ' } }, { nth: 1, within: { name: '' } }]) {
      assert.throws(() => matchNodes(tree, locator as Locator), /neither a role nor a non-empty name/, JSON.stringify(locator));
    }
    // A role or a name anywhere in the chain is enough.
    assert.ok(matchNodes(tree, { nth: 0, within: { role: 'list', name: 'Panier' } }).length === 1);
  });

  it('raises on an unknown locator key, at any level, instead of ignoring it', () => {
    // Ignored, "rol" would match every node, and `visible` would hold on any screen.
    for (const locator of [{ rol: 'listitem' }, { role: 'listitem', within: { role: 'list', fallback: 'x' } }]) {
      assert.throws(() => matchNodes(tree, locator as unknown as Locator), /unknown key/, JSON.stringify(locator));
    }
  });
});
