import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UINode } from '../driver/types.ts';
import {
  counted,
  evaluateCheck,
  InterpolationError,
  interpolate,
  interpolateLocator,
  readCapture,
  readsZones,
  redact,
  SecretRegistry,
  toNumber,
  usesEnv,
} from './assert.ts';
import { matchNodes } from './match.ts';
import { node } from './fixtures.ts';

/** Contexte d'évaluation minimal : la plupart des vérifications ignorent l'URL. */
function on(root: UINode, bag: Record<string, string> = {}, location = 'http://app.test/') {
  return { root, location, bag };
}

describe('readCapture', () => {
  const sentence = node('text', 'Votre commande CMD-1042 est confirmée');
  const from = { role: 'text' as const };

  it('lit tout le nœud sans borne', () => {
    assert.equal(readCapture(sentence, { from, extract: 'text' }), 'Votre commande CMD-1042 est confirmée');
  });

  it('lit entre deux bornes, ou depuis une seule', () => {
    assert.equal(
      readCapture(sentence, { from, extract: 'text', after: 'commande ', before: ' est' }),
      'CMD-1042',
    );
    assert.equal(readCapture(sentence, { from, extract: 'text', after: 'est ' }), 'confirmée');
    assert.equal(readCapture(sentence, { from, extract: 'text', before: ' commande' }), 'Votre');
  });

  it('cherche "before" après "after", pas avant', () => {
    const repeated = node('text', 'Total : 12 € dont TVA : 2 €');
    assert.equal(
      readCapture(repeated, { from, extract: 'text', after: 'TVA : ', before: ' €' }),
      '2',
    );
  });

  it('rend null quand une borne manque, plutôt que la phrase entière', () => {
    assert.equal(readCapture(sentence, { from, extract: 'text', after: 'absent' }), null);
    assert.equal(readCapture(sentence, { from, extract: 'text', before: 'absent' }), null);
  });

  it('rend null quand rien ne reste entre les bornes', () => {
    assert.equal(readCapture(node('text', 'Réf :   .'), { from, extract: 'text', after: ':', before: '.' }), null);
  });

  it('lit un nombre dans une phrase, dans le format affiché', () => {
    const paid = node('text', 'Vous avez payé 1 234,56 € le 3 mars');
    assert.equal(
      readCapture(paid, { from, extract: 'number', after: 'payé ', before: ' le' }),
      '1234.56',
    );
    assert.equal(readCapture(paid, { from, extract: 'number', after: 'Vous ', before: ' avez' }), null);
  });

  it("ne soude pas le nombre lu à ceux qui le suivent", () => {
    const paid = node('text', 'Montant payé : 129,00 € pour 3 articles');
    assert.equal(readCapture(paid, { from, extract: 'number', after: 'payé : ' }), '129');
  });

  it('ne lit pas le tiret d\'une référence comme un signe', () => {
    const file = node('text', 'Dossier CMD-1042 ouvert');
    assert.equal(readCapture(file, { from, extract: 'number', after: 'Dossier ' }), '1042');
  });

  it('borne aussi la valeur d\'un champ', () => {
    const field = { ...node('textbox', 'Lien'), value: 'https://app.test/r/ABC?x=1' };
    assert.equal(readCapture(field, { from, extract: 'value', after: '/r/', before: '?' }), 'ABC');
  });
});

describe('une capture vide dans une cible', () => {
  const root = node('group', 'page', [node('listitem', 'autre chose'), node('text', '')]);

  it('lève plutôt que de tout désigner', () => {
    assert.throws(() => interpolateLocator({ role: 'listitem', name: { contains: '{{r}}' } }, { r: '' }), /is empty/);
    assert.throws(() => interpolateLocator({ role: 'text', name: '{{r}}' }, { r: ' ' }), /is empty/);
  });

  it('laisse un nom écrit vide, qui a son sens dans une résolution existante', () => {
    assert.deepEqual(matchNodes(root, interpolateLocator({ role: 'text', name: '' }, {})), [root.children[1]]);
  });
});

describe('toNumber', () => {
  it('lit les formats français et anglais', () => {
    assert.equal(toNumber('129,00 €'), 129);
    assert.equal(toNumber('$1,234.56'), 1234.56);
    assert.equal(toNumber('1 234,56 €'), 1234.56);
    assert.equal(toNumber('1.234,56'), 1234.56);
    assert.equal(toNumber('42'), 42);
    assert.equal(toNumber('-3,5'), -3.5);
  });

  it('traite un point suivi de trois chiffres comme séparateur de milliers', () => {
    assert.equal(toNumber('1.234'), 1234);
    assert.equal(toNumber('1.23'), 1.23);
  });

  it('renvoie null quand il n\'y a pas de nombre', () => {
    assert.equal(toNumber('gratuit'), null);
    assert.equal(toNumber(''), null);
  });
});

