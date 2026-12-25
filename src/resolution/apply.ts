import type { AppliedHeal } from '../engine/run.ts';
import type { SuiteEntry, SuiteItem } from '../engine/suite.ts';
import type { Resolution, StepResolution } from './types.ts';
import { withTarget } from './types.ts';

/**
 * Réinjecte les réparations d'un run dans le fichier de résolution.
 *
 * C'est ce qui transforme une réparation en **diff relu en revue** plutôt qu'en
 * ajustement invisible côté serveur : le développeur voit exactement ce que
 * l'agent a changé, avec la raison, et l'accepte en fusionnant.
 *
 * It applies whatever repairs it is given, and does not look at how the
 * journey ended: apply it only to the repairs of a report whose status is
 * `healed`. `qai run --heal` writes nothing for a journey that failed (see
 * `repairsToWrite`): a repair is proven by the journey going green again
 * with it, and a red journey proves nothing about the ones it made.
 */
export function applyHeals(
  resolution: Resolution,
  heals: readonly AppliedHeal[],
  at: string = new Date().toISOString(),
): Resolution {
  if (heals.length === 0) return resolution;

  const steps: Record<string, StepResolution> = { ...resolution.steps };

  for (const heal of heals) {
    const step = steps[heal.stepId];
    if (step === undefined) continue;

    const actions = [...step.actions];
    const action = actions[heal.actionIndex];
    if (action === undefined) continue;
    actions[heal.actionIndex] = withTarget(action, heal.target);

    const previous = step.healNote;
    const note = heal.degraded
      ? `${heal.note} (semantic targeting lost: only the technical fallback works)`
      : heal.note;

    steps[heal.stepId] = {
      ...step,
      actions,
      healedAt: at,
      healNote: previous === undefined || previous === '' ? note : `${previous} ; ${note}`,
    };
  }

  return { ...resolution, steps };
}

/** One resolution file to rewrite after a run, and the observation to write it under. */
export interface RepairWrite {
  path: string;
  resolution: Resolution;
  /** `null` writes none: see `serializeResolutionUnder`. */
  observation: number | null;
}

/**
 * Which resolution files a run's repairs rewrite, and with what.
 *
 * The single place where that is decided. It reads no file and writes none:
 * the caller saves each write.
 *
 * Only a journey that ends `healed` is written. Writing the repaired
 * resolution is what turns a repair into a diff read in review rather than an
 * invisible adjustment, and a repair earns that diff by the journey going
 * green again with it. A journey that ends `failed` writes nothing, whatever
 * it repaired: the step that was repaired may be the one that then failed its
 * own check, on an element the repair chose, or a later step failed and the
 * file would be versioned from a red run. Its file stays as it was, the
 * repair is in the report, and the next run tries it again. Such an entry is
 * not `skipped` either: there is nothing it should have written.
 *
 * A consequence to keep in mind before changing the rule: a journey that
 * cannot make all its repairs in one run (more than its heal budget, or than
 * the spend cap allows) ends failed in every run and never writes any. It is
 * regenerated, not repaired over several runs.
 *
 * A repair is applied to the resolution of the journey that was repaired,
 * never to another one's. An entry is paired with its item by position
 * (`runSuite` keeps the order of its items), not by scenario id: two journeys
 * can carry the same id in two directories, and looking the item up by id
 * rewrote the second one's file from the first one's resolution. A healed
 * entry that does not line up with its item, by resolution path and by
 * scenario id, writes nothing: its path is returned in `skipped`, for the
 * caller to report. An entry without repairs has nothing to write and is
 * never skipped, lined up or not.
 *
 * The observation is decided here too, write by write. The rule today: every
 * write carries this engine's observation, since a file is only written when
 * every step went green again under it. A step still red, or never replayed,
 * never loses the stale-observation warning that may explain why it is red,
 * because its file is not written at all.
 */
export function repairsToWrite(
  items: readonly SuiteItem[],
  entries: readonly SuiteEntry[],
  engineObservation: number,
  at: string = new Date().toISOString(),
): { writes: RepairWrite[]; skipped: string[] } {
  const writes: RepairWrite[] = [];
  const skipped: string[] = [];

  entries.forEach((entry, index) => {
    const heals = entry.report?.heals ?? [];
    if (heals.length === 0) return;
    if (entry.report?.status !== 'healed') return;

    const item = items[index];
    if (
      item === undefined ||
      item.resolutionPath !== entry.resolutionPath ||
      item.scenario.id !== entry.scenarioId
    ) {
      skipped.push(entry.resolutionPath);
      return;
    }

    writes.push({
      path: entry.resolutionPath,
      resolution: applyHeals(item.resolution, heals, at),
      observation: engineObservation,
    });
  });

  return { writes, skipped };
}
