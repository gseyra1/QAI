import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

async function qai(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } });
    return { code: 0, out: stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: failed.code ?? -1, out: failed.stdout ?? '' };
  }
}

/**
 * QAI épingle son Playwright : un projet sur une autre version garde la
 * sienne en tête de node_modules, et `npx playwright install chromium` y
 * installait le navigateur du projet — QAI échouait ensuite sur
 * « Executable doesn't exist ». La commande résout Playwright depuis QAI.
 */
describe('qai install-browser', () => {
  let project: string;
  let browsers: string;
  let revision: string;

  before(async () => {
    project = await mkdtemp(join(tmpdir(), 'qai-browser-'));
    browsers = join(project, 'browsers');
    // Le Playwright du projet, en tête de node_modules : lancé, il le dirait.
    const theirs = join(project, 'node_modules', 'playwright');
    await mkdir(theirs, { recursive: true });
    await writeFile(join(theirs, 'package.json'), JSON.stringify({ name: 'playwright', version: '0.0.1' }));
    await writeFile(join(theirs, 'cli.js'), 'console.log("the project\'s playwright");\n');
    // Le Chromium attendu : celui du playwright-core que QAI importe.
    const ours = createRequire(CLI).resolve('playwright/package.json');
    const core = dirname(createRequire(ours).resolve('playwright-core/package.json'));
    const { browsers: listed } = JSON.parse(await readFile(join(core, 'browsers.json'), 'utf8')) as {
      browsers: { name: string; revision: string }[];
    };
    const chromium = listed.find((browser) => browser.name === 'chromium');
    assert.ok(chromium !== undefined);
    revision = chromium.revision;
  });

  after(async () => {
    await rm(project, { recursive: true, force: true });
  });

  it("installs the Chromium of QAI's Playwright, not the project's, and passes options on", async () => {
    const { code, out } = await qai(['install-browser', '--dry-run'], project, { PLAYWRIGHT_BROWSERS_PATH: browsers });
    assert.equal(code, 0, out);
    assert.ok(out.includes(join(browsers, `chromium-${revision}`)), out);
    assert.doesNotMatch(out, /the project's playwright/);
  });

  it('fails when playwright install fails', async () => {
    const { code } = await qai(['install-browser', '--no-such-option'], project, { PLAYWRIGHT_BROWSERS_PATH: browsers });
    assert.notEqual(code, 0);
  });
});
