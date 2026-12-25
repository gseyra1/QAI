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
 * A repair is applied to the resolution of the journey that was repaired,
 * never to another one's. An entry is paired with its item by position
 * (`runSuite` keeps the order of its items), not by scenario id: two journeys
 * can carry the same id in two directories, and looking the item up by id
 * rewrote the second one's file from the first one's resolution. An entry
 * with repairs that does not line up with its item, by resolution path and by
 * scenario id, writes nothing: its path is returned in `skipped`, for the
 * caller to report. An entry without repairs has nothing to write and is
 * never skipped, lined up or not.
 *
 * Writing the repaired resolution is what turns a repair into a diff read in
 * review rather than an invisible adjustment. It carries this engine's
 * observation only when every step went green again under it (`healed`):
 * otherwise a step still red, or never replayed, would lose, unreviewed, the
 * stale-observation warning that may explain why it is red. It then keeps the
 * observation of its own file, or none.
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
      observation:
        entry.report?.status === 'healed' ? engineObservation : (item.resolution.observation ?? null),
    });
  });

  return { writes, skipped };
}
