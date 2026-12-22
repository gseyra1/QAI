import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { ResolvedTarget } from '../driver/types.ts';
import { serveTiming, type TimingServer } from '../driver/web/timing-pages.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import type { Resolution } from '../resolution/types.ts';
import type { Scenario } from '../scenario/types.ts';
import type { HealRequest, HealResult, Healer, RunInput, ScenarioReport } from './run.ts';
import { runScenario } from './run.ts';

/**
 * Replay against real Chromium, on pages whose reaction to a gesture arrives
 * late. Timing assertions stay loose: other test files may load the machine.
 */

class SpyHealer implements Healer {
  readonly calls: HealRequest[] = [];

  async heal(request: HealRequest): Promise<HealResult> {
    this.calls.push(request);
    return { healed: false, reason: 'no healer in this test' };
  }
}

const button = (name: string): ResolvedTarget => ({ primary: { role: 'button', name } });

/** Records the bound of each settle. */
class CountingDriver extends PlaywrightWebDriver {
  readonly settles: (number | undefined)[] = [];

  override async settle(timeoutMs?: number): Promise<void> {
    this.settles.push(timeoutMs);
    await super.settle(timeoutMs);
  }
}

/**
 * A driver written against 0.6.0's contract, wrapping the web driver: its
 * `settle` takes the bound only and forwards nothing else.
 */
class LegacyWrapper extends PlaywrightWebDriver {
  override async settle(timeoutMs?: number): Promise<void> {
    await super.settle(timeoutMs);
  }
}

/**
 * Every journey starts with a verification-only step: the page has then been
 * quiet for a while before the gesture under test, as before any step but the
 * first. Without it, the first settle after loading the page waits anyway.
 */
function scenario(steps: Scenario['steps']): Scenario {
  return { id: 'timing', title: 'Timing', steps: [{ id: 's0', expect: 'the page is shown' }, ...steps] };
}

function resolution(steps: Resolution['steps']): Resolution {
  return {
    scenario: 'timing',
    platform: 'web',
    recordedAt: '2026-12-22T00:00:00Z',
    steps: {
      s0: { actions: [], assertions: { 'the page is shown': { check: 'visible', target: { role: 'button' } } } },
      ...steps,
    },
  };
}

/** The report of a step, by id. */
function step(report: ScenarioReport, id: string): ScenarioReport['steps'][number] | undefined {
  return report.steps.find((each) => each.stepId === id);
}

