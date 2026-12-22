import type { UINode } from '../driver/types.ts';

/**
 * Rend un arbre observé sous forme de texte indenté, à destination du modèle.
 *
 * Le JSON est le mauvais format ici : accolades, guillemets et noms de champs
 * répétés à chaque nœud représentent l'essentiel des octets sans porter
 * d'information. Or l'arbre est ce qu'on paie à chaque appel : sa densité est
 * un choix d'architecture, pas de confort.
 *
 * Le format restitue exactement ce dont un locator a besoin : rôle, nom
 * accessible, imbrication. Rien d'autre.
 *
 * An unobserved zone (`UINode.unobserved`) is marked `[unobserved]` on its
 * anchor, shown even when the anchor has no box of its own, and one last line
 * counts the zones, says how to scope an `absent` check away from them, and
 * lists those of the screen as a whole (`unobserved`, from
 * `UISnapshot.unobserved`), which no scope avoids. A tree without zones renders as before, byte
 * for byte.
 */
export function renderTree(root: UINode, unobserved: readonly string[] = []): string {
  const lines: string[] = [];
  const marked = walk(root, 0, lines);
  if (marked > 0 || unobserved.length > 0) {
    const parts: string[] = [];
    if (marked > 0) {
      parts.push(
        `${marked} unobserved zone(s): their content is not in this tree, so an absent check cannot be proven over one: ` +
          'scope it with within to a container holding no [unobserved] node',
      );
    }
    if (unobserved.length > 0) {
      parts.push(`${marked > 0 ? 'not observed either' : 'not observed'}, whatever the scope: ${unobserved.join('; ')}`);
    }
    lines.push(`(${parts.join('; ')})`);
  }
  return lines.join('\n');
}

const STATE_MARKS: ReadonlyArray<[keyof UINode['state'], string]> = [
  ['disabled', 'disabled'],
  ['checked', 'checked'],
  ['selected', 'selected'],
  ['expanded', 'expanded'],
  ['focused', 'focused'],
];

function line(node: UINode): string {
  const parts: string[] = [node.role];
  if (node.name !== '') parts.push(`"${node.name}"`);
  if (node.value !== undefined && node.value !== '') parts.push(`= "${node.value}"`);

  const marks = STATE_MARKS.filter(([key]) => node.state[key] === true).map(([, label]) => label);
  if (node.unobserved !== undefined) marks.push('unobserved');
  if (marks.length > 0) parts.push(`[${marks.join(' ')}]`);
  if (node.testId !== undefined) parts.push(`#${node.testId}`);
  return parts.join(' ');
}

/** Renders the visible nodes, and the zone anchors; returns how many anchors it rendered. */
function walk(node: UINode, depth: number, lines: string[]): number {
  if (!node.state.visible && node.unobserved === undefined) return 0;

  lines.push(`${'  '.repeat(depth)}${line(node)}`);
  let marked = node.unobserved !== undefined ? 1 : 0;
  for (const child of node.children) marked += walk(child, depth + 1, lines);
  return marked;
}

function pathTo(from: UINode, node: UINode): UINode[] | null {
  if (from === node) return [];
  for (const child of from.children) {
    const below = pathTo(child, node);
    if (below !== null) return [from, ...below];
  }
  return null;
}

/**
 * Un élément et ses conteneurs nommés, du plus proche au plus lointain, pris
 * dans l'arbre donné et tels que `renderTree` les montre : `text "0"` n'apprend
 * rien, « dans le lien Panier 0 » dit que ce n'est pas un prix.
 */
export function renderAt(root: UINode, node: UINode): string {
  const named = (pathTo(root, node) ?? []).filter((parent) => parent.name !== '' && parent.state.visible).reverse();
  return [line(node), ...named.map((parent) => `inside ${line(parent)}`)].join(', ');
}
