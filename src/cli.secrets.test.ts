import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OBSERVATION_VERSION } from './resolution/types.ts';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

/**
 * What a command prints ends in the log of a CI, and its report in a pull
 * request comment or an artifact. A state provider that fails to sign in can
 * copy the password it was given into its error: the journey names the
 * variable, so QAI knows the value and masks it, in the report of a journey
 * that could not start as in the line a command ends on.
 */
describe('a named environment value in an error raised before the journey', () => {
  const PASSWORD = 'hunter2-s3cret';
  let dir: string;
  let server: Server;
  let baseUrl: string;

  const qai = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
        cwd: dir,
        env: { ...process.env, QAI_PASS: PASSWORD },
      });
      return { code: 0, out: stdout, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'qai-secrets-'));
    mkdirSync(join(dir, '.qai', 'resolutions'), { recursive: true });
    writeFileSync(
      join(dir, 'login.qai.yaml'),
      'id: login\ntitle: Sign in\ngiven:\n  state: signed-out\nsteps:\n  - id: s1\n    do: sign in with QAI_PASS\n',
    );
    writeFileSync(
      join(dir, '.qai', 'resolutions', 'login.web.json'),
      JSON.stringify({
        version: 2,
        observation: OBSERVATION_VERSION,
        scenario: 'login',
        platform: 'web',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: {
          s1: {
            actions: [
              { kind: 'fill', target: { primary: { role: 'textbox', name: 'Password' } }, value: '{{env.QAI_PASS}}' },
            ],
            healedAt: null,
          },
        },
      }),
    );
    // A seeding API that answers with what it was sent.
    writeFileSync(
      join(dir, 'states.mjs'),
      "export default { async prepare() { throw new Error('login failed for ' + process.env.QAI_PASS); } };\n",
    );
    // Never called: the command ends before the first step is generated.
    writeFileSync(
      join(dir, 'provider.mjs'),
      "export default { name: 'scripted', async complete() { throw new Error('the provider was called'); } };\n",
    );
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html lang="en"><body><label>Password <input type="text"></label></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('masks a named environment value in the error that ends resolve', async () => {
    const { code, out, err } = await qai([
      'resolve', 'login.qai.yaml', '--base-url', baseUrl, '--provider', './provider.mjs', '--states', './states.mjs',
    ]);

    assert.equal(code, 1);
    assert.equal(err, 'login failed for [secret]\n');
    assert.equal(out, '');
  });

  for (const format of ['text', 'markdown', 'junit', 'json']) {
    it(`masks a named environment value in the ${format} report of a journey whose state could not be prepared`, async () => {
      const { code, out, err } = await qai([
        'run', 'login.qai.yaml', '--base-url', baseUrl, '--states', './states.mjs', '--format', format,
      ]);

      assert.equal(code, 1, `${out}\n${err}`);
      assert.ok(!out.includes(PASSWORD), out);
      assert.ok(!err.includes(PASSWORD), err);
      assert.match(out, /login failed for \[secret\]/);
    });

    it(`masks it in the ${format} report written to a file, and in the summary printed beside it`, async () => {
      const written = join(dir, `report.${format}`);
      const { code, out, err } = await qai([
        'run', 'login.qai.yaml', '--base-url', baseUrl, '--states', './states.mjs', '--format', format, '--out', written,
      ]);
      const report = readFileSync(written, 'utf8');

      assert.equal(code, 1, `${out}\n${err}`);
      assert.ok(!report.includes(PASSWORD), report);
      assert.ok(!out.includes(PASSWORD), out);
      assert.ok(!err.includes(PASSWORD), err);
      assert.match(report, /login failed for \[secret\]/);
      assert.match(out, /login failed for \[secret\]/);
    });
  }
});
