import { readFile } from 'node:fs/promises';
import type { Resolution, StepResolution } from './types.ts';
import { documentIssue, validateResolution } from './validate.ts';

export class ResolutionError extends Error {
  readonly path: string;
  /** Every problem found in the file, each naming its step and field. */
  readonly issues: readonly string[];

  constructor(message: string, path: string, issues: readonly string[] = [message]) {
    super(`${path}: ${message}`);
    this.name = 'ResolutionError';
    this.path = path;
    this.issues = issues;
  }
}

const FIX = 'correct the field, or re-run "qai resolve" to regenerate the file';

/**
 * Refuses a parsed resolution unless it is well formed, with a
 * `ResolutionError` that lists every problem by step and field.
 *
 * The definition is `validateResolution`, the one generation checks the model
 * against. Used by `parseResolution` on every file, and by `runScenario` on a
 * resolution built in code.
 */
export function assertValidResolution(doc: unknown, path = '<inline>'): asserts doc is Record<string, unknown> {
  // A document-level problem stands alone: the steps of such a document mean
  // nothing yet. Its message keeps the text it always had, as a prefix.
  const fatal = documentIssue(doc);
  if (fatal !== null) throw new ResolutionError(fatal.includes('upgrade QAI') ? fatal : `${fatal} — ${FIX}`, path, [fatal]);
  const issues = validateResolution(doc);
  if (issues.length > 0) {
    throw new ResolutionError(
      `invalid resolution, ${issues.length} problem(s) — correct each field below, or re-run "qai resolve" to regenerate the file:\n${issues.map((issue) => `  • ${issue}`).join('\n')}`,
      path,
      issues,
    );
  }
}

/**
 * Reads a resolution, and refuses it whole unless it is well formed (see
 * `assertValidResolution`): a field the engine ignores, or a locator that
 * matches every node, would replay green without proving anything.
 */
export function parseResolution(raw: string, path = '<inline>'): Resolution {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unreadable JSON';
    throw new ResolutionError(`${reason} — ${FIX}`, path, [reason]);
  }

  assertValidResolution(doc, path);

  // A missing field is 1: files written before the field existed must load
  // as they are. The literal is deliberate — `RESOLUTION_VERSION` would pass
  // every old file off as the current format, so the mechanism would fall
  // silent on the very day the format changes, the only day it matters. A
  // format newer than this QAI is refused by `documentIssue`.
  const version = (doc['version'] as number | undefined) ?? 1;
  // Optional, and never refused for being newer: it changes the meaning of
  // no field. A file observed more recently than this engine is only
  // reported, by the check.
  const observation = doc['observation'] as number | undefined;

  const resolution: Resolution = {
    version,
    scenario: doc['scenario'] as string,
    platform: doc['platform'] as Resolution['platform'],
    recordedAt: doc['recordedAt'] as string,
    // Validated entry by entry above; `__proto__` is refused there, so a
    // plain object holds every step id as an own key.
    steps: { ...(doc['steps'] as Record<string, StepResolution>) },
  };
  if (observation !== undefined) resolution.observation = observation;
  if (typeof doc['appVersion'] === 'string') resolution.appVersion = doc['appVersion'];
  return resolution;
}

export async function loadResolution(path: string): Promise<Resolution> {
  return parseResolution(await readFile(path, 'utf8'), path);
}