describe('interpolate', () => {
  it('remplace les captures', () => {
    assert.equal(interpolate('total {{prix}} €', { prix: '42' }), 'total 42 €');
  });

  it('signale les captures inconnues plutôt que de produire un texte vide', () => {
    assert.throws(
      () => interpolate('{{absent}}', {}),
      (error: unknown) => error instanceof InterpolationError && error.missing.includes('absent'),
    );
  });

  /**
   * Le fichier de résolution vit dans git : un mot de passe recopié dedans y
   * reste pour toujours. Le template y va, la valeur est lue à l'exécution.
   */
  it('résout une variable d\'environnement à l\'exécution', () => {
    process.env['QAI_TEST_SECRET'] = 'ouvre-toi';
    try {
      assert.equal(interpolate('{{env.QAI_TEST_SECRET}}', {}), 'ouvre-toi');
      assert.equal(usesEnv('{{env.QAI_TEST_SECRET}}'), true);
      assert.equal(usesEnv('{{prix}}'), false);
    } finally {
      delete process.env['QAI_TEST_SECRET'];
    }
  });

  /**
   * Une variable absente doit crier. Remplir un champ mot de passe avec du
   * vide échouerait six étapes plus loin, sur un message muet sur la cause.
   */
  it('nomme la variable d\'environnement manquante', () => {
    delete process.env['QAI_TEST_ABSENT'];
    assert.throws(
      () => interpolate('{{env.QAI_TEST_ABSENT}}', {}),
      (error: unknown) =>
        error instanceof InterpolationError &&
        error.missing.includes('env.QAI_TEST_ABSENT') &&
        /undefined environment variable\(s\): QAI_TEST_ABSENT/.test(error.message),
    );
  });

  it('distingue capture manquante et variable manquante dans le même message', () => {
    delete process.env['QAI_TEST_ABSENT'];
    assert.throws(
      () => interpolate('{{inconnu}}/{{env.QAI_TEST_ABSENT}}', {}),
      (error: unknown) =>
        error instanceof InterpolationError &&
        /unknown capture\(s\): inconnu/.test(error.message) &&
        /undefined environment variable/.test(error.message),
    );
  });

  it('efface les valeurs secrètes d\'un message de rapport', () => {
    assert.equal(redact('saisie « hunter2 » refusée', ['hunter2']), 'saisie « [secret] » refusée');
    assert.equal(redact('rien à cacher', []), 'rien à cacher');
    assert.equal(redact('rien à cacher', ['']), 'rien à cacher');
  });
});

