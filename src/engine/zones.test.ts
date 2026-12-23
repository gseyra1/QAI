import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { Locator, ResolvedTarget } from '../driver/types.ts';
import { serveObservation, type ObservationServer } from '../driver/web/observation-pages.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { formatJUnit } from '../report/junit.ts';
import { formatMarkdown } from '../report/markdown.ts';
import { formatSuite } from '../report/text.ts';
import type { Check, Resolution } from '../resolution/types.ts';
import type { Scenario } from '../scenario/types.ts';
import type { ScenarioReport } from './run.ts';
import { runScenario } from './run.ts';
import type { SuiteReport } from './suite.ts';
import { runSuite } from './suite.ts';

/**
 * What the web driver does not observe never yields a silent green: against
 * real Chromium, each blind spot of the walk (an open or closed shadow root,
 * a same- or cross-origin frame, a new tab) holding the alert of a two-step
 * journey makes `absent` red under strict mode and green with a warning
 * without it. Pages that only look like zones stay green with no warning.
 * Timing bounds are loose: other test files may load the machine.
 */

const ALERT: Locator = { role: 'alert' };

function journey(target: Locator, action: ResolvedTarget): { scenario: Scenario; resolution: Resolution } {
  return {
    scenario: {
      id: 'zones',
      title: 'Zones',
      steps: [
        { id: 's1', do: 'pay' },
        { id: 's2', expect: 'no error is shown' },
      ],
    },
    resolution: {
      scenario: 'zones',
      platform: 'web',
      recordedAt: '2026-12-22T00:00:00Z',
      steps: {
        s1: { actions: [{ kind: 'click', target: action }] },
        s2: { actions: [], assertions: { 'no error is shown': { check: 'absent', target } } },
      },
    },
  };
}

function oneStep(check: Check, action: ResolvedTarget, expectation = 'it holds'): { scenario: Scenario; resolution: Resolution } {
  return {
    scenario: { id: 'zones', title: 'Zones', steps: [{ id: 's1', do: 'act', expect: expectation }] },
    resolution: {
      scenario: 'zones',
      platform: 'web',
      recordedAt: '2026-12-22T00:00:00Z',
      steps: { s1: { actions: [{ kind: 'click', target: action }], assertions: { [expectation]: check } } },
    },
  };
}

interface StepSpec {
  id: string;
  do?: string;
  expect?: string[];
  actions: Resolution['steps'][string]['actions'];
  assertions?: Record<string, Check>;
}

function journeyOf(steps: StepSpec[]): { scenario: Scenario; resolution: Resolution } {
  return {
    scenario: {
      id: 'zones',
      title: 'Zones',
      steps: steps.map((each) => ({
        id: each.id,
        ...(each.do !== undefined ? { do: each.do } : {}),
        ...(each.expect !== undefined ? { expect: each.expect } : {}),
      })),
    },
    resolution: {
      scenario: 'zones',
      platform: 'web',
      recordedAt: '2026-12-22T00:00:00Z',
      steps: Object.fromEntries(
        steps.map((each) => [each.id, { actions: each.actions, ...(each.assertions !== undefined ? { assertions: each.assertions } : {}) }]),
      ),
    },
  };
}

function click(role: NonNullable<Locator['role']>, name: string): Resolution['steps'][string]['actions'][number] {
  return { kind: 'click', target: { primary: { role, name } } };
}

const PAY_BUTTON: ResolvedTarget = { primary: { role: 'button', name: 'Pay' } };
const PAY_LINK: ResolvedTarget = { primary: { role: 'link', name: 'Pay' } };

function step(report: ScenarioReport, id: string): ScenarioReport['steps'][number] {
  const found = report.steps.find((each) => each.stepId === id);
  assert.ok(found, `no step ${id}`);
  return found;
}

