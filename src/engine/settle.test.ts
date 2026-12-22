import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { ResolvedTarget } from '../driver/types.ts';
import { serveTiming, type TimingServer } from '../driver/web/timing-pages.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import type { Resolution } from '../resolution/types.ts';
import type { Scenario } from '../scenario/types.ts';
import type { HealRequest, HealResult, Healer, ScenarioReport } from './run.ts';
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
    options: { healer?: Healer } = {},
  ): Promise<ScenarioReport> {
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
      return await runScenario({ scenario: s, resolution: r, driver, ...options });
    } finally {
      await driver.dispose();
    }
  }

  for (const delay of [40, 300]) {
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

  it('acts on an element mounted 300 ms after the previous gesture, without a heal', async () => {
    const healer = new SpyHealer();
    const report = await replay(
      'late?mount=300',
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

  it('still fails a target that never appears, without polling an ambiguous one', async () => {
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
    // Two settles at most (the step's, then the stability one), each bounded.
    assert.ok(Date.now() - started < 30_000);
  });

  it('does not slow a step without negative checks beyond the quiet window', async () => {
    const report = await replay(
      'busy',
      scenario([{ id: 's1', do: 'go', expect: 'it is done' }]),
      resolution({
        s1: {
          actions: [{ kind: 'click', target: button('Go') }],
          assertions: { 'it is done': { check: 'textEquals', target: { role: 'text', name: 'Done' }, value: 'Done' } },
        },
      }),
    );

    assert.equal(report.status, 'passed');
    // Quiet window plus two frames, resolve and observe: far under the second
    // the stability interval would add. Loose on purpose.
    assert.ok((step(report, 's1')?.durationMs ?? Infinity) < 1500, `step took ${step(report, 's1')?.durationMs} ms`);
  });
});