describe('evaluateCheck', () => {
  const tree = node('group', 'page', [
    node('text', '2', [], { id: 'cart' }),
    node('text', '129,00 €'),
    node('list', 'Résultats', [node('listitem', 'a'), node('listitem', 'b')]),
    node('checkbox', 'CGV', [], { state: { visible: true, checked: true } }),
    node('button', 'Masqué', [], { state: { visible: false } }),
  ]);

  it('compare un texte', () => {
    assert.deepEqual(evaluateCheck({ check: 'textEquals', target: { role: 'text', name: '2' }, value: '2' }, on(tree)), { ok: true });
    const bad = evaluateCheck({ check: 'textEquals', target: { role: 'text', name: '2' }, value: '3' }, on(tree));
    assert.equal(bad.ok, false);
    assert.match(bad.ok === false ? bad.reason : '', /expected "3", observed "2"/);
  });

  it('compare un nombre indépendamment du format', () => {
    const result = evaluateCheck(
      { check: 'numberEquals', target: { role: 'text', name: '129,00 €' }, value: '{{prix}}' },
      on(tree, { prix: '129.00' }),
    );
    assert.deepEqual(result, { ok: true });
  });

  it('compte les éléments', () => {
    const ok = evaluateCheck(
      { check: 'countAtLeast', target: { role: 'listitem', within: { role: 'list', name: 'Résultats' } }, value: 2 },
      on(tree),
    );
    assert.deepEqual(ok, { ok: true });

    const ko = evaluateCheck(
      { check: 'countAtLeast', target: { role: 'listitem', within: { role: 'list', name: 'Résultats' } }, value: 5 },
      on(tree),
    );
    assert.equal(ko.ok, false);
  });

  it('vérifie un état', () => {
    assert.deepEqual(
      evaluateCheck({ check: 'stateIs', target: { role: 'checkbox' }, value: 'checked' }, on(tree)),
      { ok: true },
    );
  });

  it('distingue présent-mais-invisible d\'absent', () => {
    const invisible = evaluateCheck({ check: 'visible', target: { role: 'button', name: 'Masqué' } }, on(tree));
    assert.equal(invisible.ok, false);
    assert.match(invisible.ok === false ? invisible.reason : '', /not visible/);

    assert.deepEqual(
      evaluateCheck({ check: 'absent', target: { role: 'button', name: 'Masqué' } }, on(tree)),
      { ok: true },
    );
  });

  /**
   * Le seul cas où une assertion ne regarde pas l'arbre. C'est ce qui rend
   * exprimable « l'utilisateur est redirigé vers la connexion », donc toute la
   * famille des parcours de droits d'accès.
   */
  it('vérifie l\'adresse courante sans cible', () => {
    const ici = on(tree, {}, 'http://app.test/connexion?next=/admin');

    assert.deepEqual(evaluateCheck({ check: 'urlContains', value: '/connexion' }, ici), { ok: true });
    assert.deepEqual(
      evaluateCheck({ check: 'urlEquals', value: 'http://app.test/connexion?next=/admin' }, ici),
      { ok: true },
    );

    const ko = evaluateCheck({ check: 'urlContains', value: '/tableau-de-bord' }, ici);
    assert.equal(ko.ok, false);
    assert.match(ko.ok === false ? ko.reason : '', /not found in URL/);
  });

  /**
   * Barre finale, paramètres et fragment font partie de ce qui est affirmé :
   * les normaliser ferait passer une redirection vers « /connexion?next=/admin »
   * pour une redirection vers « /connexion ».
   */
  it('compare l\'URL telle quelle, sans normaliser', () => {
    const ici = on(tree, {}, 'http://app.test/panier/');
    assert.equal(evaluateCheck({ check: 'urlEquals', value: 'http://app.test/panier' }, ici).ok, false);
  });

  /**
   * Toute adresse contient la chaîne vide : une capture revenue vide au rejeu
   * ferait de la vérification un vert inconditionnel.
   */
  it('refuse un urlContains vide, littéral ou interpolé', () => {
    const ici = on(tree, { vide: '' }, 'http://app.test/connexion');
    for (const value of ['', '{{vide}}']) {
      const ko = evaluateCheck({ check: 'urlContains', value }, ici);
      assert.equal(ko.ok, false, value);
      assert.match(ko.ok === false ? ko.reason : '', /empty/, value);
    }
  });

  it('interpole une capture dans l\'URL attendue', () => {
    const ici = on(tree, { id: '42' }, 'http://app.test/eleves/42');
    assert.deepEqual(evaluateCheck({ check: 'urlContains', value: '/eleves/{{id}}' }, ici), { ok: true });

    assert.throws(
      () => evaluateCheck({ check: 'urlContains', value: '/eleves/{{absent}}' }, ici),
      InterpolationError,
    );
  });

  /**
   * v3 : une valeur relative se résout contre la base de l'exécution, puis se
   * compare strictement. C'est ce qui rend l'assertion rejouable sur un autre
   * port sans rien céder sur ce qu'elle affirme.
   */
  describe('urlEquals relatif à la base', () => {
    const at = (location: string, baseUrl?: string, bag: Record<string, string> = {}) => ({
      ...on(tree, bag, location),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    });

    it('résout sous une base à préfixe, barre finale absente comprise', () => {
      const ici = at('http://127.0.0.1:9000/ecole/eleves/42', 'http://127.0.0.1:9000/ecole');
      assert.deepEqual(evaluateCheck({ check: 'urlEquals', value: 'eleves/42' }, ici), { ok: true });
      assert.deepEqual(evaluateCheck({ check: 'urlEquals', value: '/ecole/eleves/42' }, ici), { ok: true });
    });

    it('garde la requête et le fragment dans ce qui est affirmé', () => {
      const ici = at('http://127.0.0.1:9000/app/orders?id=3#top', 'http://127.0.0.1:9000/app/');
      assert.deepEqual(evaluateCheck({ check: 'urlEquals', value: 'orders?id=3#top' }, ici), { ok: true });

      const sansFragment = evaluateCheck({ check: 'urlEquals', value: 'orders?id=3' }, ici);
      assert.equal(sansFragment.ok, false);
      // La raison montre l'adresse résolue : c'est elle qui a été comparée.
      assert.match(
        sansFragment.ok === false ? sansFragment.reason : '',
        /expected URL "http:\/\/127\.0\.0\.1:9000\/app\/orders\?id=3"/,
      );
      assert.equal(evaluateCheck({ check: 'urlEquals', value: 'orders?id=4#top' }, ici).ok, false);
    });

    it('lit « . » comme la base elle-même, barre finale comprise', () => {
      const base = 'http://127.0.0.1:9000/app';
      assert.deepEqual(evaluateCheck({ check: 'urlEquals', value: '.' }, at(`${base}/`, base)), { ok: true });
      assert.equal(evaluateCheck({ check: 'urlEquals', value: '.' }, at(`${base}/x`, base)).ok, false);
    });

    it('compare une valeur absolue telle quelle, base ou pas', () => {
      const ici = at('http://app.test/panier/', 'http://autre.test/');
      assert.deepEqual(evaluateCheck({ check: 'urlEquals', value: 'http://app.test/panier/' }, ici), { ok: true });
      assert.equal(evaluateCheck({ check: 'urlEquals', value: 'http://app.test/panier' }, ici).ok, false);
    });

    it('compare brut sans base, et dit pourquoi une valeur relative ne peut pas passer', () => {
      const result = evaluateCheck({ check: 'urlEquals', value: 'orders' }, at('http://app.test/orders'));
      assert.equal(result.ok, false);
      assert.match(result.ok === false ? result.reason : '', /no base URL is known/);
    });

    /**
     * Une capture revenue vide ne doit pas devenir « on est à la racine » :
     * l'analyse d'URL résoudrait « » en la base elle-même.
     */
    it('fait échouer une valeur vide ou bordée de blancs au lieu de la lire comme la base', () => {
      const base = 'http://h:2/app';
      const racine = at('http://h:2/app/', base, { vide: '', blanc: ' ' });
      for (const value of ['{{vide}}', '{{blanc}}', '']) {
        const result = evaluateCheck({ check: 'urlEquals', value }, racine);
        assert.equal(result.ok, false, value);
        assert.match(result.ok === false ? result.reason : '', /empty value/);
      }
      const commandes = at('http://h:2/app/orders', base);
      assert.equal(evaluateCheck({ check: 'urlEquals', value: 'orders\n' }, commandes).ok, false);
    });

    it('laisse urlContains en sous-chaîne brute', () => {
      const ici = at('http://127.0.0.1:9000/app/orders', 'http://127.0.0.1:9000/app/');
      assert.deepEqual(evaluateCheck({ check: 'urlContains', value: 'orders' }, ici), { ok: true });
      // « . » n'est pas résolu : une sous-chaîne n'a pas de base.
      assert.equal(evaluateCheck({ check: 'urlContains', value: './orders' }, ici).ok, false);
    });

    it('masque l\'adresse attendue quand elle puise dans l\'environnement', () => {
      process.env['QAI_TEST_SEGMENT'] = 'jeton-secret-123';
      try {
        const ici = at('http://127.0.0.1:9000/app/autre', 'http://127.0.0.1:9000/app/');
        const result = evaluateCheck({ check: 'urlEquals', value: 'clef/{{env.QAI_TEST_SEGMENT}}' }, ici);
        assert.equal(result.ok, false);
        const reason = result.ok === false ? result.reason : '';
        assert.match(reason, /expected URL "\[secret\]"/);
        assert.doesNotMatch(reason, /jeton-secret-123/);

        const ok = at('http://127.0.0.1:9000/app/clef/jeton-secret-123', 'http://127.0.0.1:9000/app/');
        assert.deepEqual(
          evaluateCheck({ check: 'urlEquals', value: 'clef/{{env.QAI_TEST_SEGMENT}}' }, ok),
          { ok: true },
        );
      } finally {
        delete process.env['QAI_TEST_SEGMENT'];
      }
    });
  });

  it('échoue clairement quand la cible n\'existe pas', () => {
    const result = evaluateCheck({ check: 'textEquals', target: { role: 'text', name: 'inconnu' }, value: 'x' }, on(tree));
    assert.equal(result.ok, false);
    assert.match(result.ok === false ? result.reason : '', /no element/);
  });

  it('tolère une valeur numérique venue du schéma de génération', () => {
    // Le schéma de sortie autorise un nombre (countAtLeast l'exige) : un modèle
    // qui émet { value: 129 } pour numberEquals ne doit pas produire un
    // TypeError sur .replace, mais une comparaison normale.
    const ecran = node('group', 'page', [node('text', '129,00 €')]);
    const check = {
      check: 'numberEquals',
      target: { role: 'text' },
      value: 129 as unknown as string,
    } as const;

    assert.deepEqual(evaluateCheck(check, { root: ecran, location: 'http://app.test/', bag: {} }), { ok: true });
  });

  it('ne recopie pas un secret non numérique dans le message de format', () => {
    // `numberEquals` construisait ses deux messages avec la valeur résolue au
    // lieu de `shown`. Comparer un secret non numérique le recopiait donc en
    // clair dans le rapport — c'est-à-dire dans les journaux d'une CI, qui
    // sont archivés et souvent lisibles par toute l'organisation.
    process.env['QAI_TEST_SECRET'] = 'hunter2';
    try {
      const ecran = node('group', 'page', [node('text', 'gratuit')]);
      const result = evaluateCheck(
        { check: 'numberEquals', target: { role: 'text' }, value: '{{env.QAI_TEST_SECRET}}' },
        on(ecran),
      );
      assert.equal(result.ok, false);
      const reason = result.ok === false ? result.reason : '';
      assert.doesNotMatch(reason, /hunter2/);
      assert.match(reason, /non-numeric value: "gratuit" vs "\[secret\]"/);
    } finally {
      delete process.env['QAI_TEST_SECRET'];
    }
  });

  it('ne le recopie pas non plus par le message d\'inégalité', () => {
    // Un code à quatre chiffres passe `toNumber` : il ne sort pas par le
    // message de format mais par l'autre, celui qui compare les deux nombres.
    // Masquer un seul des deux chemins ne ferme que la moitié de la fuite.
    process.env['QAI_TEST_SECRET'] = '4242';
    try {
      const ecran = node('group', 'page', [node('text', '7')]);
      const result = evaluateCheck(
        { check: 'numberEquals', target: { role: 'text' }, value: '{{env.QAI_TEST_SECRET}}' },
        on(ecran),
      );
      assert.equal(result.ok, false);
      const reason = result.ok === false ? result.reason : '';
      assert.doesNotMatch(reason, /4242/);
      assert.match(reason, /expected \[secret\], observed 7/);
    } finally {
      delete process.env['QAI_TEST_SECRET'];
    }
  });

  it('masque le secret même quand c\'est la page qui le renvoie', () => {
    // `shown` ne protège que la valeur attendue. Quand l'application réaffiche
    // ce qui a été saisi, le secret arrive par `observed`, qu'aucune branche
    // ne masque : seul le filet posé à la sortie de `evaluateCheck` l'attrape.
    process.env['QAI_TEST_SECRET'] = 'hunter2';
    try {
      const ecran = node('group', 'page', [node('text', 'Mot de passe : hunter2')]);
      const result = evaluateCheck(
        { check: 'textEquals', target: { role: 'text' }, value: '{{env.QAI_TEST_SECRET}}' },
        on(ecran),
      );
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.ok === false ? result.reason : '', /hunter2/);
    } finally {
      delete process.env['QAI_TEST_SECRET'];
    }
  });

  it('laisse le message intact quand la valeur ne vient pas de l\'environnement', () => {
    // Le filet ne doit pas dégrader le diagnostic ordinaire : sans secret, le
    // message garde la valeur attendue, qui est ce qui rend l'échec lisible.
    const ecran = node('group', 'page', [node('text', '7')]);
    const result = evaluateCheck(
      { check: 'numberEquals', target: { role: 'text' }, value: '42' },
      on(ecran),
    );
    assert.equal(result.ok, false);
    assert.match(result.ok === false ? result.reason : '', /expected 42, observed 7/);
  });
});

