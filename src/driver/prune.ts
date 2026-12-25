import type { Driver, Role, UINode } from './types.ts';

/** Même ensemble que les deux pilotes intégrés : ce qu'un geste peut viser. */
export const INTERACTIVE_ROLES: ReadonlySet<Role> = new Set<Role>([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'tab',
  'menuitem',
]);

/**
 * L'arbre élagué qu'`observe({ interactiveOnly: true })` rend, tiré de l'arbre
 * complet du même instantané.
 *
 * Les deux pilotes intégrés (`collectTree` sur le web, `readScreen` sur iOS)
 * élaguent par les mêmes règles, appliquées à des nœuds déjà construits et dont
 * aucun champ ne dépend du mode : une feuille non rendue tombe, un emballage sans
 * nom, non interactif et à enfant unique s'efface devant cet enfant et lui lègue
 * son identifiant de test, un nœud sans enfant, sans nom ni rôle interactif tombe
 * (un `group` nommé aussi) ; l'ancre d'une zone non observée (`unobserved`) est
 * toujours gardée, jamais aplatie. Les identifiants sont attribués à chaque élément
 * parcouru, élagué ou non : un même élément porte le même sur les deux arbres. Les
 * rejouer ici sur l'arbre complet rend donc exactement l'arbre élagué du même
 * instant, ce que des tests vérifient sur chaque page de démonstration et chaque
 * source iOS d'exemple. Une règle changée d'un côté sans l'autre les casse.
 *
 * Pure : l'arbre reçu n'est jamais modifié.
 */
export function pruneInteractive(root: UINode): UINode {
  return { ...root, children: prunedChildren(root) };
}

function prunedChildren(node: UINode): UINode[] {
  const out: UINode[] = [];
  for (const child of node.children) {
    const kept = pruned(child);
    if (kept !== null) out.push(kept);
  }
  return out;
}

function pruned(node: UINode): UINode | null {
  const children = prunedChildren(node);
  // The anchor of an unobserved zone is never pruned nor flattened: it is what
  // tells the model, and `absent`, that something here is not read.
  const zone = node.unobserved !== undefined;
  if (!node.state.visible && children.length === 0 && !zone) return null;

  const only = children[0];
  if (only !== undefined && children.length === 1 && node.name === '' && !INTERACTIVE_ROLES.has(node.role) && !zone) {
    return node.testId !== undefined && only.testId === undefined ? { ...only, testId: node.testId } : only;
  }

  if (zone || INTERACTIVE_ROLES.has(node.role) || children.length > 0 || (node.name.length > 0 && node.role !== 'group')) {
    return { ...node, children };
  }
  return null;
}

/**
 * Does this node show something: would it, or anything under it, be left in
 * the tree `pruneInteractive` renders?
 *
 * The same conditions as `pruned`, read without building the tree: the anchor
 * of an unobserved zone always stays; a node stays when anything under it
 * does (a single-child wrapper is flattened into that child, which stays);
 * a leaf stays when it is visible and is a control or carries a name, a named
 * `group` excepted. One condition is added, which only widens the answer: a
 * visible node that carries a value shows that value, name or not.
 *
 * So every node of the pruned tree is perceptible on the full one, under the
 * same id (the root aside: it is kept whatever it shows). A count judged with
 * this rule on the tree shown to the model holds on the full tree of the same
 * screen; tests check it on every page and source the pruning itself is
 * checked on. A pruning rule changed without this one breaks them.
 *
 * `seen` memoises across calls on nodes of one snapshot: matches nest.
 */
export function perceptible(node: UINode, seen: Map<UINode, boolean> = new Map()): boolean {
  const known = seen.get(node);
  if (known !== undefined) return known;
  const shows =
    node.unobserved !== undefined ||
    (node.state.visible &&
      (INTERACTIVE_ROLES.has(node.role) ||
        (node.name.length > 0 && node.role !== 'group') ||
        (node.value !== undefined && node.value.trim() !== ''))) ||
    node.children.some((child) => perceptible(child, seen));
  seen.set(node, shows);
  return shows;
}

/** Les `observe` dont l'arbre élagué est `pruneInteractive` de leur arbre complet. */
const DERIVABLE = new WeakSet<object>();

/**
 * Déclare qu'un `observe` élague par les règles de `pruneInteractive`.
 *
 * Réservé aux pilotes intégrés, dont l'équivalence est prouvée par les tests. Un
 * pilote tiers implémente le contrat publié, qui ne dit rien de son élagage : la
 * génération le lit comme en 0.5.0, élagué seulement.
 */
export function prunesLikeBuiltIns(observe: Driver['observe']): void {
  DERIVABLE.add(observe);
}

/**
 * Vrai si une seule lecture, complète, suffit à donner les deux arbres.
 *
 * La méthode elle-même est comparée, pas la classe : une sous-classe qui
 * redéfinit `observe` n'élague peut-être plus de la même façon.
 */
export function derivesPruned(driver: Driver): boolean {
  return DERIVABLE.has(driver.observe);
}
