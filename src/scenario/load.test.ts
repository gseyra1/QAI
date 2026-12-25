import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { parseScenario, ScenarioError } from './load.ts';

/**
 * Une clé inconnue ignorée faisait d'une faute de frappe une perte silencieuse :
 * `Do:` à côté d'un `expect` donnait une étape qui ne fait que vérifier, sans
 * son geste. Le chargeur la refuse, comme le schéma.
 */
describe('chargeur de scénario : clés inconnues', () => {
  const cases: [string, string, RegExp][] = [
    [
      'une étape « Do: » avec expect',
      `
id: t
title: t
steps:
  - id: s1
    Do: ajouter au panier
    expect: le panier contient un article
`,
      /step "s1": unknown key "Do" — did you mean "do"\? \(allowed: id, do, per_platform, only, expect, capture\)/,
    ],
    [
      'une étape « does: » avec expect',
      `
id: t
title: t
steps:
  - id: s1
    does: ajouter au panier
    expect: le panier contient un article
`,
      /step "s1": unknown key "does" — did you mean "do"\?/,
    ],
    [
      'un « Id: » d\'étape',
      `
id: t
title: t
steps:
  - Id: s1
    do: agir
`,
      /step 0: unknown key "Id" — did you mean "id"\?/,
    ],
    [
      'une clé de premier niveau',
      `
id: t
title: t
platform: [web]
steps:
  - id: s1
    do: agir
`,
      /scenario: unknown key "platform" — did you mean "platforms"\? \(allowed: id, title, tags, platforms, given, steps\)/,
    ],
    [
      'une clé de given',
      `
id: t
title: t
given:
  fixture: [client-fr]
steps:
  - id: s1
    do: agir
`,
      /given: unknown key "fixture" — did you mean "fixtures"\? \(allowed: fixtures, state\)/,
    ],
    [
      'une clé sans parenté',
      `
id: t
title: t
steps:
  - id: s1
    do: agir
    description: rien
`,
      /step "s1": unknown key "description" \(allowed: /,
    ],
  ];

  for (const [label, raw, message] of cases) {
    it(`refuse ${label}`, () => {
      assert.throws(() => parseScenario(raw), (error: unknown) => {
        assert.ok(error instanceof ScenarioError);
        assert.match(error.message, message);
        return true;
      });
    });
  }

  it('dit la même chose que le schéma publié', async () => {
    const schema: unknown = JSON.parse(await readFile('schema/scenario.schema.json', 'utf8'));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema as object);
    for (const [, raw] of cases) {
      assert.equal(validate(parse(raw)), false, raw);
    }
  });

  it('accepte toutes les clés connues', () => {
    const scenario = parseScenario(`
id: t
title: t
tags: [a]
platforms: [web]
given:
  fixtures: [f]
  state: anonyme
steps:
  - id: s1
    do: agir
    per_platform:
      web: cliquer
    only: [web]
    expect: x
    capture:
      prix: le prix
`);
    assert.equal(scenario.steps[0]?.do, 'agir');
  });
});

/**
 * A field of the wrong type used to be left out, and the journey was played
 * without it. Each shape below loaded; the comment says what was then played.
 */
