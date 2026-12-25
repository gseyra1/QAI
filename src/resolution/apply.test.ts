import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppliedHeal, ScenarioReport } from '../engine/run.ts';
import type { SuiteEntry, SuiteItem } from '../engine/suite.ts';
import { repairsToWrite } from './apply.ts';
import type { Resolution } from './types.ts';

const AT = '2026-07-29T10:00:00Z';
const ENGINE = 5;

function resolution(staleName: string, observation?: number): Resolution {
  return {
    version: 2,
    ...(observation !== undefined ? { observation } : {}),
    scenario: 'x',
    platform: 'web',
    recordedAt: '2026-01-01T00:00:00Z',
    steps: {
      act: {
        actions: [
          { kind: 'navigate', to: '/' },
          { kind: 'click', target: { primary: { role: 'button', name: staleName } } },
        ],
        healedAt: null,
      },
    },
  };
}

function item(path: string, staleName: string, observation?: number, id = 'x'): SuiteItem {
  return {
    scenario: { id, title: 'Journey', steps: [{ id: 'act', do: 'press the button' }] },
    resolution: resolution(staleName, observation),
    resolutionPath: path,
  };
}

function heal(name: string): AppliedHeal {
  return {
    stepId: 'act',
    actionIndex: 1,
    target: { primary: { role: 'button', name } },
    note: `renamed to ${name}`,
    degraded: false,
  };
}

function entry(path: string, heals: AppliedHeal[], status: ScenarioReport['status'] = 'healed', id = 'x'): SuiteEntry {
  return {
    scenarioId: id,
    resolutionPath: path,
    report: {
      scenarioId: id,
      title: 'Journey',
      platform: 'web',
      status,
      steps: [],
      captures: {},
      heals,
      healCount: heals.length,
      startedAt: AT,
      durationMs: 1,
    },
  };
}

function clickedName(written: Resolution): unknown {
  const action = written.steps['act']?.actions[1];
  return action?.kind === 'click' ? action.target.primary.name : undefined;
}

describe('repairsToWrite', () => {
  it('writes each repaired journey from its own resolution, even when two journeys share an id', () => {
    const items = [item('a/x.web.json', 'Old save'), item('b/x.web.json', 'Old send')];
    const entries = [entry('a/x.web.json', [heal('Save draft')]), entry('b/x.web.json', [heal('Send message')])];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(skipped, []);
    assert.deepEqual(writes.map((write) => write.path), ['a/x.web.json', 'b/x.web.json']);
    assert.deepEqual(writes.map((write) => clickedName(write.resolution)), ['Save draft', 'Send message']);
    assert.deepEqual(writes.map((write) => write.resolution.steps['act']?.healNote), [
      'renamed to Save draft',
      'renamed to Send message',
    ]);
    assert.deepEqual(writes.map((write) => write.resolution.steps['act']?.healedAt), [AT, AT]);
    // The input stays what was loaded: a write is a new resolution.
    assert.equal(clickedName(items[1]!.resolution), 'Old send');
  });

  it('writes from the second journey only, when the first one needed no repair', () => {
    const items = [item('a/x.web.json', 'Save draft'), item('b/x.web.json', 'Old send')];
    const entries = [entry('a/x.web.json', [], 'passed'), entry('b/x.web.json', [heal('Send message')])];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(skipped, []);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.path, 'b/x.web.json');
    assert.equal(clickedName(writes[0]!.resolution), 'Send message');
  });

  it('writes nothing when an entry does not line up with its item', () => {
    const items = [item('a/x.web.json', 'Old save'), item('b/x.web.json', 'Old send')];

    // Out of order: each entry faces the other journey's item.
    const swapped = [entry('b/x.web.json', [heal('Send message')]), entry('a/x.web.json', [heal('Save draft')])];
    assert.deepEqual(repairsToWrite(items, swapped, ENGINE, AT), {
      writes: [],
      skipped: ['b/x.web.json', 'a/x.web.json'],
    });

    // More entries than items: the last one has no journey to be written from.
    const extra = [
      entry('a/x.web.json', [heal('Save draft')]),
      entry('b/x.web.json', [heal('Send message')]),
      entry('c/x.web.json', [heal('Send message')]),
    ];
    const beyond = repairsToWrite(items, extra, ENGINE, AT);
    assert.deepEqual(beyond.skipped, ['c/x.web.json']);
    assert.deepEqual(beyond.writes.map((write) => write.path), ['a/x.web.json', 'b/x.web.json']);

    // Same file, another scenario id: not the journey that was run.
    const renamed = [entry('a/x.web.json', [heal('Save draft')], 'healed', 'y')];
    assert.deepEqual(repairsToWrite(items, renamed, ENGINE, AT), { writes: [], skipped: ['a/x.web.json'] });
  });

  it('does not skip an entry that has nothing to write', () => {
    const items = [item('a/x.web.json', 'Save draft')];
    const entries: SuiteEntry[] = [
      entry('elsewhere/x.web.json', [], 'passed'),
      { scenarioId: 'x', resolutionPath: 'b/x.web.json', report: null, error: 'the browser did not start' },
    ];

    assert.deepEqual(repairsToWrite(items, entries, ENGINE, AT), { writes: [], skipped: [] });
  });

  it("writes this engine's observation only when the journey ends healed", () => {
    const items = [
      item('a/x.web.json', 'Old save', 2),
      item('b/x.web.json', 'Old send', 2),
      item('c/x.web.json', 'Old send'),
    ];
    const entries = [
      entry('a/x.web.json', [heal('Save draft')], 'healed'),
      // A step stayed red after the repair: the file keeps its own observation, or none.
      entry('b/x.web.json', [heal('Send message')], 'failed'),
      entry('c/x.web.json', [heal('Send message')], 'failed'),
    ];

    const { writes } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(writes.map((write) => write.observation), [ENGINE, 2, null]);
  });
});
