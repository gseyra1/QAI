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
 * Une réparation réécrit le fichier même quand le rejeu échoue. Lui donner
 * alors l'observation de ce moteur faisait taire l'avertissement pour des
 * étapes rouges ou jamais rejouées — celles, justement, que le changement de
 * visibilité peut avoir fait rougir.
 */
describe('observation écrite après une réparation', () => {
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

  const qai = async (args: string[]): Promise<{ code: number; err: string }> => {
    try {
      const { stderr } = await run(process.execPath, [CLI, ...args], { cwd: dir });
      return { code: 0, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stderr?: string };
      return { code: failed.code ?? -1, err: failed.stderr ?? '' };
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

  const heal = (id: string) =>
    qai(['run', join(dir, `${id}.qai.yaml`), '--base-url', baseUrl, '--heal', '--provider', './provider.mjs']);

  it('garde l\'observation du fichier quand une étape reste rouge', async () => {
    const path = write('red-after-heal', { s1: STEP_HEALED, s2: STEP_RED });
    const { code } = await heal('red-after-heal');
    assert.equal(code, 1);

    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal((written['steps'] as Record<string, { healedAt: unknown }>)['s1']?.healedAt !== null, true, 'the heal is written');
    assert.equal('observation' in written, false);
    const { err } = await qai(['check', join(dir, 'red-after-heal.qai.yaml')]);
    assert.match(err, /resolution is v2/);
  });

  it('écrit l\'observation de ce moteur quand tout repasse au vert', async () => {
    const path = write('green-after-heal', { s1: STEP_HEALED });
    const { code } = await heal('green-after-heal');
    assert.equal(code, 0);

    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal(written['observation'], OBSERVATION_VERSION);
  });
});
