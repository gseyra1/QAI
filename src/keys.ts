/**
 * Unknown keys, for every loader that reads a document a person wrote.
 *
 * A key the loader does not know is almost always a typo on one it does, and
 * ignoring it leaves the setting the author believed in switched off. Naming
 * the key is half of the message; naming the one that was probably meant is
 * what gets it fixed without opening the documentation.
 */

/** A suggestion further than this is a guess, not a correction. */
const NEAR = 3;

/** Edit distance (insertions, deletions, substitutions). */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] as number;
}

/**
 * The allowed key closest to `key`, when one is under three edits away.
 *
 * The key is lowered before comparing and the candidates are not: allowed
 * keys are camelCase, so `baseURL` stays one edit from `baseUrl` while
 * `BASEURL` does too. On a tie, the first allowed key wins.
 */
export function nearestKey(key: string, allowed: readonly string[]): string | undefined {
  const lowered = key.toLowerCase();
  let near: string | undefined;
  let best = NEAR;
  for (const candidate of allowed) {
    const d = distance(lowered, candidate);
    if (d < best) {
      best = d;
      near = candidate;
    }
  }
  return near;
}

/**
 * The first key of `value` that is not allowed, with its nearest allowed key
 * when there is one. `null` when every key is known.
 *
 * Membership is tested on the list itself, never on an object: `constructor`
 * or `__proto__` in a document is an unknown key like any other.
 */
export function unknownKey(
  value: Record<string, unknown>,
  allowed: readonly string[],
): { key: string; near?: string } | null {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    const near = nearestKey(key, allowed);
    return near === undefined ? { key } : { key, near };
  }
  return null;
}
