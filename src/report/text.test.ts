import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppliedHeal, ScenarioReport, StepReport } from '../engine/run.ts';
import type { SuiteReport } from '../engine/suite.ts';
import { formatReport, formatSuite } from './text.ts';

function step(partial: Partial<StepReport> & Pick<StepReport, 'stepId'>): StepReport {
  return {
    intent: 'open the cart',
    status: 'passed',
    failures: [],
    durationMs: 12,
    ...partial,
  };
}

function scenario(partial: Partial<ScenarioReport>): ScenarioReport {
  return {
    scenarioId: 'checkout',
    title: 'A journey',
    platform: 'web',
    status: 'passed',
    steps: [],
    captures: {},
    heals: [],
    healCount: 0,
    startedAt: '2026-08-01T10:00:00Z',
    durationMs: 1200,
    ...partial,
  };
}

function suite(report: ScenarioReport, status: SuiteReport['status'] = 'passed'): SuiteReport {
  return {
    status,
    entries: [{ scenarioId: report.scenarioId, resolutionPath: 'r.json', report }],
    durationMs: 2000,
  };
}

function repair(stepId: string): AppliedHeal {
  return {
    stepId,
    actionIndex: 0,
    target: { primary: { role: 'button', name: 'Pay now' } },
    note: 'label changed',
    degraded: false,
  };
}

/** A journey whose two repairs let it end green. */
const HEALED = scenario({
  scenarioId: 'sign-in',
  status: 'healed',
  heals: [repair('s1'), repair('s2')],
  healCount: 2,
  steps: [
    step({ stepId: 's1', status: 'healed', healNotes: ['label changed'] }),
    step({ stepId: 's2', status: 'healed', healNotes: ['label changed'] }),
  ],
});

/**
 * A journey that failed after two repairs, as the engine reports it: one in a
 * step that passed with it, one in the next step, which then gave up on a
 * later gesture. Such a step is reported with its error alone, and its repair
 * is held only in `healCount`.
 */
const FAILED_AFTER_REPAIRS = scenario({
  status: 'failed',
  heals: [repair('s1')],
  healCount: 2,
  steps: [
    step({ stepId: 's1', status: 'healed', healNotes: ['label changed'] }),
    step({ stepId: 's2', status: 'failed', error: 'target not found — heal budget exhausted (1)' }),
  ],
});

/** A journey whose only repair is in the step that then failed its own check. */
const FAILED_ON_REPAIRED_STEP = scenario({
  scenarioId: 'payment',
  status: 'failed',
  heals: [repair('s1')],
  healCount: 1,
  steps: [
    step({
      stepId: 's1',
      status: 'failed',
      healNotes: ['label changed'],
      failures: [{ assertion: 'the order is confirmed', reason: 'no element matches the target' }],
    }),
  ],
});

