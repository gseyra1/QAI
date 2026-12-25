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
import { FORMAT_FLOOR, OBSERVATION_VERSION, RESOLUTION_VERSION } from './resolution/types.ts';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

/**
 * L'avertissement de version périmée n'était vérifié par aucun test.
 *
 * C'est exactement le reproche adressé au numéro de format lui-même : un
 * mécanisme déclaré que rien ne contrôle. Or il ne sert QUE le jour où
 * l'observation change — le seul jour où son absence coûte cher, puisqu'une
 * résolution périmée passe alors au rouge sans rien expliquer.
 */
describe('avertissement de résolution périmée', () => {
  let dir: string;

  const qai = async (args: string[]): Promise<{ code: number; err: string }> => {
    try {
      const { stderr } = await run(process.execPath, [CLI, ...args]);
      return { code: 0, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stderr?: string };
      return { code: failed.code ?? -1, err: failed.stderr ?? '' };
    }
  };

  const writeResolution = (id: string, version: number | undefined, observation?: number): void => {
    const document: Record<string, unknown> = {
      scenario: id,
      platform: 'web',
      recordedAt: '2026-01-01T00:00:00Z',
      steps: { s1: { actions: [{ kind: 'navigate', to: '.' }], healedAt: null } },
    };
    if (version !== undefined) document['version'] = version;
    if (observation !== undefined) document['observation'] = observation;
    writeFileSync(join(dir, '.qai', 'resolutions', `${id}.web.json`), JSON.stringify(document));
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'qai-version-'));
    mkdirSync(join(dir, '.qai', 'resolutions'), { recursive: true });
    for (const id of ['perimee', 'v4', 'plancher', 'courante', 'future']) {
      writeFileSync(
        join(dir, `${id}.qai.yaml`),
        `id: ${id}\ntitle: Version\nsteps:\n  - id: s1\n    do: open the home page\n`,
      );
    }
    writeResolution('perimee', 1);
    // Ce qu'écrivait 0.5.x : un format jusqu'à la v4, sans champ d'observation.
    writeResolution('v4', 4);
    // Ce qu'écrit ce QAI pour un contenu qui n'exige rien de plus.
    writeResolution('plancher', FORMAT_FLOOR, OBSERVATION_VERSION);
    writeResolution('courante', RESOLUTION_VERSION, OBSERVATION_VERSION);
    writeResolution('future', RESOLUTION_VERSION, OBSERVATION_VERSION + 1);
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it('prévient qu\'une résolution v1 est relue sous l\'observation courante', async () => {
    const { err } = await qai(['check', join(dir, 'perimee.qai.yaml')]);

    assert.match(err, /resolution is v1/);
    assert.match(err, new RegExp(`observes v${OBSERVATION_VERSION}`));
    // Le remède doit être dans le message : sans lui, l'utilisateur sait qu'il
    // y a un problème sans savoir quoi en faire.
    assert.match(err, /qai resolve/);
  });

  it('se tait sur une résolution à la version courante', async () => {
    const { err } = await qai(['check', join(dir, 'courante.qai.yaml')]);

    assert.doesNotMatch(err, /resolution is v/);
  });

  /**
   * Le seuil est l'observation, pas le format : un fichier au plancher, écrit
   * sous l'observation d'aujourd'hui, n'a rien de périmé. L'avertir
   * pousserait à régénérer pour rien — et apprendrait à ignorer
   * l'avertissement le jour où il comptera.
   */
  it('se tait sur un format ancien écrit sous l\'observation courante', async () => {
    const { err, code } = await qai(['check', join(dir, 'plancher.qai.yaml')]);

    assert.doesNotMatch(err, /resolution (is|was)/);
    assert.equal(code, 0);
  });

  /**
   * 0.5.x n'écrivait pas d'observation : ses fichiers se rechargent, mais leurs
   * vérifications ont été choisies sur l'ancienne visibilité. L'avertissement
   * dit pourquoi un `visible` vert jusque-là peut rougir.
   */
  it('relit une résolution écrite par 0.5.x, et prévient que l\'observation a changé', async () => {
    const { err, code } = await qai(['check', join(dir, 'v4.qai.yaml')]);

    assert.match(err, /resolution is v4/);
    assert.match(err, new RegExp(`observes v${OBSERVATION_VERSION}`));
    assert.equal(code, 0);
  });

  /**
   * L'observation ne change le sens d'aucun champ : un fichier observé par un
   * QAI plus récent se lit. Il n'est pas refusé, seulement signalé.
   */
  it('lit une résolution observée par un QAI plus récent, et le signale', async () => {
    const { err, code } = await qai(['check', join(dir, 'future.qai.yaml')]);

    assert.match(err, new RegExp(`observed under v${OBSERVATION_VERSION + 1}`));
    assert.match(err, /upgrade QAI/);
    assert.equal(code, 0);
  });

  it('n\'empêche pas la commande d\'aboutir : c\'est un avertissement', async () => {
    // Refuser de jouer une résolution périmée bloquerait une suite entière sur
    // un doute ; elle peut très bien rejouer verte.
    const { code } = await qai(['check', join(dir, 'perimee.qai.yaml')]);

    assert.equal(code, 0);
  });
});

/**
 * A repair is written only when its journey ends healed, and then under this
 * engine's observation: every step went green again under it. A journey that
 * ends red leaves its file as it was, byte for byte: a repair the run itself
 * contradicts is not versioned, and the file keeps the stale-observation
 * warning that may explain why a step is red.
 */
