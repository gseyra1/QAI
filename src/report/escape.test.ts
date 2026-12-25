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

  it('mdCell escapes a pipe', () => {
    assert.equal(mdCell('a|b'), '`a\\|b`');
    assert.deepEqual(cells(`| ${mdCell('a|b')} | x |`), ['', ' `a\\|b` ', ' x ', '']);
  });

  it('mdCell holds a pipe that follows backslashes', () => {
    // A renderer pairs backslashes from the left: `\\|` is an escaped
    // backslash, then a bare pipe that ends the cell.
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