describe('replay waits for what the gesture started', () => {
  let server: TimingServer;

  before(async () => {
    server = await serveTiming();
  });

  after(async () => {
    await server.close();
  });

  async function replay(
    page: string,
    s: Scenario,
    r: Resolution,
    options: Partial<Pick<RunInput, 'healer' | 'resolveTimeoutMs' | 'watchdogs'>> = {},
    driver: PlaywrightWebDriver = new PlaywrightWebDriver(() => chromium.launch()),
  ): Promise<ScenarioReport> {
    try {
      await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
      return await runScenario({ scenario: s, resolution: r, driver, ...options });
    } finally {
      await driver.dispose();
    }
  }

  // 300 ms: 0.6.0 passed this step (its settle returned at once on a page
  // already idle). 100 ms: just past where 0.6.0's two frames stopped
  // covering the answer. 40 ms: 0.6.0 already caught it, kept as a floor.
  for (const delay of [40, 100, 300]) {
    it(`fails "absent" when the gesture's fetch answers after ${delay} ms and renders an alert`, async () => {
      const report = await replay(
        `pay?delay=${delay}`,
        scenario([{ id: 's1', do: 'pay', expect: 'no error is shown' }]),
        resolution({
          s1: {
            actions: [{ kind: 'click', target: button('Pay') }],
            assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } },
          },
        }),
      );

      assert.equal(report.status, 'failed');
      assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /still present/);
    });
  }

  it('fails "noFailedRequests" in the gesture\'s own step when the request fails after 300 ms', async () => {
    const report = await replay(
      'send?delay=300',
      scenario([
        { id: 's1', do: 'send', expect: 'no request failed' },
        { id: 's2', expect: 'the page is ready' },
      ]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Send') }],
          assertions: { 'no request failed': { check: 'noFailedRequests' } },
        },
        s2: {
          actions: [],
          assertions: { 'the page is ready': { check: 'visible', target: { role: 'text', name: 'Ready' } } },
        },
      }),
    );

    assert.equal(step(report, 's1')?.status, 'failed');
    assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /api\/slow.*500/);
  });

  it('fails "noFailedRequests" when the connection drops after 300 ms', async () => {
    const report = await replay(
      'send?delay=300&abort=1',
      scenario([{ id: 's1', do: 'send', expect: 'no request failed' }]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Send') }],
          assertions: { 'no request failed': { check: 'noFailedRequests' } },
        },
      }),
    );

    assert.equal(step(report, 's1')?.status, 'failed');
    assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /network failure/);
  });

  it('lets a verification-only step see the requests of the gesture before it', async () => {
    const report = await replay(
      'send?delay=40',
      scenario([
        { id: 's1', do: 'send' },
        { id: 's2', expect: 'no request failed' },
      ]),
      resolution({
        s1: { actions: [{ kind: 'click', target: button('Send') }] },
        s2: { actions: [], assertions: { 'no request failed': { check: 'noFailedRequests' } } },
      }),
    );

    assert.equal(step(report, 's1')?.status, 'passed');
    assert.equal(step(report, 's2')?.status, 'failed');
    assert.match(step(report, 's2')?.failures[0]?.reason ?? '', /api\/slow.*500/);
  });

  // 300 ms: within the settle that follows the first miss. 1200 ms: beyond
  // it, so only the bounded lookup that follows can find the element.
  for (const mount of [300, 1200]) {
    it(`acts on an element mounted ${mount} ms after the previous gesture, without a heal`, async () => {
      const healer = new SpyHealer();
      const report = await replay(
        `late?mount=${mount}`,
        scenario([
          { id: 's1', do: 'open' },
          { id: 's2', do: 'confirm', expect: 'it is confirmed' },
        ]),
        resolution({
          s1: { actions: [{ kind: 'click', target: button('Open') }] },
          s2: {
            actions: [{ kind: 'click', target: button('Confirm') }],
            assertions: {
              'it is confirmed': { check: 'textEquals', target: { role: 'text', name: 'Confirmed' }, value: 'Confirmed' },
            },
          },
        }),
        { healer },
      );

      assert.deepEqual(
        report.steps.map((step) => [step.stepId, step.status, step.error]),
        [
          ['s0', 'passed', undefined],
          ['s1', 'passed', undefined],
          ['s2', 'passed', undefined],
        ],
      );
      assert.equal(healer.calls.length, 0);
    });
  }

  it('still fails a target that never appears, within a bound', async () => {
    const started = Date.now();
    const report = await replay(
      'late?mount=60000',
      scenario([{ id: 's1', do: 'confirm' }]),
      resolution({ s1: { actions: [{ kind: 'click', target: button('Confirm') }] } }),
    );

    assert.equal(report.status, 'failed');
    assert.match(step(report, 's1')?.error ?? '', /target not found/);
    // Bounded: the settle bound plus the polling bound, with a wide margin.
    assert.ok(Date.now() - started < 20_000);
  });

  it('does not poll an ambiguous target', async () => {
    const report = await replay(
      // Missing at first, so the polling starts; ambiguous once mounted.
      'late?mount=1000&count=2',
      scenario([
        { id: 's1', do: 'open' },
        { id: 's2', do: 'confirm' },
      ]),
      resolution({
        s1: { actions: [{ kind: 'click', target: button('Open') }] },
        s2: { actions: [{ kind: 'click', target: button('Confirm') }] },
      }),
      { resolveTimeoutMs: 20_000 },
    );

    assert.match(step(report, 's2')?.error ?? '', /ambiguous target/);
    // Polling would have lasted 20 s.
    assert.ok((step(report, 's2')?.durationMs ?? Infinity) < 12_000, `took ${step(report, 's2')?.durationMs} ms`);
  });

  it('keeps "absent" green on a page that polls and holds a stream, within a bounded time', async () => {
    const started = Date.now();
    const report = await replay(
      'busy?every=100&sse=1&hang=1',
      scenario([{ id: 's1', do: 'go', expect: 'no error is shown' }]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Go') }],
          assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } },
        },
      }),
    );

    assert.equal(report.status, 'passed');
    // Three settles at most (s0's, s1's, then the confirming one), each bounded.
    assert.ok(Date.now() - started < 40_000);
  });

  // The outcome comes through a channel the click did not open, on a page
  // that never reaches network idle: 0.6.0 looked once, 5 s after the
  // gesture, and saw it. No look may come earlier.
  for (const page of ['channel?mode=longpoll&after=1500', 'channel?mode=poll&every=300&after=1500']) {
    it(`fails "absent" when the rejection arrives late through a channel (${page})`, async () => {
      const report = await replay(
        page,
        scenario([{ id: 's1', do: 'send', expect: 'no error is shown' }]),
        resolution({
          s1: {
            actions: [{ kind: 'click', target: button('Send') }],
            assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } },
          },
        }),
      );

      assert.equal(step(report, 's1')?.status, 'failed');
      assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /still present/);
    });
  }

  // Optimistic UI: "Sent" at once, rolled back 1.5 s later through a channel
  // the click did not open. 0.6.0 looked once, after a settle that waited
  // for network idle, and saw the rollback: the first look must come no
  // earlier, for positives as for negatives.
  for (const page of ['channel?mode=longpoll&after=1500', 'channel?mode=poll&every=300&after=1500']) {
    it(`fails a positive check on an optimistic state rolled back through a channel (${page})`, async () => {
      const report = await replay(
        `${page}&silent=1`,
        scenario([{ id: 's1', do: 'send', expect: 'it is sent' }]),
        resolution({
          s1: {
            actions: [{ kind: 'click', target: button('Send') }],
            assertions: { 'it is sent': { check: 'textEquals', target: { role: 'text', name: 'Sent' }, value: 'Sent' } },
          },
        }),
      );

      assert.equal(step(report, 's1')?.status, 'failed');
      assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /no element matches/);
    });

    it(`fails a positive check held with "absent" on an optimistic state rolled back (${page})`, async () => {
      const report = await replay(
        `${page}&silent=1`,
        scenario([{ id: 's1', do: 'send', expect: ['it is sent', 'no error is shown'] }]),
        resolution({
          s1: {
            actions: [{ kind: 'click', target: button('Send') }],
            assertions: {
              'it is sent': { check: 'textEquals', target: { role: 'text', name: 'Sent' }, value: 'Sent' },
              'no error is shown': { check: 'absent', target: { role: 'alert' } },
            },
          },
        }),
      );

      assert.equal(step(report, 's1')?.status, 'failed');
      assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /no element matches/);
    });
  }

  it('fails "absent" in a later verification-only step no earlier than 0.6.0 looked', async () => {
    // The rejection comes 7 s after the click. 0.6.0 spent its settle bound
    // in each step on this page, so the second step looked about 10 s after
    // the click and saw it.
    const report = await replay(
      'channel?mode=poll&every=300&after=7000',
      scenario([
        { id: 's1', do: 'send' },
        { id: 's2', expect: 'no error is shown' },
      ]),
      resolution({
        s1: { actions: [{ kind: 'click', target: button('Send') }] },
        s2: { actions: [], assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } } },
      }),
    );

    assert.equal(step(report, 's1')?.status, 'passed');
    assert.equal(step(report, 's2')?.status, 'failed');
    assert.match(step(report, 's2')?.failures[0]?.reason ?? '', /still present/);
  });

  it('keeps that verdict for a driver that wraps the web driver with a bound-only settle', async () => {
    const report = await replay(
      'channel?mode=poll&every=300&after=1500',
      scenario([{ id: 's1', do: 'send', expect: 'no error is shown' }]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Send') }],
          assertions: { 'no error is shown': { check: 'absent', target: { role: 'alert' } } },
        },
      }),
      {},
      new LegacyWrapper(() => chromium.launch()),
    );

    assert.equal(step(report, 's1')?.status, 'failed');
    assert.match(step(report, 's1')?.failures[0]?.reason ?? '', /still present/);
  });

  it('passes a short-lived confirmation checked with negatives in the same step', async () => {
    const report = await replay(
      'toast?delay=50&show=looked',
      scenario([
        {
          id: 's1',
          do: 'save',
          expect: ['it is saved', 'no error is shown', 'no request failed'],
          capture: { notice: 'the confirmation' },
        },
      ]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Save') }],
          captures: { notice: { from: { role: 'text', name: 'Saved' }, extract: 'text' } },
          assertions: {
            'it is saved': { check: 'visible', target: { role: 'text', name: 'Saved' } },
            'no error is shown': { check: 'absent', target: { role: 'alert' } },
            'no request failed': { check: 'noFailedRequests' },
          },
        },
      }),
    );

    assert.deepEqual(
      report.steps.map((each) => [each.stepId, each.status, each.failures, each.error]),
      [
        ['s0', 'passed', [], undefined],
        ['s1', 'passed', [], undefined],
      ],
    );
    assert.equal(report.captures['notice'], 'Saved');
  });

  it('charges a failure a timer fires after the gesture to its own step, under a fail watchdog', async () => {
    const report = await replay(
      'send?wait=300',
      scenario([
        { id: 's1', do: 'send' },
        { id: 's2', expect: 'the page is ready' },
      ]),
      resolution({
        s1: { actions: [{ kind: 'click', target: button('Send') }] },
        s2: {
          actions: [],
          assertions: { 'the page is ready': { check: 'visible', target: { role: 'text', name: 'Ready' } } },
        },
      }),
      { watchdogs: { requestFailures: 'fail' } },
    );

    assert.equal(step(report, 's1')?.status, 'failed');
    assert.match(step(report, 's1')?.error ?? '', /api\/slow.*500/);
  });

  it('does not slow a step without negative checks beyond the quiet window', async () => {
    const driver = new CountingDriver(() => chromium.launch());
    const report = await replay(
      'busy',
      scenario([{ id: 's1', do: 'go', expect: 'it is done' }]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Go') }],
          assertions: { 'it is done': { check: 'textEquals', target: { role: 'text', name: 'Done' }, value: 'Done' } },
        },
      }),
      {},
      driver,
    );

    assert.equal(report.status, 'passed');
    // One settle per step (s0's and s1's), no confirming one.
    assert.equal(driver.settles.length, 2);
    // Quiet window plus two frames, resolve and observe. Loose on purpose.
    assert.ok((step(report, 's1')?.durationMs ?? Infinity) < 1500, `step took ${step(report, 's1')?.durationMs} ms`);
  });
});
