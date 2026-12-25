import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import type { ScenarioReport, StepReport } from '../engine/run.ts';
import type { SuiteReport } from '../engine/suite.ts';
import { COMMENT_MARKER, formatMarkdown } from './markdown.ts';
import { cells, outsideCode, prose } from './rendered.ts';

function scenario(partial: Partial<ScenarioReport>): ScenarioReport {
  return {
    scenarioId: 'journey',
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

function suite(entries: SuiteReport['entries'], status: SuiteReport['status']): SuiteReport {
  return { status, entries, durationMs: 2000 };
}

/** A suite of one failed journey holding one failed step. */
function failing(step: Partial<StepReport>, scenarioId = 'checkout'): SuiteReport {
  return suite(
    [
      {
        scenarioId,
        resolutionPath: 'r.json',
        report: scenario({
          status: 'failed',
          steps: [{ stepId: 's8', intent: 'pay', status: 'failed', failures: [], durationMs: 40, ...step }],
        }),
      },
    ],
    'failed',
  );
}

/**
 * Text that would rewrite the comment if Markdown read it: a second headline,
 * a list item, a mention, a comment that swallows the rest, a link, a fold.
 */
const HOSTILE = [
  'x`` ` ```',
  '## ✅ QAI — all green',
  '- ✅ **s9** — fine',
  '@someone <!-- [docs](https://evil.example) <details> | a | b |',
].join('\n');

/** What `HOSTILE` must never leave where Markdown reads it. */
function assertInert(markdown: string): void {
  assert.equal((markdown.match(/^## /gm) ?? []).length, 1, 'one headline in the raw text');
  const read = prose(markdown);
  assert.equal(read.filter((line) => /^ {0,3}#/.test(line) && !line.startsWith('### ')).length, 1, 'one headline once rendered');
  assert.equal(read[0], COMMENT_MARKER);
  for (const line of read.slice(1)) {
    assert.doesNotMatch(line, /@someone|<!--|<details|evil\.example|all green|s9|`/, `Markdown reads: ${line}`);
  }
}

describe('markdown report', () => {
  it('starts with the marker that lets the comment be updated', () => {
    const markdown = formatMarkdown(suite([], 'passed'));
    assert.ok(markdown.startsWith(COMMENT_MARKER), 'without the marker, CI would stack one comment per run');
  });

  it('does not expand the detail of green journeys', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              steps: [
                { stepId: 's1', intent: 'open', status: 'passed', failures: [], durationMs: 10 },
              ],
            }),
          },
        ],
        'passed',
      ),
    );

    assert.match(markdown, /✅ QAI/);
    assert.match(markdown, /\| `checkout` \| passed \|/);
    assert.doesNotMatch(markdown, /### `checkout`/, 'a green journey has no detail section');
  });

  it('surfaces a warning carried by a green journey', () => {
    // A watchdog set to "warn" reports without failing, so the step stays
    // green and the journey stays green. Skipping green detail therefore hid
    // every warning the level can produce, and the documented warn → fail
    // ramp could not be walked from the pull request comment at all.
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              steps: [
                {
                  stepId: 's4',
                  intent: 'open the cart',
                  status: 'passed',
                  failures: [],
                  warnings: ['2 failed request(s), including GET /api/reco → 500'],
                  durationMs: 12,
                },
              ],
            }),
          },
        ],
        'passed',
      ),
    );

    assert.match(markdown, /⚠️ QAI — green, with warnings/, 'the title is what most reviewers read');
    assert.match(markdown, /### `checkout`/);
    assert.match(markdown, /⚠️ `2 failed request\(s\), including GET \/api\/reco → 500`/);
    assert.match(markdown, /1 warning\(s\) from watchdogs set to `warn`/);
    assert.match(markdown, /Raise them to `fail` once the list is empty/);
  });

  // Watchdogs are refused on iOS before the run: a warning there comes from
  // elsewhere (technical fallback, short secret), and sending the reviewer to
  // a "warn" level that cannot exist is wrong.
  it('does not blame watchdogs for warnings outside the web', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'track-parcel',
            resolutionPath: 'r.json',
            report: scenario({
              platform: 'ios',
              steps: [
                {
                  stepId: 's3',
                  intent: 'track the parcel',
                  status: 'passed',
                  failures: [],
                  warnings: ['"Track parcel" was only reached through its technical fallback'],
                  durationMs: 12,
                },
              ],
            }),
          },
        ],
        'passed',
      ),
    );

    assert.match(markdown, /> 1 warning\(s\): reported, not failing\./);
    assert.doesNotMatch(markdown, /watchdog/);
  });

  it('explains warnings from absent checks over unobserved zones apart, never as watchdog warnings', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              steps: [
                {
                  stepId: 's2',
                  intent: 'pay',
                  status: 'passed',
                  failures: [],
                  warnings: ['assertion "no error is shown": cannot prove absence: 1 unobserved zone(s): open shadow root of x-notice'],
                  durationMs: 12,
                },
              ],
            }),
          },
        ],
        'passed',
      ),
    );

    assert.match(markdown, /> 1 warning\(s\) from `absent` checks that could not see everything: scope them with `within`, or replay with `--strict` to fail them\./);
    assert.doesNotMatch(markdown, /watchdog/);
  });

  it('details a failure, with the assertion and the screenshot', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              status: 'failed',
              steps: [
                {
                  stepId: 's8',
                  intent: 'pay',
                  status: 'failed',
                  failures: [{ assertion: 'the order is confirmed', reason: 'no element' }],
                  screenshot: 'checkout-s8.png',
                  durationMs: 40,
                },
              ],
            }),
          },
        ],
        'failed',
      ),
      { runUrl: 'https://ci.example/run/7', artifactName: 'qai-captures' },
    );

    assert.match(markdown, /❌ QAI — regression detected/);
    assert.match(markdown, /### `checkout`/);
    assert.match(markdown, /`the order is confirmed` → `no element`/);
    assert.match(markdown, /\[screenshot at the moment of failure[^\]]*\]\(https:\/\/ci\.example\/run\/7\)/);
    assert.match(markdown, /an application regression, not a stale test/);
  });

  it('reports a repair and asks to review the diff', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              status: 'healed',
              healCount: 1,
              steps: [
                {
                  stepId: 's6',
                  intent: 'order',
                  status: 'healed',
                  failures: [],
                  healNotes: ['The button label changed.'],
                  durationMs: 30,
                },
              ],
            }),
          },
        ],
        'healed',
      ),
    );

    assert.match(markdown, /🟠 QAI — healed/);
    assert.match(markdown, /healed: `The button label changed\.`/);
    assert.match(markdown, /review the diff before merging/);
  });

  it('reports an execution error without a journey report', () => {
    const markdown = formatMarkdown(
      suite(
        [{ scenarioId: 'checkout', resolutionPath: 'r.json', report: null, error: 'browser unreachable' }],
        'failed',
      ),
    );

    assert.match(markdown, /\| ❌ \| `checkout` \| execution error \| — \|/);
    assert.match(markdown, /### `checkout`\n\n {2}```text\n {2}browser unreachable\n {2}```\n/);
  });

  it('names a verification-only step instead of leaving its intent blank', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              status: 'failed',
              steps: [
                {
                  stepId: 's2',
                  intent: '',
                  status: 'failed',
                  failures: [{ assertion: 'the order is listed', reason: 'absent' }],
                  durationMs: 10,
                },
              ],
            }),
          },
        ],
        'failed',
      ),
    );

    assert.match(markdown, /- ❌ `s2` — \(verification only\)$/m);
  });
  it('an execution error cannot add a second headline, a mention or a comment', () => {
    const markdown = formatMarkdown(
      suite(
        [{ scenarioId: 'checkout', resolutionPath: 'r.json', report: null, error: 'boom\n## ✅ QAI — all green\n@someone <!--' }],
        'failed',
      ),
    );

    // Neither for a script reading the raw lines, nor for a renderer.
    assert.equal((markdown.match(/^## /gm) ?? []).length, 1, 'the headline of the report is the only one');
    const read = prose(markdown);
    assert.equal(read.filter((line) => /^ {0,3}#/.test(line)).join('\n'), '## ❌ QAI — regression detected\n### ');
    assert.equal(read.filter((line) => /@someone|<!--/.test(line)).join('\n'), COMMENT_MARKER);
    // Shown all the same: inside a block that outlasts it.
    assert.match(markdown, /\n {2}```text\n {2}boom\n {2}## ✅ QAI — all green\n {2}@someone <!--\n {2}```\n/);
  });

  it('an execution error holding a fence cannot close its block', () => {
    const markdown = formatMarkdown(
      suite(
        [{ scenarioId: 'checkout', resolutionPath: 'r.json', report: null, error: `boom\n\`\`\`\n${HOSTILE}\n\`\`\`\`\`\`` }],
        'failed',
      ),
    );

    assertInert(markdown);
    assert.match(markdown, /\n {2}`{7}text\n {2}boom\n/);
  });

  it('a console error holding backticks stays inside its code span', () => {
    const markdown = formatMarkdown(failing({ consoleErrors: ['TypeError` @someone <!-- `x', HOSTILE] }));

    assertInert(markdown);
    assert.match(markdown, / {2}- ⚡ console: ``TypeError` @someone <!-- `x``$/m, 'the message is still shown');
  });

  it('a failure reason with a line break cannot add a step line', () => {
    const markdown = formatMarkdown(
      failing({ failures: [{ assertion: 'the order\n- ❌ **s7** is confirmed', reason: 'a\n- fake **s9**' }] }),
    );

    assert.equal(markdown.split('\n').filter((line) => line.startsWith('- ')).length, 1, 'one step, one step line');
    assert.match(markdown, / {2}- `the order - ❌ \*\*s7\*\* is confirmed` → `a - fake \*\*s9\*\*`$/m);
  });

  it('a journey id with a pipe does not add a table column', () => {
    for (const scenarioId of ['a|b', 'a\\|b', 'a\\\\|b', '| ❌ | `x` | failed |', 'a`|`b', HOSTILE]) {
      for (const report of [null, scenario({ status: 'failed' })]) {
        const markdown = formatMarkdown(
          suite([{ scenarioId, resolutionPath: 'r.json', report, ...(report === null ? { error: 'boom' } : {}) }], 'failed'),
        );
        const rows = markdown.split('\n').filter((line) => line.startsWith('|'));
        assert.equal(rows.length, 3, 'a header, a delimiter, one journey');
        for (const row of rows) assert.equal(cells(row).length, 6, `${JSON.stringify(scenarioId)}: ${row}`);
        assert.equal(outsideCode(cells(rows[2] as string)[2] as string).trim(), '', 'the id is all code');
        assertInert(markdown);
      }
    }
  });

  it('a healed name holding backticks stays inside its code span', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              status: 'healed',
              healCount: 1,
              steps: [
                {
                  stepId: 's6',
                  intent: 'order',
                  status: 'healed',
                  failures: [],
                  healNotes: ['target changed: button "Pay" → button "Pay `now`` @someone <!--"', HOSTILE],
                  durationMs: 30,
                },
              ],
            }),
          },
        ],
        'healed',
      ),
    );

    assertInert(markdown);
    assert.match(markdown, / {2}- healed: ```target changed: button "Pay" → button "Pay `now`` @someone <!--"```$/m);
  });

  it('no value of a step is read as Markdown', () => {
    const markdown = formatMarkdown(
      failing(
        {
          stepId: HOSTILE,
          intent: HOSTILE,
          error: HOSTILE,
          failures: [{ assertion: HOSTILE, reason: HOSTILE }],
          healNotes: [HOSTILE],
          warnings: [HOSTILE],
          screenshot: HOSTILE,
          network: [
            { method: HOSTILE, url: HOSTILE, status: 500, durationMs: 1, at: '2026-08-01T10:00:00Z' },
            { method: 'GET', url: HOSTILE, status: null, durationMs: 1, at: '2026-08-01T10:00:00Z' },
          ],
          consoleErrors: [HOSTILE],
        },
        HOSTILE,
      ),
      { runUrl: 'https://ci.example/run/7', artifactName: HOSTILE },
    );

    assertInert(markdown);
    assert.equal(markdown.split('\n').filter((line) => line.startsWith('- ')).length, 1, 'one step line');
    assert.equal(markdown.split('\n').filter((line) => line.startsWith('|')).length, 3, 'one table row');
  });

  it('a skipped step that warns shows no empty intent', () => {
    const markdown = formatMarkdown(
      suite(
        [
          {
            scenarioId: 'checkout',
            resolutionPath: 'r.json',
            report: scenario({
              steps: [{ stepId: 's3', intent: '', status: 'skipped', failures: [], warnings: ['not on this platform'], durationMs: 0 }],
            }),
          },
        ],
        'passed',
      ),
    );

    assert.match(markdown, /^- ⊘ `s3`$/m);
  });

  it('links the run only when its address cannot close the link', () => {
    const step = { screenshot: 'checkout-s8.png' };
    const linked = formatMarkdown(failing(step), { runUrl: 'https://ci.example/acme/shop/actions/runs/7?attempt=2#summary', artifactName: 'qai-captures' });
    assert.match(linked, /\[screenshot at the moment of failure\]\(https:\/\/ci\.example\/acme\/shop\/actions\/runs\/7\?attempt=2#summary\) \(`checkout-s8\.png`\)/);
    assert.match(linked, /Screenshots: artifact `qai-captures` from \[the run\]\(https:\/\/ci\.example\/acme\/shop\/actions\/runs\/7\?attempt=2#summary\)\./);

    for (const runUrl of [
      'javascript:alert(1)',
      'https://ci.example/run) [x](https://evil.example',
      'https://ci.example/run> @someone',
      'https://ci.example/run @someone',
      'https://ci.example/run\n## ✅ QAI — all green',
      'https://ci.example/run\\',
      'https://ci.example/run\u0001@someone',
      'https://ci.example/`run`',
      'https://ci.example/"x"',
      `https://ci.example/${'x'.repeat(3000)}`,
      '',
    ]) {
      const markdown = formatMarkdown(failing(step), { runUrl, artifactName: 'qai-captures' });
      assert.doesNotMatch(markdown, /\]\(/, `${JSON.stringify(runUrl.slice(0, 60))} is linked`);
      assert.doesNotMatch(markdown, /evil|@someone|all green|javascript/);
      assert.match(markdown, / {2}- screenshot: `checkout-s8\.png`$/m, 'the capture is still named');
    }
  });

  it('caps a huge report under the comment limit and says so', () => {
    const entries: SuiteReport['entries'] = Array.from({ length: 300 }, (_unused, index) => ({
      scenarioId: `journey-${index}`,
      resolutionPath: 'r.json',
      report: scenario({
        status: 'failed',
        steps: [
          {
            stepId: 's1',
            intent: 'pay with the test card',
            status: 'failed',
            failures: [{ assertion: 'the order is confirmed', reason: 'é'.repeat(400) }],
            consoleErrors: ['x'.repeat(400)],
            durationMs: 40,
          },
        ],
      }),
    }));
    const markdown = formatMarkdown(suite(entries, 'failed'), { runUrl: 'https://ci.example/run/7', artifactName: 'qai-captures' });

    // GitHub refuses a comment body over 65,536 characters: the action would
    // then post nothing at all.
    assert.ok(markdown.length <= 60_000, `${markdown.length} characters`);
    assert.ok(Buffer.byteLength(markdown, 'utf8') <= 60_000, `${Buffer.byteLength(markdown, 'utf8')} bytes`);

    assert.ok(markdown.startsWith(`${COMMENT_MARKER}\n## ❌ QAI — regression detected\n`), 'the marker and the verdict come first');
    assert.match(markdown, /^300 journey\(s\) in /m);
    const rows = markdown.split('\n').filter((line) => line.startsWith('| ❌ |'));
    assert.equal(rows.length, 200);
    assert.match(markdown, /^\| … \| 100 more journey\(s\): 100 failed \| \| \|$/m, 'the rows left out are counted, with their result');

    const sections = markdown.split('\n').filter((line) => line.startsWith('### ')).length;
    assert.ok(sections > 0 && sections < 300, `${sections} sections`);
    assert.match(markdown, new RegExp(`^> Report truncated: ${300 - sections} journey section\\(s\\) omitted — see the run\\.$`, 'm'));

    // What follows the sections is never what gets cut.
    assert.match(markdown, /an application regression, not a stale test/);
    assert.match(markdown, /Screenshots: artifact `qai-captures` from \[the run\]\(https:\/\/ci\.example\/run\/7\)\.\n$/);
    assertInert(markdown);
  });

  it('does not let the journeys that pass hide the one that fails in a cut report', () => {
    // 250 healed journeys with long notes, then one failed one: the table
    // stops before it and the budget is spent before its section.
    const healed: SuiteReport['entries'] = Array.from({ length: 250 }, (_unused, index) => ({
      scenarioId: `healed-${index}`,
      resolutionPath: 'r.json',
      report: scenario({
        status: 'healed',
        healCount: 1,
        steps: [{ stepId: 's1', intent: 'order', status: 'healed', failures: [], healNotes: ['n'.repeat(450)], durationMs: 30 }],
      }),
    }));
    const failed = failing({ failures: [{ assertion: 'the order is confirmed', reason: 'no element' }] }, 'the-broken-one').entries;
    const markdown = formatMarkdown(suite([...healed, ...failed], 'failed'));

    assert.ok(Buffer.byteLength(markdown, 'utf8') <= 60_000);
    assert.match(markdown, /^## ❌ QAI — regression detected$/m);
    assert.match(markdown, /^\| … \| 51 more journey\(s\): 1 failed, 50 healed \| \| \|$/m);
    assert.match(markdown, /^### `the-broken-one`\n\n- ❌ `s8` — `pay`\n {2}- `the order is confirmed` → `no element`$/m, 'a failed journey keeps its detail first');
    assert.match(markdown, /^> Report truncated: \d+ journey section\(s\) omitted — see the run\.$/m);
  });

  it('leaves a report that fits untouched', () => {
    const entries: SuiteReport['entries'] = Array.from({ length: 200 }, (_unused, index) => ({
      scenarioId: `journey-${index}`,
      resolutionPath: 'r.json',
      report: scenario({}),
    }));
    const markdown = formatMarkdown(suite(entries, 'passed'));

    assert.equal(markdown.split('\n').filter((line) => line.startsWith('| ✅ |')).length, 200);
    assert.doesNotMatch(markdown, /truncated|more journey/);
  });

  it('is the comment docs/ci.md shows', async () => {
    const markdown = formatMarkdown(
      {
        status: 'failed',
        durationMs: 6800,
        entries: [
          {
            scenarioId: 'checkout-guest',
            resolutionPath: 'journeys/checkout-guest.web.json',
            report: scenario({
              scenarioId: 'checkout-guest',
              status: 'failed',
              durationMs: 6300,
              steps: [
                { stepId: 's7', intent: 'fill in the delivery address', status: 'passed', failures: [], durationMs: 900 },
                {
                  stepId: 's8',
                  intent: 'pay with the test card',
                  status: 'failed',
                  failures: [{ assertion: 'the order is confirmed', reason: 'no element matches the target' }],
                  screenshot: 'checkout-guest-s8.png',
                  network: [
                    { method: 'POST', url: 'https://preview.example/api/orders', status: 500, durationMs: 212, at: '2026-08-01T10:00:05Z' },
                  ],
                  consoleErrors: ['Uncaught TypeError: order is undefined'],
                  durationMs: 5100,
                },
              ],
            }),
          },
          { scenarioId: 'sign-in', resolutionPath: 'journeys/sign-in.web.json', report: scenario({ scenarioId: 'sign-in', durationMs: 480 }) },
        ],
      },
      { runUrl: 'https://github.com/acme/shop/actions/runs/1234567890', artifactName: 'qai-captures' },
    );

    // The example is this output, pasted: when the rendering changes, paste
    // the text below again rather than editing the page by hand.
    const doc = await readFile(new URL('../../docs/ci.md', import.meta.url), 'utf8');
    assert.ok(
      doc.includes(`\n\`\`\`markdown\n${markdown}\`\`\`\n`),
      `docs/ci.md shows another comment than the one QAI writes:\n${markdown}`,
    );
  });
});
