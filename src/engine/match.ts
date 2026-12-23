import type { Locator, UINode } from '../driver/types.ts';
import { anchoredLocator, layoutLocator, LOCATOR_KEYS, nonEmptyName, ROOT_ROLE } from '../resolution/validate.ts';

/**
 * Appariement d'un locator contre un arbre observé.
 *
 * Cette fonction est pure et vit dans le moteur, pas dans les drivers : c'est
 * ce qui garantit que « le panier contient X » veut dire exactement la même
 * chose sur le web et sur mobile. Déléguée aux drivers, la sémantique
 * divergerait sans que personne ne s'en aperçoive.
 */
export function matchNodes(root: UINode, locator: Locator): UINode[] {
  refuseUnreadable(locator);
  return matchChain(root, locator);
}

/**
 * A locator this engine cannot read raises, it never matches.
 *
 * Matching nothing is not safe either: `absent` would pass. Ignoring an
 * unknown key would widen the match to every node, and a locator without a
 * role or a non-empty name anywhere in its chain matches the root. The loader
 * refuses both shapes; this is the net for a resolution built in code.
 */
function refuseUnreadable(locator: Locator): void {
  for (let level: Locator | undefined = locator; level !== undefined; level = level.within) {
    const extra = Object.keys(level).find((key) => !LOCATOR_KEYS.includes(key));
    if (extra !== undefined) {
      throw new Error(`locator has an unknown key "${extra}" (a locator only takes ${LOCATOR_KEYS.join(', ')})`);
    }
  }
  if (!anchoredLocator(locator)) {
    throw new Error('locator has neither a role nor a non-empty name: it would match the whole screen');
  }
}

/**
 * What a check or a capture reads must not be the root wrapper of the screen
 * — the page's `<body>` group, or the iOS app node —, present on any screen:
 * `visible` and `countAtLeast 1` would hold whatever the screen shows.
 *
 * A name does not exempt that wrapper: the iOS app node is named after the
 * app, the same on every screen. A root of another role is a `<body>` that
 * holds only text (`res.status(403).send('Forbidden')`): it is the content
 * itself, and a locator that names it reads that content, so it is spared; an
 * unnamed one (`{ "role": "text" }`) matches whatever text such a page shows,
 * and raises.
 *
 * Raises rather than dropping the root, which would make `absent` pass. Not
 * part of `matchNodes`: a driver counts candidates before applying `nth`, and
 * a gesture's target is resolved by the driver. The loader refuses the shapes
 * that reach the root by construction (`rootLocator`, `layoutLocator`); this
 * is the net for the others, and for a resolution built in code.
 */
export function refuseRootMatch(root: UINode, matched: readonly UINode[], locator: Locator, presence = false): void {
  if (presence) refuseLayoutUnderRoot(root, locator);
  if (!matched.includes(root)) return;
  // The root is matched only by a locator without `within`: its own name is the one that counts.
  if (root.role !== ROOT_ROLE && nonEmptyName(locator.name)) return;
  throw new Error(`locator matches the root of the screen — the page or the app itself —, so nothing it checks can fail: ${ROOT_FIX}`);
}

const ROOT_FIX =
  'target the element that shows what the step states, by its role and its visible name (for a capture, the fixed part of its name with { "contains": … }, never the value it reads)';

/**
 * For a presence check or a capture (`presence`): a `within` container that
 * is the root wrapper adds nothing, the whole screen is under it. Once it is
 * dropped, a chain of unnamed groups only (`layoutLocator`) designates a
 * layout wrapper — `{ "role": "group", "within": { "name": "<App>" } }` is the
 * iOS window, on every screen. The loader cannot know the app's name, so the
 * net is here.
 */
function refuseLayoutUnderRoot(root: UINode, locator: Locator): void {
  if (locator.within === undefined || root.role !== ROOT_ROLE) return;
  let outer: Locator = locator;
  while (outer.within !== undefined) outer = outer.within;
  if (!matchChain(root, outer).includes(root)) return;
  if (layoutLocator(withoutOuter(locator))) {
    throw new Error(`locator designates only a layout wrapper under the root of the screen — present on almost any screen, an error page included —, so it proves nothing about the step: ${ROOT_FIX}`);
  }
}

/** The locator without its outermost `within` level. */
function withoutOuter(locator: Locator): Locator {
  const { within, ...own } = locator;
  return within === undefined || within.within === undefined ? own : { ...own, within: withoutOuter(within) };
}

function matchChain(root: UINode, locator: Locator): UINode[] {
  const pool =
    locator.within !== undefined
      ? dedupe(matchChain(root, locator.within).flatMap(strictDescendants))
      : subtree(root);

  // The root is in any tree, zones or not.
  const marks = markOnlyNodes(root);
  const matched = pool.filter((node) => (node === root || !marks.has(node)) && matchesLocally(node, locator));

  if (locator.nth !== undefined) {
    const picked = matched[locator.nth];
    return picked === undefined ? [] : [picked];
  }
  return matched;
}

export function matchOne(root: UINode, locator: Locator): UINode | null {
  const matched = matchNodes(root, locator);
  return matched.length === 1 ? (matched[0] as UINode) : null;
}

/**
 * A node kept only to mark an unobserved zone: an anchor that is neither
 * visible nor a parent (a `display:contents` shadow host, say), or an
 * invisible node whose every child is kept only for a mark (the wrapper an
 * anchor keeps in the tree). Neither would be in a tree read without zones,
 * where an invisible leaf is dropped. No check, capture or container matches
 * it, so a tree read with zones matches what one read without zones does.
 */
export function marksOnly(node: UINode): boolean {
  if (node.state.visible) return false;
  return node.children.length === 0 ? node.unobserved !== undefined : node.children.every(marksOnly);
}

/** Every node of `root` that `marksOnly` holds for, in one walk. */
function markOnlyNodes(root: UINode): Set<UINode> {
  const found = new Set<UINode>();
  const visit = (node: UINode): boolean => {
    let all = true;
    for (const child of node.children) if (!visit(child)) all = false;
    const only = !node.state.visible && (node.children.length === 0 ? node.unobserved !== undefined : all);
    if (only) found.add(node);
    return only;
  };
  visit(root);
  return found;
}

function matchesLocally(node: UINode, locator: Locator): boolean {
  if (locator.role !== undefined && node.role !== locator.role) return false;
  if (locator.name === undefined) return true;
  if (typeof locator.name === 'string') return node.name === locator.name;
  return node.name.includes(locator.name.contains);
}

function subtree(node: UINode): UINode[] {
  const out: UINode[] = [node];
  for (const child of node.children) out.push(...subtree(child));
  return out;
}

function strictDescendants(node: UINode): UINode[] {
  return node.children.flatMap(subtree);
}

function dedupe(nodes: UINode[]): UINode[] {
  const seen = new Set<string>();
  const out: UINode[] = [];
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    out.push(node);
  }
  return out;
}