describe('unobserved zones: absent is never a silent green', () => {
  let server: ObservationServer;

  before(async () => {
    server = await serveObservation();
  });

  after(async () => {
    await server.close();
  });

  async function replay(
    page: string,
    journeyOf: { scenario: Scenario; resolution: Resolution },
    strict: boolean,
  ): Promise<ScenarioReport> {
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
      return await runScenario({ ...journeyOf, driver, baseUrl: `${server.origin}/`, assertTimeoutMs: 1000, strict });
    } finally {
      await driver.dispose();
    }
  }

  const REPROS: { name: string; page: () => string; action: ResolvedTarget; zone: RegExp }[] = [
    { name: 'an open shadow root', page: () => 'shadow-open.html', action: PAY_BUTTON, zone: /open shadow root of x-notice/ },
    { name: 'a closed shadow root', page: () => 'shadow-closed.html', action: PAY_BUTTON, zone: /closed shadow root of x-sealed-notice/ },
    { name: 'a same-origin frame', page: () => 'frame-same.html', action: PAY_BUTTON, zone: /frame content of iframe http:\/\/127\.0\.0\.1:\d+\/frame-alert\.html/ },
    {
      name: 'a cross-origin frame',
      page: () => `frame-cross.html?port=${new URL(server.other).port}`,
      action: PAY_BUTTON,
      zone: /frame content of iframe http:\/\/localhost:\d+\/frame-alert\.html/,
    },
    {
      name: 'a new tab answering after 800 ms',
      page: () => 'popup.html?delay=800',
      action: PAY_LINK,
      zone: /other page open: http:\/\/127\.0\.0\.1:\d+\/slow\/popup-alert\.html$/,
    },
  ];

  for (const repro of REPROS) {
    it(`fails under strict mode when the alert is in ${repro.name}`, async () => {
      const report = await replay(repro.page(), journey(ALERT, repro.action), true);

      assert.equal(step(report, 's1').status, 'passed');
      assert.equal(step(report, 's2').status, 'failed');
      const reason = step(report, 's2').failures[0]?.reason ?? '';
      assert.match(reason, /^cannot prove absence: 1 unobserved zone\(s\): /);
      assert.match(reason, repro.zone);
    });

    it(`passes with a warning, never silently, without strict mode when the alert is in ${repro.name}`, async () => {
      const report = await replay(repro.page(), journey(ALERT, repro.action), false);

      assert.equal(report.status, 'passed');
      const warnings = step(report, 's2').warnings ?? [];
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.match(warnings[0] ?? '', /^assertion "no error is shown": cannot prove absence: 1 unobserved zone\(s\): /);
      assert.match(warnings[0] ?? '', repro.zone);
    });
  }

  /**
   * Another page counts as long as it is open, whichever gesture or step
   * opened or navigated it: a window written by the step's first gesture
   * and still open after its second, a named window a later step navigates
   * again (no new page is opened).
   */
  const OTHER_PAGES: { name: string; page: string; journey: { scenario: Scenario; resolution: Resolution }; zone: RegExp }[] = [
    {
      name: 'a window the step opened before its last gesture',
      page: 'popup-written.html',
      journey: journeyOf([
        {
          id: 's1',
          do: 'pay then continue',
          expect: ['no error is shown'],
          actions: [click('button', 'Pay'), click('button', 'Continue')],
          assertions: { 'no error is shown': { check: 'absent', target: ALERT } },
        },
      ]),
      zone: /other page open: about:blank$/,
    },
    {
      name: 'a named window a later step navigates again',
      page: 'named.html',
      journey: journeyOf([
        { id: 's1', do: 'open the payment', actions: [click('button', 'Open payment')] },
        {
          id: 's2',
          do: 'retry',
          expect: ['no error is shown'],
          actions: [click('button', 'Retry')],
          assertions: { 'no error is shown': { check: 'absent', target: ALERT } },
        },
      ]),
      zone: /other page open: http:\/\/127\.0\.0\.1:\d+\/declined\.html$/,
    },
  ];

  for (const repro of OTHER_PAGES) {
    it(`fails under strict mode, and warns without it, when the alert is in ${repro.name}`, async () => {
      const last = repro.journey.scenario.steps.at(-1)?.id ?? '';
      const strict = await replay(repro.page, repro.journey, true);
      assert.equal(step(strict, last).status, 'failed', JSON.stringify(strict.steps));
      assert.match(step(strict, last).failures[0]?.reason ?? '', /^cannot prove absence: 1 unobserved zone\(s\): /);
      assert.match(step(strict, last).failures[0]?.reason ?? '', repro.zone);

      const lax = await replay(repro.page, repro.journey, false);
      assert.equal(lax.status, 'passed', JSON.stringify(lax.steps));
      const warnings = step(lax, last).warnings ?? [];
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.match(warnings[0] ?? '', repro.zone);
    });
  }

  it('counts neither a zone nor a failed request for a new tab whose navigation turned into a download', async () => {
    const report = await replay(
      'download.html',
      journeyOf([
        {
          id: 's1',
          do: 'download the invoice',
          expect: ['no error is shown', 'no request failed'],
          actions: [click('link', 'Download invoice')],
          assertions: { 'no error is shown': { check: 'absent', target: ALERT }, 'no request failed': { check: 'noFailedRequests' } },
        },
      ]),
      true,
    );

    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
    assert.equal(step(report, 's1').warnings, undefined);
  });

  it('counts no failed request for a popup that closes itself with a request in flight', async () => {
    const report = await replay(
      'popup-beacon.html',
      journeyOf([
        {
          id: 's1',
          do: 'sign in',
          expect: ['signed in', 'no request failed'],
          actions: [click('button', 'Sign in')],
          assertions: {
            'signed in': { check: 'visible', target: { role: 'text', name: 'Signed in' } },
            'no request failed': { check: 'noFailedRequests' },
          },
        },
      ]),
      true,
    );

    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
  });

  it('passes strict mode from a suite to each scenario', async () => {
    const run = (strict: boolean) =>
      runSuite({
        items: [{ ...journey(ALERT, PAY_BUTTON), resolutionPath: 'zones.web.json' }],
        baseUrl: `${server.origin}/shadow-open.html`,
        createDriver: () => new PlaywrightWebDriver(() => chromium.launch()),
        assertTimeoutMs: 1000,
        workers: 1,
        ...(strict ? { strict: true } : {}),
      });

    const strict = await run(true);
    assert.equal(strict.status, 'failed');
    assert.match(strict.entries[0]?.report?.steps[1]?.failures[0]?.reason ?? '', /^cannot prove absence: /);

    const lax = await run(false);
    assert.equal(lax.status, 'passed');
    assert.match(lax.entries[0]?.report?.steps[1]?.warnings?.[0] ?? '', /cannot prove absence: /);
  });

  it('carries the warning into the text, markdown and JUnit reports', async () => {
    const report = await replay('shadow-open.html', journey(ALERT, PAY_BUTTON), false);
    const suite: SuiteReport = {
      status: 'passed',
      entries: [{ scenarioId: 'zones', resolutionPath: 'zones.web.json', report }],
      durationMs: report.durationMs,
    };

    for (const rendered of [formatSuite(suite), formatMarkdown(suite), formatJUnit(suite)]) {
      assert.match(rendered, /cannot prove absence: 1 unobserved zone\(s\): open shadow root of x-notice/);
    }
  });

  it('keeps a page with nothing unobserved green under strict mode, with no warning', async () => {
    // Hidden, zero-size, undisplayed, transparent, collapsed and off-page
    // frames; an empty shadow root, one that only slots, undisplayed hosts.
    const report = await replay('controls.html', journey(ALERT, PAY_BUTTON), true);

    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
    assert.deepEqual(
      report.steps.map((each) => each.warnings),
      [undefined, undefined],
    );
  });

  it('does not count a zone outside the container `within` searches', async () => {
    const inCart: Locator = { role: 'alert', within: { role: 'group', name: 'Cart' } };
    const report = await replay('scoped.html', journey(inCart, PAY_BUTTON), true);

    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
    assert.equal(step(report, 's2').warnings, undefined);
  });

  it('counts the whole tree when `within` matches nothing, or is absent', async () => {
    for (const target of [ALERT, { role: 'alert', within: { role: 'group', name: 'Wishlist' } } satisfies Locator]) {
      const report = await replay('scoped.html', journey(target, PAY_BUTTON), true);
      assert.match(step(report, 's2').failures[0]?.reason ?? '', /cannot prove absence: 1 unobserved zone\(s\): open shadow root of x-promo/);
    }
  });

  it('still fails an alert it sees, with or without zones', async () => {
    const report = await replay('scoped.html', journey({ role: 'text', name: '2 items' }, PAY_BUTTON), false);

    assert.equal(step(report, 's2').status, 'failed');
    assert.match(step(report, 's2').failures[0]?.reason ?? '', /1 element\(s\) still present/);
  });

  it("tells a positive check's failure that its target may be in a zone", async () => {
    const report = await replay(
      'shadow-open.html',
      {
        scenario: {
          id: 'zones',
          title: 'Zones',
          steps: [{ id: 's1', do: 'pay', expect: ['the payment is declined', 'no success is shown'] }],
        },
        resolution: {
          scenario: 'zones',
          platform: 'web',
          recordedAt: '2026-12-22T00:00:00Z',
          steps: {
            s1: {
              actions: [{ kind: 'click', target: PAY_BUTTON }],
              assertions: {
                'the payment is declined': { check: 'visible', target: { role: 'alert', name: 'Payment declined' } },
                'no success is shown': { check: 'absent', target: { role: 'heading', name: 'Thank you' } },
              },
            },
          },
        },
      },
      false,
    );

    const failure = step(report, 's1').failures.find((each) => each.assertion === 'the payment is declined');
    assert.match(failure?.reason ?? '', /no element matches the target; the target may be inside an unobserved zone: open shadow root of x-notice/);
  });

  describe("a new tab's activity counts for the step that opened it", () => {
    it("fails noConsoleErrors with the new tab's console error and uncaught error", async () => {
      const report = await replay('popup.html?delay=800', oneStep({ check: 'noConsoleErrors' }, PAY_LINK), false);

      assert.equal(step(report, 's1').status, 'failed');
      assert.match(step(report, 's1').failures[0]?.reason ?? '', /console error\(s\), including "Payment declined"/);
      assert.ok(step(report, 's1').consoleErrors?.includes('Payment page crashed'), JSON.stringify(step(report, 's1').consoleErrors));
    });

    it("fails noFailedRequests with the new tab's 404", async () => {
      const report = await replay('popup.html?delay=800', oneStep({ check: 'noFailedRequests' }, PAY_LINK), false);

      assert.equal(step(report, 's1').status, 'failed');
      assert.match(step(report, 's1').failures[0]?.reason ?? '', /GET http:\/\/127\.0\.0\.1:\d+\/missing → 404/);
      assert.match(step(report, 's1').network?.[0]?.page ?? '', /\/slow\/popup-alert\.html\?delay=800$/);
    });

    it('counts a window that opened and closed within the step', async () => {
      const signedIn: Check = { check: 'visible', target: { role: 'text', name: 'Signed in' } };
      for (const [check, reason] of [
        [{ check: 'noConsoleErrors' }, /including "Sign-in window failed"/],
        [{ check: 'noFailedRequests' }, /\/missing → 404/],
      ] as const) {
        const report = await replay(
          'popup-close.html',
          journeyOf([
            {
              id: 's1',
              do: 'sign in',
              expect: ['signed in', 'it holds'],
              actions: [click('button', 'Sign in')],
              assertions: { 'signed in': signedIn, 'it holds': check },
            },
          ]),
          false,
        );
        // The window wrote "Signed in" right before it closed: it closed within the step.
        const failures = step(report, 's1').failures;
        assert.equal(failures.length, 1, JSON.stringify(failures));
        assert.equal(failures[0]?.assertion, 'it holds');
        assert.match(failures[0]?.reason ?? '', reason);
      }
    });
  });

  describe('an armed dialog policy', () => {
    /**
     * In a second step: the first step's settle waits the longer window of a
     * freshly loaded document, which a later step does not.
     */
    const deleteAndConfirm = journeyOf([
      { id: 's0', expect: ['the order is shown'], actions: [], assertions: { 'the order is shown': { check: 'visible', target: { role: 'heading', name: 'Order' } } } },
      {
        id: 's1',
        do: 'delete and confirm',
        expect: ['the order is deleted'],
        actions: [{ kind: 'expectDialog', response: 'accept' }, click('button', 'Delete')],
        assertions: { 'the order is deleted': { check: 'visible', target: { role: 'text', name: 'Deleted' } } },
      },
    ]);

    // A popup's confirmation, and one asked once a request the click started has answered.
    for (const page of ['popup-dialog.html', 'dialog-late.html']) {
      it(`answers with the armed policy a confirmation that comes after the click returned (${page})`, async () => {
        const report = await replay(page, deleteAndConfirm, false);

        assert.equal(report.status, 'passed', JSON.stringify(report.steps));
        assert.equal(step(report, 's1').warnings, undefined);
      });
    }

    it('still warns that the confirmation never appeared when only an alert comes after the click returned', async () => {
      const report = await replay('dialog-alert-only.html', deleteAndConfirm, false);

      assert.equal(report.status, 'passed', JSON.stringify(report.steps));
      assert.deepEqual(step(report, 's1').warnings, [
        '1 expected dialog(s) never appeared: the native confirmation may have disappeared from the application',
      ]);
    });
  });
});