describe('textContains vide', () => {
  it('échoue plutôt que d\'être vrai sur tout texte', () => {
    const root = node('group', 'page', [node('text', 'Commande CMD-1')]);
    const check = { check: 'textContains', target: { role: 'text' }, value: '{{numero}}' } as const;
    const result = evaluateCheck(check, on(root, { numero: '' }));
    assert.deepEqual(result, {
      ok: false,
      reason: 'textContains value is empty: every text contains it, so it proves nothing',
    });
    assert.deepEqual(evaluateCheck(check, on(root, { numero: 'CMD-1' })), { ok: true });
  });
});

describe('absent and unobserved zones', () => {
  const zone = (reason: string, children: UINode[] = [], extra: Partial<UINode> = {}): UINode =>
    node('group', '', children, { unobserved: reason, ...extra });
  const alert = { check: 'absent' as const, target: { role: 'alert' as const } };
  const inCart = { check: 'absent' as const, target: { role: 'alert' as const, within: { role: 'group' as const, name: 'Cart' } } };

  function tree(): UINode {
    return node('group', 'page', [
      node('group', 'Cart', [node('button', 'Pay')]),
      zone('open shadow root of x-promo'),
    ]);
  }

  it('passes with no warning when nothing is unobserved', () => {
    const plain = node('group', 'page', [node('button', 'Pay')]);
    for (const strict of [false, true]) {
      assert.deepEqual(evaluateCheck(alert, { ...on(plain), strict }), { ok: true });
    }
  });

  it('fails under strict mode, and passes with the same text as a warning without it', () => {
    const text = 'cannot prove absence: 1 unobserved zone(s): open shadow root of x-promo';
    assert.deepEqual(evaluateCheck(alert, { ...on(tree()), strict: true }), { ok: false, reason: text });
    assert.deepEqual(evaluateCheck(alert, on(tree())), { ok: true, warning: text });
  });

  it('still fails on a visible match, zones or not', () => {
    const shown = node('group', 'page', [node('alert', 'Declined'), zone('frame content of iframe about:blank')]);
    for (const strict of [false, true]) {
      assert.deepEqual(evaluateCheck(alert, { ...on(shown), strict }), { ok: false, reason: '1 element(s) still present' });
    }
  });

  it('counts only the zones inside a `within` match, the container included', () => {
    for (const strict of [false, true]) {
      assert.deepEqual(evaluateCheck(inCart, { ...on(tree()), strict }), { ok: true });
    }
    const hostIsCart = node('group', 'page', [zone('open shadow root of x-cart', [], { name: 'Cart' })]);
    assert.match(
      (evaluateCheck(inCart, { ...on(hostIsCart), strict: true }) as { reason: string }).reason,
      /open shadow root of x-cart/,
    );
    const nested = node('group', 'page', [node('group', 'Cart', [node('group', '', [zone('closed shadow root of x-total')])])]);
    assert.match((evaluateCheck(inCart, { ...on(nested), strict: true }) as { reason: string }).reason, /closed shadow root/);
  });

  it('counts the whole tree when `within` matches nothing', () => {
    const lost = { check: 'absent' as const, target: { role: 'alert' as const, within: { role: 'dialog' as const } } };
    assert.match((evaluateCheck(lost, { ...on(tree()), strict: true }) as { reason: string }).reason, /x-promo/);
  });

  it("always counts the screen's own zones", () => {
    const plain = node('group', 'page', [node('group', 'Cart', [node('button', 'Pay')])]);
    const result = evaluateCheck(inCart, { ...on(plain), unobserved: ['other page open: http://app.test/receipt'], strict: true });
    assert.deepEqual(result, {
      ok: false,
      reason: 'cannot prove absence: 1 unobserved zone(s): other page open: http://app.test/receipt',
    });
  });

  it('lists each distinct reason once, with its count, and at most five', () => {
    const many = node('group', 'page', [
      ...Array.from({ length: 3 }, () => zone('open shadow root of x-card')),
      ...Array.from({ length: 6 }, (_, index) => zone(`frame content of iframe http://app.test/${index}`)),
    ]);
    const reason = (evaluateCheck(alert, { ...on(many), strict: true }) as { reason: string }).reason;
    assert.equal(
      reason,
      'cannot prove absence: 9 unobserved zone(s): open shadow root of x-card (×3); frame content of iframe http://app.test/0; ' +
        'frame content of iframe http://app.test/1; frame content of iframe http://app.test/2; frame content of iframe http://app.test/3; and 2 more',
    );
  });

  it('masks a known secret in the warning', () => {
    const leaky = node('group', 'page', [zone('frame content of iframe http://app.test/?token=s3cr3t-value')]);
    const secrets = new SecretRegistry();
    secrets.add('s3cr3t-value');
    const result = evaluateCheck(alert, { ...on(leaky), secrets });
    assert.equal(result.ok, true);
    assert.doesNotMatch((result as { warning: string }).warning, /s3cr3t-value/);
  });

  it('hints, on a failing positive check, that the target may be in a zone; never on a passing one', () => {
    const visible = { check: 'visible' as const, target: { role: 'alert' as const, name: 'Declined' } };
    assert.deepEqual(evaluateCheck(visible, on(tree())), {
      ok: false,
      reason: 'no element matches the target; the target may be inside an unobserved zone: open shadow root of x-promo',
    });
    const pay = { check: 'visible' as const, target: { role: 'button' as const, name: 'Pay' } };
    assert.deepEqual(evaluateCheck(pay, on(tree())), { ok: true });
    const outside = { check: 'visible' as const, target: { role: 'alert' as const, within: { role: 'group' as const, name: 'Cart' } } };
    assert.deepEqual(evaluateCheck(outside, on(tree())), { ok: false, reason: 'no element matches the target' });
  });

  it('never matches an anchor kept only to mark its zone', () => {
    // Not visible, no child: a tree read without zones would not hold it.
    const marker = zone('open shadow root of x-badge', [], { name: 'Badge', state: { visible: false } });
    const root = node('group', 'page', [marker, node('group', 'Badge', [node('text', 'New')])]);
    assert.deepEqual(matchNodes(root, { role: 'group', name: 'Badge' }).map((each) => each.children.length), [1]);
    assert.deepEqual(evaluateCheck({ check: 'countAtLeast', target: { role: 'group', name: 'Badge' }, value: 2 }, on(root)), {
      ok: false,
      reason: 'expected at least 2, observed 1; the target may be inside an unobserved zone: open shadow root of x-badge',
    });
  });

  it('never matches an invisible node kept only for the anchors under it', () => {
    // Three results hidden by a regression, each holding an icon component:
    // read without zones, each invisible item is an invisible leaf, dropped.
    const hidden = { visible: false };
    const item = (): UINode => node('listitem', '', [zone('open shadow root of x-icon', [], { state: hidden })], { state: hidden });
    const root = node('group', 'page', [node('list', '', [item(), item(), item()], { state: hidden })]);
    const count = { check: 'countAtLeast' as const, target: { role: 'listitem' as const }, value: 3 };
    assert.deepEqual(evaluateCheck(count, on(root)), {
      ok: false,
      reason: 'expected at least 3, observed 0; the target may be inside an unobserved zone: open shadow root of x-icon (×3)',
    });
    assert.deepEqual(matchNodes(root, { role: 'list' }), []);
    // A visible child keeps the node in any tree, zones or not.
    const shown = node('group', 'page', [node('listitem', '', [node('text', 'Kept'), zone('open shadow root of x-icon', [], { state: hidden })], { state: hidden })]);
    assert.equal(matchNodes(shown, { role: 'listitem' }).length, 1);
  });
});

