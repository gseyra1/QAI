import type { Locator, UINode } from '../driver/types.ts';

/**
 * Appariement d'un locator contre un arbre observé.
 *
 * Cette fonction est pure et vit dans le moteur, pas dans les drivers : c'est
 * ce qui garantit que « le panier contient X » veut dire exactement la même
 * chose sur le web et sur mobile. Déléguée aux drivers, la sémantique
 * divergerait sans que personne ne s'en aperçoive.
 */
export function matchNodes(root: UINode, locator: Locator): UINode[] {
  const pool =
    locator.within !== undefined
      ? dedupe(matchNodes(root, locator.within).flatMap(strictDescendants))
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