describe('scenario loader: a mistyped field is refused, never dropped', () => {
  const scenario = (top: string, step = ''): string => `
id: t
title: t
${top}
steps:
  - id: s1
    do: add the article to the cart
${step}
`;
  const message = (raw: string): string => {
    try {
      parseScenario(raw, 'cart.qai.yaml');
    } catch (error) {
      assert.ok(error instanceof ScenarioError, String(error));
      return error.message;
    }
    return assert.fail(`loaded:\n${raw}`);
  };

  // `appliesTo` found no platform matching "wbe": the step was skipped on the
  // web as everywhere else, and `qai check` called the journey consistent.
  it('refuses a misspelled platform in only instead of skipping the step everywhere', () => {
    assert.equal(
      message(scenario('', '    only: [wbe]')),
      'cart.qai.yaml: step "s1": "only" must be a non-empty list of web, mobile, ios, android — got "wbe"',
    );
    assert.match(message(scenario('', '    only: [web, Mobile]')), /step "s1": "only" must be .* — got "Mobile"$/);
    assert.match(message(scenario('', '    only: [42]')), /step "s1": "only" must be .* — got 42$/);
  });

  // The restriction was ignored: a hover written for the web alone was played
  // on every platform.
  it('refuses only written as a string', () => {
    assert.equal(
      message(scenario('', '    only: web')),
      'cart.qai.yaml: step "s1": "only" must be a non-empty list of web, mobile, ios, android — got "web", which is not a list',
    );
  });

  // An empty list keeps the step off every platform, and `only:` with nothing
  // after it is YAML's null.
  it('refuses an empty only', () => {
    assert.match(message(scenario('', '    only: []')), /step "s1": "only" must be a non-empty list of .* — got \[\]$/);
    assert.match(message(scenario('', '    only:')), /step "s1": "only" must be a non-empty list of .* — got null$/);
  });

  // The journey started from whatever state the application was in.
  it('refuses a given block that is not an object instead of playing without the state', () => {
    assert.equal(
      message(scenario('given: anonymous-visitor')),
      'cart.qai.yaml: scenario: "given" must be a map of fixtures and state — got "anonymous-visitor"',
    );
    assert.match(message(scenario('given: [anonymous-visitor]')), /scenario: "given" must be a map .* — got \["anonymous-visitor"\]$/);
    assert.match(message(scenario('given:')), /scenario: "given" must be a map .* — got null$/);
  });

  it('refuses a mistyped state or fixtures inside given', () => {
    assert.equal(message(scenario('given:\n  state: 42')), 'cart.qai.yaml: given: "state" must be a string — got 42');
    assert.equal(
      message(scenario('given:\n  state: [premium]')),
      'cart.qai.yaml: given: "state" must be a string — got ["premium"]',
    );
    assert.equal(
      message(scenario('given:\n  fixtures: catalogue')),
      'cart.qai.yaml: given: "fixtures" must be a list of strings — got "catalogue", which is not a list',
    );
    assert.equal(
      message(scenario('given:\n  fixtures: [catalogue, 42]')),
      'cart.qai.yaml: given: "fixtures" must be a list of strings — got 42',
    );
  });

  // The capture was lost: a later `{{price}}` had nothing to read.
  it('refuses a capture that is not a map of names', () => {
    assert.equal(
      message(scenario('', '    capture: [price]')),
      'cart.qai.yaml: step "s1": "capture" must map at least one name to the description of what to read — got ["price"]',
    );
    assert.match(message(scenario('', '    capture: price')), /step "s1": "capture" must map .* — got "price"$/);
    assert.match(message(scenario('', '    capture: {}')), /step "s1": "capture" must map .* — got \{\}$/);
    assert.match(message(scenario('', '    capture:')), /step "s1": "capture" must map .* — got null$/);
  });

  it('refuses a capture name the format does not allow, and a description that is not a string', () => {
    for (const name of ['the-price', '1price', 'prix affiché', '_price', 'price.total']) {
      assert.equal(
        message(scenario('', `    capture:\n      ${name}: the displayed price`)),
        `cart.qai.yaml: step "s1": capture name "${name}" must start with a letter and hold only unaccented letters, digits and underscores`,
      );
    }
    assert.equal(
      message(scenario('', '    capture:\n      price: 42')),
      'cart.qai.yaml: step "s1": capture.price must be a string — got 42',
    );
    assert.equal(
      message(scenario('', '    capture:\n      price:')),
      'cart.qai.yaml: step "s1": capture.price must be a string — got null',
    );
    // A name written with a line break cannot add a line to the message.
    assert.match(message(scenario('', '    capture:\n      "a\\nb": x')), /capture name "a\\nb" must start/);
  });

  // `--tags critical` never selected the journey: a blocking batch ran
  // without it and said nothing.
  it('refuses tags written as a string', () => {
    assert.equal(
      message(scenario('tags: critical')),
      'cart.qai.yaml: scenario: "tags" must be a list of strings — got "critical", which is not a list',
    );
    assert.equal(message(scenario('tags: [critical, 42]')), 'cart.qai.yaml: scenario: "tags" must be a list of strings — got 42');
    assert.match(message(scenario('tags:')), /scenario: "tags" must be a list of strings — got null$/);
  });

  // No platform matched "wbe": the journey was left out of the suite on the
  // web, as "skipped".
  it('refuses a misspelled platform in platforms', () => {
    assert.equal(
      message(scenario('platforms: [wbe]')),
      'cart.qai.yaml: scenario: "platforms" must be a list of web, mobile, ios, android — got "wbe"',
    );
    assert.equal(
      message(scenario('platforms: web')),
      'cart.qai.yaml: scenario: "platforms" must be a list of web, mobile, ios, android — got "web", which is not a list',
    );
  });

  it('refuses an empty title, and says missing only of a title that is not there', () => {
    assert.equal(
      message('id: t\ntitle: ""\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "title" must be a non-empty string — got ""',
    );
    assert.equal(
      message('id: t\ntitle: 42\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "title" must be a non-empty string — got 42',
    );
    assert.equal(message('id: t\nsteps:\n  - id: s1\n    do: x\n'), 'cart.qai.yaml: missing title');
  });

  it('keeps a long value short in the message', () => {
    const long = message(scenario(`given: ${'a'.repeat(300)}`));
    assert.ok(long.length < 200, long);
    assert.match(long, /…$/);
  });

  it('returns every well-typed field as it is written', () => {
    const loaded = parseScenario(`
id: t
title: " "
tags: []
platforms: []
given: {}
steps:
  - id: s1
    do: act
    only: [web, mobile, ios, android]
    capture:
      Price_2: ""
  - id: s2
    expect: [a, b]
`);
    assert.deepEqual(loaded, {
      id: 't',
      title: ' ',
      tags: [],
      platforms: [],
      given: {},
      steps: [
        { id: 's1', do: 'act', only: ['web', 'mobile', 'ios', 'android'], capture: { Price_2: '' } },
        { id: 's2', expect: ['a', 'b'] },
      ],
    });
    assert.deepEqual(
      parseScenario('id: t\ntitle: t\ngiven:\n  state: premium\n  fixtures: [a, b]\nsteps:\n  - id: s1\n    do: x\n').given,
      { state: 'premium', fixtures: ['a', 'b'] },
    );
  });
});
