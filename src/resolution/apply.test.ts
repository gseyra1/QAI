import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppliedHeal, ScenarioReport } from '../engine/run.ts';
import type { SuiteEntry, SuiteItem } from '../engine/suite.ts';
import { repairsToWrite } from './apply.ts';
import type { Resolution } from './types.ts';

const AT = '2026-07-29T10:00:00Z';
const ENGINE = 5;

/**
 * What a journey holds besides its stale button, by the directory it lives in:
 * a record date, a first action and a check that no repair touches. They are
 * what tells whose resolution a write was made from.
 */
const OWN = {
  a: { recordedAt: '2026-01-01T00:00:00Z', page: '/drafts', expectation: 'the draft can be saved', shown: 'Drafts' },
  b: { recordedAt: '2026-02-02T00:00:00Z', page: '/outbox', expectation: 'the message can be sent', shown: 'Outbox' },
  c: { recordedAt: '2026-03-03T00:00:00Z', page: '/archive', expectation: 'the archive is listed', shown: 'Archive' },
} as const;

type Folder = keyof typeof OWN;

/** The resolution of the journey in `folder`, clicking `buttonName`; `healed` adds what a repair leaves. */
function resolution(folder: Folder, buttonName: string, observation?: number, healed?: { note: string }): Resolution {
  const own = OWN[folder];
  return {
    version: 2,
    ...(observation !== undefined ? { observation } : {}),
    scenario: 'x',
    platform: 'web',
    recordedAt: own.recordedAt,
    steps: {
      act: {
        actions: [
          { kind: 'navigate', to: own.page },
          { kind: 'click', target: { primary: { role: 'button', name: buttonName } } },
        ],
        assertions: { [own.expectation]: { check: 'visible', target: { role: 'heading', name: own.shown } } },
        healedAt: healed === undefined ? null : AT,
        ...(healed !== undefined ? { healNote: healed.note } : {}),
      },
    },
  };
}

function item(folder: Folder, staleName: string, observation?: number, id = 'x'): SuiteItem {
  return {
    scenario: { id, title: 'Journey', steps: [{ id: 'act', do: 'press the button', expect: OWN[folder].expectation }] },
    resolution: resolution(folder, staleName, observation),
    resolutionPath: `${folder}/x.web.json`,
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

describe('repairsToWrite', () => {
  it('writes each repaired journey from its own resolution, even when two journeys share an id', () => {
    const items = [item('a', 'Old save'), item('b', 'Old send')];
    const entries = [entry('a/x.web.json', [heal('Save draft')]), entry('b/x.web.json', [heal('Send message')])];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(skipped, []);
    // Each write is the whole resolution of its own journey (its record date,
    // its first action, its check) with only the repaired target changed.
    assert.deepEqual(writes, [
      {
        path: 'a/x.web.json',
        resolution: resolution('a', 'Save draft', undefined, { note: 'renamed to Save draft' }),
        observation: ENGINE,
      },
      {
        path: 'b/x.web.json',
        resolution: resolution('b', 'Send message', undefined, { note: 'renamed to Send message' }),
        observation: ENGINE,
      },
    ]);
    assert.deepEqual(writes[1]?.resolution.steps['act']?.actions[0], { kind: 'navigate', to: '/outbox' });
    assert.deepEqual(Object.keys(writes[1]?.resolution.steps['act']?.assertions ?? {}), ['the message can be sent']);
    // The input stays what was loaded: a write is a new resolution.
    assert.deepEqual(items[1]!.resolution, resolution('b', 'Old send'));
  });

  it('writes from the second journey only, when the first one needed no repair', () => {
    const items = [item('a', 'Save draft'), item('b', 'Old send')];
    const entries = [entry('a/x.web.json', [], 'passed'), entry('b/x.web.json', [heal('Send message')])];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(skipped, []);
    assert.deepEqual(writes, [
      {
        path: 'b/x.web.json',
        resolution: resolution('b', 'Send message', undefined, { note: 'renamed to Send message' }),
        observation: ENGINE,
      },
    ]);
    assert.deepEqual(writes[0]?.resolution.steps['act']?.actions[0], { kind: 'navigate', to: '/outbox' });
  });

  it('writes nothing when an entry does not line up with its item', () => {
    const items = [item('a', 'Old save'), item('b', 'Old send')];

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
    const items = [item('a', 'Save draft')];
    const entries: SuiteEntry[] = [
      entry('elsewhere/x.web.json', [], 'passed'),
      { scenarioId: 'x', resolutionPath: 'b/x.web.json', report: null, error: 'the browser did not start' },
    ];

    assert.deepEqual(repairsToWrite(items, entries, ENGINE, AT), { writes: [], skipped: [] });
  });

  it('writes nothing for a journey that failed, whatever it repaired, and does not skip it', () => {
    const items = [item('a', 'Old save', 2), item('b', 'Old send', 2), item('c', 'Old send')];
    const entries = [
      entry('a/x.web.json', [heal('Save draft')], 'healed'),
      // A step stayed red after the repair, or the repaired step failed its
      // own check: the file is left as it is, with or without an observation.
      entry('b/x.web.json', [heal('Send message')], 'failed'),
      entry('c/x.web.json', [heal('Send message')], 'failed'),
    ];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(writes, [
      {
        path: 'a/x.web.json',
        resolution: resolution('a', 'Save draft', 2, { note: 'renamed to Save draft' }),
        observation: ENGINE,
      },
    ]);
    // Not skipped: `skipped` makes the command report a repair that should
    // have been written and was not. Nothing should have been written here.
    assert.deepEqual(skipped, []);
  });

  it('does not skip a failed journey that does not line up with its item', () => {
    const items = [item('a', 'Old save'), item('b', 'Old send')];
    const swapped = [
      entry('b/x.web.json', [heal('Send message')], 'failed'),
      entry('a/x.web.json', [heal('Save draft')], 'failed'),
      entry('c/x.web.json', [heal('Send message')], 'failed'),
    ];

    assert.deepEqual(repairsToWrite(items, swapped, ENGINE, AT), { writes: [], skipped: [] });
  });

  it('writes nothing for a journey that is not healed, even one that passed', () => {
    // The engine never reports repairs on a journey that passed: a report
    // that would is not a reason to write.
    const items = [item('a', 'Old save')];
    const entries = [entry('a/x.web.json', [heal('Save draft')], 'passed')];

    assert.deepEqual(repairsToWrite(items, entries, ENGINE, AT), { writes: [], skipped: [] });
  });

  it("writes every healed journey under this engine's observation, whatever its file was observed under", () => {
    const items = [item('a', 'Old save', 2), item('b', 'Old send')];
    const entries = [entry('a/x.web.json', [heal('Save draft')]), entry('b/x.web.json', [heal('Send message')])];

    const { writes, skipped } = repairsToWrite(items, entries, ENGINE, AT);

    assert.deepEqual(skipped, []);
    assert.deepEqual(writes.map((write) => [write.path, write.observation]), [
      ['a/x.web.json', ENGINE],
      ['b/x.web.json', ENGINE],
    ]);
    // The observation of the write is not the one of the resolution it carries.
    assert.equal(writes[0]?.resolution.observation, 2);
    assert.equal(writes[1]?.resolution.observation, undefined);
  });
});