describe('countAtLeast counts what is shown', () => {
  const hidden = { visible: false };
  const items = { role: 'listitem' as const, within: { role: 'list' as const, name: 'Results' } };
  const atLeast = (value: number) => ({ check: 'countAtLeast' as const, target: items, value });
  const page = (...listed: UINode[]): UINode => node('group', 'page', [node('list', 'Results', listed)]);

  it('does not count an element with no name, no value and no content', () => {
    // One result and the empty placeholder a failed load left behind.
    const root = page(node('listitem', 'Desk'), node('listitem', ''));
    assert.equal(matchNodes(root, items).length, 2);
    assert.equal(evaluateCheck(atLeast(2), on(root)).ok, false);
    assert.deepEqual(evaluateCheck(atLeast(1), on(root)), { ok: true });
    // Nothing under it shows anything either: an unnamed image, an unnamed wrapper, a named group left empty.
    const hollow = page(
      node('listitem', 'Desk'),
      node('listitem', '', [node('group', '', [node('image', '')]), node('group', 'Skeleton')]),
      node('listitem', '', [], { value: '' }),
      node('listitem', '', [], { value: '  ' }),
    );
    assert.deepEqual(counted(matchNodes(hollow, items)).map((each) => each.name), ['Desk']);
  });

  it('counts an unnamed element that holds a named one', () => {
    const row = (): UINode => node('listitem', '', [node('group', '', [node('image', ''), node('text', 'Desk')])]);
    assert.deepEqual(evaluateCheck(atLeast(2), on(page(row(), row()))), { ok: true });
  });

  it('counts an unnamed control', () => {
    // An icon button without a label, a bare field: a gesture can aim at them.
    const root = node('group', 'page', [node('button', ''), node('textbox', ''), node('image', '')]);
    assert.deepEqual(evaluateCheck({ check: 'countAtLeast', target: { role: 'button' }, value: 1 }, on(root)), { ok: true });
    assert.deepEqual(evaluateCheck({ check: 'countAtLeast', target: { role: 'textbox' }, value: 1 }, on(root)), { ok: true });
    assert.equal(evaluateCheck({ check: 'countAtLeast', target: { role: 'image' }, value: 1 }, on(root)).ok, false);
    const cells = node('group', 'page', [node('row', '', [node('cell', '', [node('checkbox', '')]), node('cell', '')])]);
    assert.equal(counted(matchNodes(cells, { role: 'cell' })).length, 1);
  });

  it('counts an element that only carries a value', () => {
    const bars = node('group', 'page', [
      node('progressbar', '', [], { value: '40' }),
      node('progressbar', '', [], { value: '75' }),
      node('progressbar', ''),
    ]);
    const check = (value: number) => ({ check: 'countAtLeast' as const, target: { role: 'progressbar' as const }, value });
    assert.deepEqual(evaluateCheck(check(2), on(bars)), { ok: true });
    assert.equal(evaluateCheck(check(3), on(bars)).ok, false);
    // A value on a hidden element shows nothing.
    const gone = node('group', 'page', [node('progressbar', '', [], { value: '40', state: hidden })]);
    assert.equal(evaluateCheck(check(1), on(gone)).ok, false);
  });

  it('counts a hidden wrapper of a shown element, never a hidden leaf', () => {
    // A box-less wrapper a driver judges hidden, around a result that is shown.
    const wrapped = node('listitem', '', [node('text', 'Desk')], { state: hidden });
    // Hidden leaves, whatever they carry: a name, a control, a value.
    const leaves = [
      node('listitem', 'Chair', [], { state: hidden }),
      node('listitem', '', [node('button', 'Add', [], { state: hidden })], { state: hidden }),
      node('listitem', '', [node('textbox', '', [], { value: '2', state: hidden })]),
    ];
    const root = page(wrapped, ...leaves);
    assert.equal(matchNodes(root, items).length, 4);
    assert.deepEqual(counted(matchNodes(root, items)), [wrapped]);
    assert.equal(evaluateCheck(atLeast(2), on(root)).ok, false);
    assert.deepEqual(evaluateCheck(atLeast(1), on(root)), { ok: true });
  });

  it('counts the anchor of an unobserved zone', () => {
    // Each result is a component whose content the driver does not read:
    // nothing says it is empty.
    const card = (state = { visible: true }): UINode => node('listitem', '', [], { unobserved: 'open shadow root of x-card', state });
    assert.deepEqual(evaluateCheck(atLeast(2), on(page(card(), card()))), { ok: true });
    // Under an element, too.
    const holder = (): UINode => node('listitem', '', [node('group', '', [], { unobserved: 'closed shadow root of x-card', state: hidden })]);
    assert.deepEqual(evaluateCheck(atLeast(2), on(page(holder(), holder()))), { ok: true });
    // The rule itself keeps an anchor that is not visible, as the pruned tree
    // does; no locator matches one that is a leaf (see `marksOnly`).
    assert.equal(counted([card(hidden)]).length, 1);
    assert.equal(evaluateCheck(atLeast(1), on(page(card(hidden)))).ok, false);
  });

  it('needs a look that asked for zones, as absent does', () => {
    // The mark is on the tree only when the look asked for it: replay asks in
    // every step holding a check this is true of.
    assert.equal(readsZones(atLeast(2)), true);
    assert.equal(readsZones({ check: 'absent', target: items }), true);
    assert.equal(readsZones({ check: 'visible', target: items }), false);
    assert.equal(readsZones({ check: 'textEquals', target: items, value: 'Desk' }), false);
    assert.equal(readsZones({ check: 'noConsoleErrors' }), false);
    // The same hosts read without zones are empty elements.
    const bare = (): UINode => node('listitem', '');
    assert.equal(evaluateCheck(atLeast(2), on(page(bare(), bare()))).ok, false);
  });

  it('says how many matches show nothing', () => {
    const root = page(node('listitem', 'Desk'), node('listitem', ''), node('listitem', '', [node('image', '')]));
    assert.deepEqual(evaluateCheck(atLeast(2), on(root)), {
      ok: false,
      reason: 'expected at least 2, observed 1; 2 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)',
    });
    // Nothing is added when every match counts.
    assert.deepEqual(evaluateCheck(atLeast(2), on(page(node('listitem', 'Desk')))), {
      ok: false,
      reason: 'expected at least 2, observed 1',
    });
    assert.deepEqual(evaluateCheck(atLeast(2), on(page())), { ok: false, reason: 'expected at least 2, observed 0' });
  });

  it('does not count an element named only by characters nobody sees', () => {
    // The row of a loading skeleton: its only text is a zero-width character,
    // which a driver that trims white space leaves as a name.
    for (const blank of ['\u200c', '\u200b', '\u200d', '\u2060', '\u00ad', '\ufeff', '\u3164', '\u2800', '\u200b\u200c ', ' ', '\u00a0', '\t']) {
      const label = `U+${[...blank].map((char) => char.codePointAt(0)?.toString(16)).join(' U+')}`;
      const root = page(node('listitem', 'Order 1042'), node('listitem', blank), node('listitem', blank));
      assert.deepEqual(
        evaluateCheck(atLeast(3), on(root)),
        {
          ok: false,
          reason:
            'expected at least 3, observed 1; 2 more match but show nothing (no name, no value, no named content, or hidden; a group counts only by its content)',
        },
        label,
      );
      // Through what it holds, too: a table row whose cells are skeletons.
      const rows = page(node('listitem', '', [node('cell', blank), node('cell', blank)]));
      assert.equal(counted(matchNodes(rows, items)).length, 0, label);
      // And as a value.
      const valued = page(node('listitem', '', [], { value: blank }));
      assert.equal(counted(matchNodes(valued, items)).length, 0, label);
    }
    // Any character that leaves ink is a name: a dash, a digit, an emoji, a
    // word behind a zero-width space.
    for (const name of [
      '—',
      '…',
      '0',
      '★',
      '👍',
      '\u200bDesk',
      '🇫🇷',
      '1\ufe0f\u20e3',
      '👨\u200d👩\u200d👧',
      '価',
      '\u200fשלום',
      '€',
      'e\u0301',
    ]) {
      assert.equal(counted(matchNodes(page(node('listitem', name)), items)).length, 1, name);
      assert.equal(counted(matchNodes(page(node('listitem', '', [], { value: name })), items)).length, 1, name);
    }
    // Control and format characters alone leave none: a stray control, a
    // bidirectional override, a joiner between nothing.
    for (const blank of ['\u0001', '\u202e', '\u202a\u202c', '\u200d\u200d']) {
      assert.equal(counted(matchNodes(page(node('listitem', blank)), items)).length, 0, JSON.stringify(blank));
    }
    // A driver in plain JavaScript may leave something that is not a text
    // where the type promises one: it shows nothing, and counts for nothing.
    for (const value of [null, 42, {}, []]) {
      const untyped = page(node('listitem', '', [], { value: value as unknown as string }));
      assert.equal(counted(matchNodes(untyped, items)).length, 0, JSON.stringify(value));
    }
    // A control is counted for what it is, whatever its name.
    assert.equal(counted([node('button', '\u200b')]).length, 1);
  });

  it('leaves out a group that holds nothing, named or not, and says so', () => {
    // A labelled <svg>, <i> or <div role="img"> is a group on the web tree.
    const stars = node('group', 'page', [node('group', 'Filled star'), node('group', 'Filled star')]);
    const check = { check: 'countAtLeast' as const, target: { name: { contains: 'Filled star' } }, value: 2 };
    const result = evaluateCheck(check, on(stars));
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.reason, /^expected at least 2, observed 0; 2 more match but show nothing \(.*a group counts only by its content\)$/);
    // The same group counts by what it holds.
    const held = node('group', 'page', [node('group', 'Rating', [node('text', '4.5')]), node('group', 'Rating', [node('image', 'Star')])]);
    assert.deepEqual(evaluateCheck({ check: 'countAtLeast', target: { role: 'group', name: 'Rating' }, value: 2 }, on(held)), { ok: true });
  });

  it('reads each node once, however deep the matches nest', () => {
    // No wall-clock bound: every read of `children` is counted. Without the
    // memo a chain of nested empty matches is walked once per match.
    let reads = 0;
    const tracked = (role: UINode['role'], children: UINode[]): UINode => {
      const plain = node(role, '', []);
      return Object.defineProperty(plain, 'children', {
        enumerable: true,
        get: () => {
          reads += 1;
          return children;
        },
      });
    };
    const DEPTH = 60;
    let chain: UINode[] = [];
    for (let depth = 0; depth < DEPTH; depth += 1) chain = [tracked('listitem', chain)];
    const matches: UINode[] = [];
    for (let at: UINode | undefined = chain[0]; at !== undefined; at = at.children[0]) matches.push(at);
    assert.equal(matches.length, DEPTH);

    reads = 0;
    assert.deepEqual(counted(matches), []);
    assert.equal(reads, DEPTH);
  });

  it('judges nested matches once each, and leaves the matches themselves untouched', () => {
    const inner = node('listitem', '', [node('text', 'Leaf')]);
    const outer = node('listitem', '', [node('list', '', [inner, node('listitem', '')])]);
    const root = page(outer);
    const before = structuredClone(root);
    assert.deepEqual(counted(matchNodes(root, { role: 'listitem' })), [outer, inner]);
    assert.deepEqual(root, before);
  });
});