describe('resolution file after a repair', () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;

  const STEP_HEALED = {
    actions: [
      { kind: 'navigate', to: '/' },
      { kind: 'click', target: { primary: { role: 'button', name: 'Old name' } } },
    ],
    healedAt: null,
  };
  const STEP_RED = {
    actions: [{ kind: 'click', target: { primary: { role: 'button', name: 'New name' } } }],
    assertions: { 'the farewell shows': { check: 'visible', target: { role: 'text', name: 'Goodbye' } } },
    healedAt: null,
  };

  const write = (id: string, steps: Record<string, unknown>): string => {
    writeFileSync(
      join(dir, `${id}.qai.yaml`),
      `id: ${id}\ntitle: Heal\nsteps:\n${Object.entries(steps)
        .map(([step, value]) =>
          `  - id: ${step}\n    do: press the button\n` +
          ((value as { assertions?: unknown }).assertions === undefined ? '' : '    expect: the farewell shows\n'),
        )
        .join('')}`,
    );
    const path = join(dir, '.qai', 'resolutions', `${id}.web.json`);
    writeFileSync(path, JSON.stringify({ version: 2, scenario: id, platform: 'web', recordedAt: '2026-01-01T00:00:00Z', steps }));
    return path;
  };

  const qai = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: dir });
      return { code: 0, out: stdout, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'qai-heal-observation-'));
    mkdirSync(join(dir, '.qai', 'resolutions'), { recursive: true });
    // Un fournisseur scripté : la cible réparée, sans appel réseau.
    writeFileSync(
      join(dir, 'provider.mjs'),
      `export default { name: 'scripted', async complete() {
        return { output: { target: { primary: { role: 'button', name: 'New name' } }, note: 'label changed' },
          usage: { inputTokens: 1, outputTokens: 1 } };
      } };\n`,
    );
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html lang="en"><body><button type="button">New name</button><p>Hello</p></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const heal = (id: string, ...flags: string[]) =>
    qai(['run', join(dir, `${id}.qai.yaml`), '--base-url', baseUrl, '--heal', '--provider', './provider.mjs', ...flags]);

  it('writes nothing when a step stays red after a repair', async () => {
    const path = write('red-after-heal', { s1: STEP_HEALED, s2: STEP_RED });
    const before = readFileSync(path, 'utf8');

    const { code, out, err } = await heal('red-after-heal');
    assert.equal(code, 1, `${out}\n${err}`);

    // The repair was made, and the run says what became of it.
    assert.match(out, /~ s1 .*\n +healed: label changed/);
    assert.match(out, /✖ s2 /);
    assert.match(out, /^1 repair\(s\) tried in a journey that failed: not written\.$/m);
    assert.doesNotMatch(out, /review the resolution diff/);
    // Nothing was to be written: that is not a repair the command failed to write.
    assert.doesNotMatch(err, /repair not written/);

    assert.equal(readFileSync(path, 'utf8'), before, 'the resolution file is untouched');
    // Untouched, so still without an observation: the warning stays.
    const checked = await qai(['check', join(dir, 'red-after-heal.qai.yaml')]);
    assert.match(checked.err, /resolution is v2/);
  });

  it('writes nothing when the repaired step fails its own assertion', async () => {
    // One step: its button is relocated, the gesture goes through, and the
    // check of that same step is false on the screen the repair led to.
    const path = write('wrong-repair', { s1: { ...STEP_HEALED, assertions: STEP_RED.assertions } });
    const before = readFileSync(path, 'utf8');

    const { code, out, err } = await heal('wrong-repair');
    assert.equal(code, 1, `${out}\n${err}`);

    assert.match(out, /✖ s1 /);
    assert.match(out, /the farewell shows → /);
    assert.match(out, /healed: label changed/);
    assert.match(out, /^1 repair\(s\) tried in a journey that failed: not written\.$/m);
    assert.doesNotMatch(out, /review the resolution diff/);
    assert.doesNotMatch(err, /repair not written/);

    assert.equal(readFileSync(path, 'utf8'), before, 'the resolution file is untouched');
  });

  it('fails under --strict on a repair and still writes it', async () => {
    // The journey ends healed: --strict turns that into exit 1, and the
    // repair is written all the same, for the diff to be reviewed.
    const path = write('strict-after-heal', { s1: STEP_HEALED });

    const { code, out, err } = await heal('strict-after-heal', '--strict');
    assert.equal(code, 1, `${out}\n${err}`);
    assert.match(out, /^1 journey\(s\) — HEALED/);
    assert.match(out, /^1 repair\(s\): review the resolution diffs before merging\.$/m);

    const written = JSON.parse(readFileSync(path, 'utf8')) as {
      observation?: number;
      steps: Record<string, { actions: unknown[]; healedAt: string | null; healNote?: string }>;
    };
    assert.deepEqual(written.steps['s1']?.actions, [
      { kind: 'navigate', to: '/' },
      { kind: 'click', target: { primary: { role: 'button', name: 'New name' } } },
    ]);
    assert.notEqual(written.steps['s1']?.healedAt, null);
    assert.equal(written.steps['s1']?.healNote, 'label changed');
    assert.equal(written.observation, OBSERVATION_VERSION);
  });

  it('écrit l\'observation de ce moteur quand tout repasse au vert', async () => {
    const path = write('green-after-heal', { s1: STEP_HEALED });
    const { code } = await heal('green-after-heal');
    assert.equal(code, 0);

    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal(written['observation'], OBSERVATION_VERSION);
  });
});
