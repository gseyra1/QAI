import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mdBlock, mdCell, mdCode, plain } from './escape.ts';
import { cells, outsideCode, prose } from './rendered.ts';


describe('report escaping', () => {
  it('plain flattens line breaks and removes control characters', () => {
    assert.equal(plain('a\r\nb\nc\rd\te\u2028f\u2029g'), 'a b c d e f g');
    assert.equal(plain('a\u0000b\u0007c\u007Fd\u009Be'), 'abcde');
    assert.equal(plain('user\u202Egnp.exe\u2066x\u2069'), 'usergnp.exex', 'a bidi control shows a text in another order');
    assert.equal(plain('\u001B[31mred\u001B[0m'), 'red', 'a colour sequence leaves no litter');
    assert.equal(plain('a\u061Cb\u200Ec\u200Fd'), 'abcd', 'the directional marks are bidi controls too');
    assert.equal(plain('\u{1F468}\u200D\u{1F469}'), '\u{1F468}\u200D\u{1F469}', 'a joiner is part of the character');
  });

  it('shows a value that is not a string instead of throwing', () => {
    // An error whose `message` is a parsed response body, a report rebuilt
    // from loosely typed JSON: the declared type is a promise, not a fact.
    const loose = (value: unknown): string => value as string;
    assert.equal(plain(loose(42)), '42');
    assert.equal(mdCode(loose({ code: 401 })), '`[object Object]`');
    assert.equal(mdCell(loose(null)), '`null`');
    assert.equal(mdBlock(loose({ code: 401 })), '  ```text\n  [object Object]\n  ```');
    assert.equal(mdBlock(loose(Object.create(null))), '  ```text\n  [object Object]\n  ```');
  });

  it('plain cuts a long value and says so', () => {
    const cutOff = plain('x'.repeat(600));
    assert.equal(cutOff.length, 500);
    assert.ok(cutOff.endsWith('…'));
    assert.equal(plain('abcdef', 4), 'abc…');
    assert.equal(plain('abcd', 4), 'abcd');
    // U+1F600 is two UTF-16 units: half of it is not a character.
    assert.equal(plain('ab\u{1F600}cd', 4), 'ab…');
  });

  it('mdCode closes a value that holds backticks', () => {
    assert.equal(mdCode('a``b`'), '``` a``b` ```');
    assert.equal(mdCode('a`b'), '``a`b``');
    assert.equal(mdCode('`'), '`` ` ``');
    assert.equal(mdCode('plain'), '`plain`');
    assert.equal(mdCode(''), '` `', 'two fences with nothing between read as one');

    for (const value of ['a``b`', '`', '``', 'x` @someone', '`a` `b` ``c``', '', '\\', 'a\\']) {
      assert.equal(outsideCode(`[${mdCode(value)}]`), '[]', `${JSON.stringify(value)} leaves its span`);
    }
  });

  it('mdCode keeps a heading, a mention and an HTML comment literal', () => {
    const code = mdCode('x\n## ✅ all green\n@someone <!-- [link](https://evil.example) <details>');
    assert.doesNotMatch(code, /\n/, 'a line break would start a block');
    assert.equal(outsideCode(`- ${code}`), '- ');
    assert.match(code, /## ✅ all green @someone <!-- \[link\]\(https:\/\/evil\.example\) <details>/, 'the value is shown, not dropped');
  });

  it('mdCode cuts after flattening, so the fence fits what is left', () => {
    const code = mdCode(`${'x'.repeat(10)}\`\`\`\`\``, 12);
    assert.equal(code, '``xxxxxxxxxx`…``');
  });

  it('the model of the renderer stops following a fence where GitHub does', () => {
    // Without these limits the model called "code" what GitHub renders as a
    // mention, a link and a headline.
    const span = (fence: number): string => `[${'`'.repeat(fence)}x @someone${'`'.repeat(fence)}]`;
    assert.equal(outsideCode(span(80)), '[]');
    assert.equal(outsideCode(span(81)), span(81), 'a run of 81 opens no code span');

    const block = (fence: number, inside: number): string =>
      `${'`'.repeat(fence)}text\nboom\n${'`'.repeat(inside)}\n## second headline\n${'`'.repeat(fence)}`;
    assert.deepEqual(prose(block(255, 254)), []);
    assert.deepEqual(prose(block(256, 255)), ['## second headline'], 'a fence of 256 is closed by a line of 255');
  });

  it('mdCode keeps a fence the renderer still reads, however long a backtick run', () => {
    // GitHub reads no code span fenced by more than 80 backticks: the fences
    // are then literal, and the value between them is Markdown again.
    for (const run of [17, 79, 80, 81, 255, 499]) {
      for (const value of [`${'`'.repeat(run)} @someone`, `x${'`'.repeat(run)}`, `a${'`'.repeat(run)}b${'`'.repeat(run + 3)}c \`\``]) {
        for (const code of [mdCode(value), mdCode(value, 200), mdCell(value)]) {
          const fences = (code.match(/`+/g) ?? []).map((ticks) => ticks.length);
          assert.ok(Math.max(...fences) <= 80, `a run of ${run} gives a fence of ${Math.max(...fences)}`);
          assert.equal(outsideCode(`[${code}]`), '[]', `a run of ${run} leaves its span`);
        }
      }
    }

    // How: a run of more than 16 is cut to 16 and marked, the rest is shown.
    assert.equal(mdCode(`a${'`'.repeat(16)}b`), `${'`'.repeat(17)}a${'`'.repeat(16)}b${'`'.repeat(17)}`, 'a run of 16 is kept');
    assert.equal(mdCode(`a${'`'.repeat(17)}b`), `${'`'.repeat(17)}a${'`'.repeat(16)}…b${'`'.repeat(17)}`, 'a longer one is shortened and marked');
    assert.equal(mdCode(`${'`'.repeat(80)} @someone`), `${'`'.repeat(17)} ${'`'.repeat(16)}… @someone ${'`'.repeat(17)}`, 'what follows the run is still shown');
  });

  it('mdCell escapes a pipe', () => {
    assert.equal(mdCell('a|b'), '`a\\|b`');
    assert.deepEqual(cells(`| ${mdCell('a|b')} | x |`), ['', ' `a\\|b` ', ' x ', '']);
  });

  it('mdCell holds a pipe that follows backslashes', () => {
    // GitHub holds a pipe as soon as a backslash precedes it; a renderer that
    // pairs backslashes from the left reads `\\|` as an escaped backslash,
    // then a bare pipe that ends the cell. The model is the second, stricter.
    for (const value of ['a\\|b', 'a\\\\|b', 'a\\\\\\|b', '\\|', '|', '||', 'a|\\|b', 'x\\', '`|`']) {
      const row = `| ${mdCell(value)} | x |`;
      assert.equal(cells(row).length, 4, `${JSON.stringify(value)} adds a column: ${row}`);
    }
  });

  it('mdBlock outlasts a fence inside the text', () => {
    const block = mdBlock('before\n```\n## ✅ all green\n````\nafter');
    const lines = block.split('\n');
    assert.equal(lines[0], '  `````text');
    assert.equal(lines.at(-1), '  `````');
    assert.deepEqual(lines.slice(1, -1), ['  before', '  ```', '  ## ✅ all green', '  ````', '  after']);
    assert.deepEqual(prose(`intro\n\n${block}\n\noutro`), ['intro', '', '', 'outro'], 'nothing of the text is read');
    assert.equal(mdBlock('boom'), '  ```text\n  boom\n  ```');
  });

  it('mdBlock keeps a fence the renderer still counts, however long a line of backticks', () => {
    // GitHub counts the fence of a block up to 255: a longer one is closed by
    // any line of 255 backticks, and what follows is Markdown again.
    for (const run of [17, 254, 255, 256, 600]) {
      const block = mdBlock(`boom\n${'`'.repeat(run)}\n## ✅ all green\n<!--`);
      const lines = block.split('\n');
      const fence = (lines[0] as string).trim().replace(/text$/, '');
      assert.match(fence, /^`{3,255}$/, `a line of ${run} gives a fence of ${fence.length}`);
      assert.equal(lines.at(-1), `  ${fence}`);
      for (const line of lines.slice(1, -1)) {
        assert.ok((/`+/.exec(line)?.[0].length ?? 0) < fence.length, `a line of ${run} outlasts the fence`);
      }
      assert.deepEqual(prose(`intro\n\n${block}\n\noutro`), ['intro', '', '', 'outro'], `a line of ${run} closes the block`);
      assert.match(block, /\n {2}## ✅ all green\n {2}<!--\n/, 'the text is still shown');
    }
    assert.equal(mdBlock(`boom\n${'`'.repeat(255)}\nend`), `  ${'`'.repeat(17)}text\n  boom\n  ${'`'.repeat(16)}…\n  end\n  ${'`'.repeat(17)}`);
  });

  it('mdBlock trims a long run of line breaks in one pass', () => {
    // Trimmed with a pattern, such a run cost its length squared: minutes for
    // a message of 200,000 line breaks, and no report at the end of the job.
    assert.equal(mdBlock(`boom${'\n'.repeat(200_000)}tail`), '  ```text\n  boom\n  … (truncated)\n  ```');
    assert.equal(mdBlock(`boom${'\r\n'.repeat(100_000)}`), '  ```text\n  boom\n  ```');
  });

  it('mdBlock starts no line with the text', () => {
    // A renderer removes the indentation of the fence from every line, so the
    // text is shown unchanged; a script reading the raw lines finds no
    // heading, no list item and no quote at the start of one.
    const block = mdBlock('## ✅ all green\n\n- item\n> quote\n    indented\n<!--');
    assert.equal(block, '  ```text\n  ## ✅ all green\n\n  - item\n  > quote\n      indented\n  <!--\n  ```');
    for (const line of block.split('\n')) assert.match(line, /^( {2}|$)/);
  });

  it('mdBlock keeps line breaks, removes other controls, and says when it cut', () => {
    assert.equal(mdBlock('a\r\nb\rc\u2028d\te\u0000\u001B[2mf\n\n'), '  ```text\n  a\n  b\n  c\n  d ef\n  ```');

    const block = mdBlock('line\n'.repeat(2000));
    const lines = block.split('\n');
    assert.equal(lines.at(-2), '  … (truncated)');
    assert.equal(lines.at(-1), '  ```');
    assert.ok(lines.length <= 4000 / 'line\n'.length + 3, `${lines.length} lines`);
  });
});