describe('formatSuite', () => {
  it('does not say a repair was written when its journey failed', () => {
    const alone = formatSuite(suite(FAILED_AFTER_REPAIRS, 'failed'));

    // Nothing was written: there is no diff to review.
    assert.doesNotMatch(alone, /review the resolution diff/);
    assert.match(alone, /^2 repair\(s\) tried in a journey that failed: not written\.$/m);
    // The repair itself stays in the report.
    assert.match(alone, /healed: label changed/);

    // The same when the repaired step is the one that failed, on its own check.
    const contradicted = formatSuite(suite(FAILED_ON_REPAIRED_STEP, 'failed'));
    assert.doesNotMatch(contradicted, /review the resolution diff/);
    assert.match(contradicted, /^1 repair\(s\) tried in a journey that failed: not written\.$/m);
    assert.match(contradicted, /healed: label changed/);

    // Next to a journey that ended healed: two counts, two lines.
    const both = formatSuite({
      status: 'failed',
      durationMs: 2000,
      entries: [
        { scenarioId: 'sign-in', resolutionPath: 'a.json', report: HEALED },
        { scenarioId: 'checkout', resolutionPath: 'b.json', report: FAILED_AFTER_REPAIRS },
        { scenarioId: 'payment', resolutionPath: 'd.json', report: FAILED_ON_REPAIRED_STEP },
        { scenarioId: 'search', resolutionPath: 'c.json', report: null, error: 'the browser did not start' },
      ],
    });
    assert.match(both, /^2 repair\(s\): review the resolution diffs before merging\.$/m);
    assert.match(both, /^3 repair\(s\) tried in a journey that failed: not written\.$/m);

    // A suite that ended healed says nothing of repairs that were not written.
    const healed = formatSuite(suite(HEALED, 'healed'));
    assert.match(healed, /^2 repair\(s\): review the resolution diffs before merging\.$/m);
    assert.doesNotMatch(healed, /not written/);
    assert.doesNotMatch(healed, /All green\./);
  });

  /**
   * The engine gives a healed journey as many `heals` as its `healCount`. A
   * report built by hand may state the count alone: it keeps its review line
   * and is not announced as all green under a HEALED headline.
   */
  it('does not call a healed suite all green, whatever its repair list holds', () => {
    const counted = formatSuite(suite(scenario({ status: 'healed', heals: [], healCount: 1 }), 'healed'));
    assert.match(counted, /^1 repair\(s\): review the resolution diffs before merging\.$/m);
    assert.doesNotMatch(counted, /All green\./);

    const uncounted = formatSuite(suite(scenario({ status: 'healed', heals: [], healCount: 0 }), 'healed'));
    assert.doesNotMatch(uncounted, /All green\./);

    assert.match(formatSuite(suite(scenario({}))), /^All green\.$/m);
  });

  /**
   * Le rapport n'a jamais déroulé les étapes vertes, et c'est délibéré : cent
   * lignes de succès ne se lisent pas. Mais un avertissement de sentinelle ne
   * change pas le statut — c'est ce qui sépare `warn` de `fail` — donc il
   * n'existait que sur des étapes vertes, c'est-à-dire nulle part.
   */
  it('affiche un avertissement porté par une étape verte', () => {
    const output = formatSuite(
      suite(
        scenario({
          steps: [
            step({
              stepId: 's4',
              warnings: ['2 failed request(s), including GET /api/reco → 500'],
            }),
          ],
        }),
      ),
    );

    assert.match(output, /⚠ 2 failed request\(s\), including GET \/api\/reco → 500/);
    assert.match(output, /1 warning\(s\)/);
  });

  /**
   * Sur iOS, les garde-fous sont refusés avant de lancer : un avertissement y
   * vient d'ailleurs (repli technique, secret trop court). L'attribuer à un
   * garde-fou « warn » enverrait chercher un réglage qui n'existe pas.
   */
  it('n\'attribue pas les avertissements à un garde-fou hors du web', () => {
    const warned = [step({ stepId: 's3', warnings: ['"Track parcel" was only reached through its technical fallback'] })];
    const ios = formatSuite(suite(scenario({ platform: 'ios', steps: warned })));
    assert.match(ios, /1 warning\(s\): reported without failing the run\./);
    assert.doesNotMatch(ios, /watchdog/);

    const web = formatSuite(suite(scenario({ steps: warned })));
    assert.match(web, /1 warning\(s\): a watchdog set to "warn" reports without failing\./);
  });

  it('explains warnings from absent checks over unobserved zones apart, never as watchdog warnings', () => {
    const zone = 'assertion "no error is shown": cannot prove absence: 1 unobserved zone(s): open shadow root of x-notice';
    const output = formatSuite(suite(scenario({ steps: [step({ stepId: 's2', warnings: [zone, '1 console error(s), including "boom"'] })] })));
    assert.match(output, /1 warning\(s\) from absent checks that could not see everything: scope them with within, or replay with --strict to fail them\./);
    assert.match(output, /1 warning\(s\): a watchdog set to "warn" reports without failing\./);

    const only = formatSuite(suite(scenario({ steps: [step({ stepId: 's2', warnings: [zone] })] })));
    assert.doesNotMatch(only, /watchdog/);
  });

  it('cesse d\'annoncer « All green » quand l\'exécution porte un avertissement', () => {
    // Le palier `warn` sert à jauger avant de passer à `fail`. Un verdict qui
    // proclame le vert complet au-dessus d'avertissements rend cette mesure
    // impossible : personne ne va lire plus loin qu'une ligne qui dit que tout
    // va bien.
    const output = formatSuite(
      suite(scenario({ steps: [step({ stepId: 's4', warnings: ['1 console error(s)'] })] })),
    );

    assert.doesNotMatch(output, /All green\./);
  });

  it('reste muet et compact sur une suite réellement verte', () => {
    // La contrepartie : sans avertissement, rien ne change. Le rapport ne doit
    // pas se mettre à dérouler les étapes vertes sous prétexte du correctif.
    const output = formatSuite(suite(scenario({ steps: [step({ stepId: 's1' })] })));

    assert.match(output, /All green\./);
    assert.doesNotMatch(output, /open the cart/, 'une étape verte silencieuse n\'a rien à montrer');
    assert.doesNotMatch(output, /warning\(s\)/);
  });

  // Une étape qui ne fait que vérifier n'a pas d'intention : une ligne vide
  // après son identifiant laisserait croire à un scénario tronqué.
  it('nomme une étape qui ne fait que vérifier', () => {
    const output = formatSuite(
      suite(
        scenario({
          status: 'failed',
          steps: [
            step({
              stepId: 's2',
              intent: '',
              status: 'failed',
              failures: [{ assertion: 'the order is listed', reason: 'no element matches the target' }],
            }),
          ],
        }),
        'failed',
      ),
    );

    assert.match(output, /✖ s2 {3}\(verification only\)/);
    assert.match(output, /the order is listed → no element matches the target/);
  });

  it('ne nomme pas « vérification » une étape sautée sans intention', () => {
    // Le rapport d'un scénario montre aussi les étapes sautées.
    const output = formatReport(
      scenario({
        status: 'failed',
        steps: [
          step({ stepId: 's1', status: 'failed', error: 'boom' }),
          step({ stepId: 's2', intent: '', status: 'skipped' }),
        ],
      }),
    );

    assert.match(output, /⊘ s2/);
    assert.doesNotMatch(output, /verification only/);
  });
});

describe('formatReport', () => {
  it('does not say a repair was written when its journey failed', () => {
    const failed = formatReport(FAILED_AFTER_REPAIRS);

    assert.doesNotMatch(failed, /review the resolution diff/);
    assert.match(failed, /^2 repair\(s\) tried in a journey that failed: not written\.$/m);
    assert.match(failed, /healed: label changed/);

    const contradicted = formatReport(FAILED_ON_REPAIRED_STEP);
    assert.doesNotMatch(contradicted, /review the resolution diff/);
    assert.match(contradicted, /^1 repair\(s\) tried in a journey that failed: not written\.$/m);
    assert.match(contradicted, /healed: label changed/);

    const healed = formatReport(HEALED);
    assert.match(healed, /^2 repair\(s\): review the resolution diff before merging\.$/m);
    assert.doesNotMatch(healed, /not written/);

    assert.doesNotMatch(formatReport(scenario({ steps: [step({ stepId: 's1' })] })), /repair\(s\)/);
  });
});
