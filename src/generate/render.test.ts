import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UINode } from '../driver/types.ts';
import { renderTree } from './render.ts';
import { checksMessage, stepMessage } from './prompt.ts';

function node(partial: Partial<UINode> & Pick<UINode, 'role'>): UINode {
  return {
    id: 'n0',
    name: '',
    state: { visible: true },
    rect: { x: 0, y: 0, width: 10, height: 10 },
    children: [],
    ...partial,
  };
}

describe('renderTree', () => {
  it('rend l\'identifiant de test en suffixe, quand il existe', () => {
    const root = node({
      role: 'group',
      children: [
        node({ role: 'button', name: 'Ajouter au panier', testId: 'add-to-cart' }),
        node({ role: 'button', name: 'Valider' }),
      ],
    });

    const lines = renderTree(root).split('\n');
    assert.equal(lines[1], '  button "Ajouter au panier" #add-to-cart');
    assert.equal(lines[2], '  button "Valider"');
  });
});

describe('messages de génération', () => {
  it('transmet la description de chaque capture, pas seulement son nom', () => {
    // La description est la seule intention dont dispose l'auteur du scénario
    // pour cadrer la capture : sans elle, le modèle devine — et sur le terrain
    // il a deviné un prix littéral comme cible.
    const message = stepMessage({
      intent: 'ouvrir le premier article',
      tree: 'group',
      location: '/',
      expectations: [],
      captures: { prix: 'le prix affiché' },
      availableCaptures: {},
    });
    assert.match(message, /- prix: le prix affiché/);

    const checks = checksMessage({
      tree: 'group',
      location: 'http://app.test/',
      expectations: [],
      captures: { commande: 'le numéro de commande' },
      availableCaptures: {},
    });
    assert.match(checks, /- commande: le numéro de commande/);
  });
});

describe('renderTree and unobserved zones', () => {
  it('marks each anchor, shows one with no box of its own, and adds one summary line', () => {
    const tree = node({
      role: 'group',
      name: 'page',
      children: [
        node({ role: 'button', name: 'Pay' }),
        node({ role: 'group', name: 'Payment', unobserved: 'frame content of iframe http://app.test/pay' }),
        node({ role: 'group', unobserved: 'open shadow root of x-notice', state: { visible: false } }),
      ],
    });

    assert.equal(
      renderTree(tree, ['other page open: http://app.test/receipt']),
      [
        'group "page"',
        '  button "Pay"',
        '  group "Payment" [unobserved]',
        '  group [unobserved]',
        '(2 unobserved zone(s): their content is not in this tree, so an absent check cannot be proven over one: ' +
          'scope it with within to a container holding no [unobserved] node; ' +
          'not observed either, whatever the scope: other page open: http://app.test/receipt)',
      ].join('\n'),
    );
  });

  it('says, with no anchor in the tree, that no scope avoids the zones of the screen as a whole', () => {
    const tree = node({ role: 'group', name: 'page', children: [node({ role: 'button', name: 'Pay' })] });
    assert.equal(
      renderTree(tree, ['other page open: http://app.test/receipt']),
      'group "page"\n  button "Pay"\n(not observed, whatever the scope: other page open: http://app.test/receipt)',
    );
  });

  it('renders a tree without zones exactly as before', () => {
    const tree = node({
      role: 'group',
      name: 'page',
      children: [node({ role: 'button', name: 'Pay' }), node({ role: 'text', name: 'Hidden', state: { visible: false } })],
    });
    assert.equal(renderTree(tree), 'group "page"\n  button "Pay"');
    assert.equal(renderTree(tree, []), 'group "page"\n  button "Pay"');
  });
});
