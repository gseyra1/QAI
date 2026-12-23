import type { Role, UINode } from '../types.ts';

/**
 * Le corps de `observe()` côté web, destiné à être sérialisé et exécuté dans la
 * page. Il ne peut donc rien capturer de sa portée extérieure : tout ce dont il
 * a besoin passe par son argument.
 *
 * Il est isolé dans son propre module pour être sérialisé tel quel. Ses
 * règles de visibilité se vérifient sur Chromium — voir visibility.test.ts :
 * ce sont les boîtes du navigateur qui les départagent.
 */
export function collectTree(
  root: Element,
  options: {
    interactiveOnly: boolean;
    maxDepth?: number;
    /**
     * Les hôtes de racine shadow fermée, que Chromium seul connaît. Absent :
     * tout élément qui peut en porter une est tenu pour hôte.
     */
    closed?: { has(el: Element): boolean };
    /** Passé à vrai dès qu'un verdict de l'arbre diffère de celui de 0.5.0. */
    report?: { changed: boolean };
    /**
     * La cible d'un geste (`resolve`), jugée comme Playwright agit : il la
     * survole d'abord, ce qui peut lever l'opacité d'un ancêtre par un script,
     * et n'agit que sur une boîte ou à travers `display:contents`. Le jugement
     * de 0.5.0 sous un ancêtre transparent, et rien n'est montré par un
     * descendant ailleurs.
     */
    action?: boolean;
    /**
     * Mark the anchors of unobserved zones (`UINode.unobserved`): a host whose
     * open shadow root holds content of its own, a host listed in `closed`, a
     * frame owner. Without it, no node carries the field: the tree is exactly
     * the one read without zones.
     */
    zones?: boolean;
  },
): UINode {
  const INTERACTIVE: ReadonlySet<Role> = new Set<Role>([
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

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE']);

  /** Rôles dont accname autorise le nom déduit du contenu textuel. */
  const NAME_FROM_CONTENT: ReadonlySet<Role> = new Set<Role>([
    'button',
    'link',
    'heading',
    'text',
    'cell',
    'listitem',
    'menuitem',
    'tab',
    'checkbox',
    'radio',
    'switch',
    'alert',
  ]);

  let counter = 0;

  function inputRole(el: HTMLInputElement): Role {
    switch (el.type) {
      case 'button':
      case 'submit':
      case 'reset':
      case 'image':
        return 'button';
      case 'search':
        return 'searchbox';
      case 'checkbox':
        return 'checkbox';
      case 'radio':
        return 'radio';
      case 'range':
        return 'slider';
      case 'hidden':
        return 'unknown';
      default:
        return 'textbox';
    }
  }

  function implicitRole(el: Element): Role {
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : 'group';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'INPUT') return inputRole(el as HTMLInputElement);
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'IMG') return 'image';
    if (tag === 'UL' || tag === 'OL') return 'list';
    if (tag === 'LI') return 'listitem';
    if (tag === 'TABLE') return 'table';
    if (tag === 'TR') return 'row';
    if (tag === 'TD' || tag === 'TH') return 'cell';
    if (tag === 'DIALOG') return 'dialog';
    if (tag === 'PROGRESS') return 'progressbar';
    if (tag === 'NAV' || tag === 'MENU') return 'menu';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'P' || tag === 'SPAN' || tag === 'LABEL' || tag === 'STRONG' || tag === 'EM') {
      return 'text';
    }

    /**
     * Un conteneur générique qui ne contient QUE du texte est une feuille de
     * texte, pas un groupe.
     *
     * Sans cette règle, tout texte écrit dans un `div` est invisible :
     * `group` n'est pas un rôle dont accname déduit le nom, donc le nœud sort
     * de l'observation avec un nom vide et le texte disparaît de l'arbre. Or
     * c'est le rendu par défaut d'à peu près toutes les bibliothèques de
     * composants — antd y met ses messages de validation de formulaire, ce
     * qui rend « le formulaire refuse une saisie vide » inexprimable.
     *
     * La règle est délibérément étroite : uniquement une feuille (aucun enfant
     * élément), et uniquement sans nom déclaré. Un `div` portant `aria-label`
     * ou un `role` explicite garde son rôle, donc aucun ciblage existant ne
     * change de sens.
     */
    if (
      el.children.length === 0 &&
      !el.hasAttribute('aria-label') &&
      !el.hasAttribute('aria-labelledby') &&
      (el.textContent ?? '').trim() !== ''
    ) {
      return 'text';
    }

    return 'group';
  }

  const EXPLICIT: ReadonlySet<string> = new Set<Role>([
    'button', 'link', 'text', 'heading', 'image', 'textbox', 'searchbox', 'combobox',
    'checkbox', 'radio', 'switch', 'slider', 'list', 'listitem', 'table', 'row',
    'cell', 'tab', 'tablist', 'dialog', 'menu', 'menuitem', 'progressbar', 'alert',
    'group',
  ]);

  function roleOf(el: Element): Role {
    const declared = el.getAttribute('role');
    if (declared) {
      const first = declared.trim().split(/\s+/)[0];
      if (first !== undefined && EXPLICIT.has(first)) return first as Role;
      if (first === 'gridcell') return 'cell';
      if (first === 'option') return 'listitem';
    }
    return implicitRole(el);
  }

  function collapse(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
  }

  function ownText(el: Element): string {
    return collapse(el.textContent ?? '');
  }

  /**
   * Nom déduit du contenu, en suivant accname plutôt que le texte brut.
   *
   * `textContent` ne voit que les nœuds de texte. Or un descendant peut porter
   * son nom ailleurs — une icône est typiquement
   * `<span role="img" aria-label="team">` sans le moindre texte. La
   * spécification, elle, fait contribuer à chaque descendant son propre nom
   * accessible : le navigateur lit donc « team Élèves » là où `textContent` ne
   * rend que « Élèves ».
   *
   * L'écart n'est pas bénin. C'est cet arbre qu'on montre au modèle à la
   * génération, tandis que la VÉRIFICATION passe par le calcul du navigateur :
   * les deux doivent nommer les éléments de la même façon. Sinon le modèle
   * recopie fidèlement un nom que la vérification rejettera toujours, et
   * `resolve` ne peut converger sur aucune cible porteuse d'icône.
   */
  function contentName(el: Element): string {
    let out = '';

    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) {
        out += child.textContent ?? '';
        continue;
      }
      if (child.nodeType !== 1) continue;

      const element = child as Element;
      // `aria-hidden` et `visibility:hidden` sont exclus SANS espace : le
      // navigateur colle les textes voisins (« SaveDraft »).
      if (element.getAttribute('aria-hidden') === 'true') continue;

      /**
       * `<br>` est un saut de ligne : accname le compte comme une espace, et
       * le navigateur aussi. L'ignorer collait « ligne1ligne2 » là où la
       * vérification lit « ligne1 ligne2 ».
       */
      if (element.tagName === 'BR') {
        out += ' ';
        continue;
      }

      const style = element.ownerDocument.defaultView?.getComputedStyle(element);

      /**
       * `display:none` retire l'élément du flux : le navigateur traite le trou
       * comme une espace (« Save<span style=display:none>x</span>Draft » →
       * « Save Draft »), alors que `visibility:hidden` colle les voisins
       * (« SaveDraft »). Reproduire exactement ces deux comportements est ce
       * qui rend le nom observé résoluble par `getByRole` — un espace en trop
       * ou en moins, et la cible devient introuvable. Les bords sont ensuite
       * rognés par `collapse`.
       */
      if (style?.display === 'none') {
        out += ' ';
        continue;
      }
      if (style?.visibility === 'hidden') continue;

      const part = contributionOf(element);
      if (part === '') continue;

      /**
       * Le séparateur dépend du rendu, il n'est pas systématique.
       *
       * accname n'insère un espace qu'autour d'un descendant qui n'est pas en
       * ligne — c'est ce que fait le navigateur, donc ce que voit la
       * vérification. Joindre inconditionnellement produirait « Envo yer »
       * pour `<button>Envo<b>yer</b></button>` : un nom que Playwright ne
       * calculera jamais, donc une cible que `resolve` ne pourra pas viser.
       */
      out += style?.display === 'inline' ? part : ` ${part} `;
    }

    return collapse(out);
  }

  /** Ce qu'un descendant apporte au nom de son parent, selon accname. */
  function contributionOf(el: Element): string {
    const label = el.getAttribute('aria-label');
    if (label) return label;

    if (el instanceof HTMLImageElement) {
      // `alt=""` est une image décorative : elle n'apporte rien, et ce n'est
      // pas la même chose qu'une image sans `alt` du tout.
      const alt = el.getAttribute('alt');
      if (alt !== null) return alt;
    }

    const content = contentName(el);
    if (content !== '') return content;

    // Dernier recours de la spécification : `title`. Une icône sans texte —
    // `<i title="Fermer"></i>` — apporte « Fermer » au nom de son bouton, que
    // le navigateur calcule (« FermerLabel ») et que la vérification cherchera.
    // L'ignorer produisait « Label », un nom que `getByRole` ne trouve jamais.
    return el.getAttribute('title') ?? '';
  }

  /**
   * Approximation pragmatique de la spécification accname : elle couvre les cas
   * qui comptent en pratique sans réimplémenter l'algorithme complet. Playwright
   * applique la vraie spécification côté résolution, donc un écart ici ne peut
   * produire qu'un candidat manqué à l'observation, jamais une action erronée.
   */
  function accessibleName(el: Element): string {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id))
        .filter((n): n is HTMLElement => n !== null)
        .map((n) => ownText(n));
      if (parts.length > 0) return collapse(parts.join(' '));
    }

    const label = el.getAttribute('aria-label');
    if (label) return collapse(label);

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el.labels && el.labels.length > 0) {
        const text = Array.from(el.labels).map((l) => ownText(l)).join(' ');
        if (text) return collapse(text);
      }
      if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
        if (el.value) return collapse(el.value);
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return collapse(placeholder);
    }

    if (el instanceof HTMLImageElement) {
      const alt = el.getAttribute('alt');
      if (alt !== null) return collapse(alt);
    }

    const title = el.getAttribute('title');
    if (title) return collapse(title);

    // Le nom déduit du contenu ne vaut que pour les rôles qu'accname désigne.
    // Un conteneur générique n'a pas de nom : lui attribuer le texte de ses
    // descendants dupliquait ce texte à chaque niveau d'emballage — arbre
    // gonflé, et un `div` capable de satisfaire par erreur une assertion
    // portant sur son contenu.
    if (!NAME_FROM_CONTENT.has(roleOf(el))) return '';

    const text = contentName(el);
    return text.length <= 120 ? text : '';
  }

  function valueOf(el: Element): string | undefined {
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') return undefined;
      // Jamais la valeur d'un mot de passe : le snapshot part vers le modèle
      // branché par le client, un secret saisi ne doit pas quitter la page.
      if (el.type === 'password') return undefined;
      return el.value;
    }
    if (el instanceof HTMLTextAreaElement) return el.value;
    if (el instanceof HTMLSelectElement) return el.value;
    const now = el.getAttribute('aria-valuenow');
    return now ?? undefined;
  }

  /**
   * Visibilité prudente : le jugement de 0.5.0, que des règles nouvelles ne
   * changent que là où elles sont sûres.
   *
   * 0.5.0 jugeait chaque élément sur sa seule boîte (`legacy`). Une boîte vide
   * ne dit pourtant rien à elle seule : un `display:contents` ou un conteneur
   * de flottants mesure 0 et montre ses enfants, un accordéon replié mesure 0
   * et les cache, et les enfants gardent leur boîte dans les deux cas. Trois
   * règles corrigent ce jugement, chacune seulement quand le chemin entre
   * l'élément et ce qui le décide est SIMPLE (`kindOf`, une liste blanche) :
   * hors de ces chemins, l'élément garde le jugement de 0.5.0. Imiter le rendu
   * de Chromium sur toute la CSS ne converge pas ; une liste blanche, si.
   *
   * - Caché par une boîte vide qui rogne sur son axe nul (`CLIPPER`), si tout
   *   le chemin jusqu'à elle est simple : rien n'y est positionné hors du flux,
   *   transformé, filtré, contenu, masqué, en SVG ou dans la top layer, donc
   *   rien ne peut s'en échapper, et le rognage est total. Pas tant qu'elle
   *   ou son parent s'anime : sa taille peut encore changer.
   * - Caché par sa propre opacité nulle, ou celle d'un ancêtre au repos dans
   *   la fenêtre (`atRest`), sauf si un élément de la top layer s'intercale ;
   *   caché quand Chromium dit le contenu sauté (`checkVisibility()` :
   *   `content-visibility:hidden`, `<details>` fermé), à travers n'importe
   *   quel élément.
   * - Montré, alors que 0.5.0 le cachait, par un descendant qui peint selon
   *   les règles nouvelles, quand tout son chemin, de la racine à ce
   *   descendant, est simple : un `display:contents`, un conteneur de
   *   flottants, un `visibility:hidden` dont un enfant remet `visible`.
   *
   * La cible d'un geste (`options.action`) est jugée comme Playwright agit :
   * sans l'opacité d'un ancêtre, et montrée par un descendant seulement à
   * travers `display:contents`.
   *
   * Le chemin suit l'arbre aplati. L'enfant d'un hôte shadow (slotté, ou le
   * haut de la racine shadow) passe une frontière : ce que ses ancêtres
   * décident ne s'y applique plus, et rien ne s'y montre par lui. Seul
   * `checkVisibility()`, natif, la traverse. Une racine fermée ne se voit pas
   * de la page : le pilote demande à Chromium la liste de leurs hôtes
   * (`options.closed`). Sans elle, tout élément qui peut en porter une est
   * tenu pour hôte.
   */
  const doc = root.ownerDocument;
  const fullscreen = doc.fullscreenElement;
  const HTML_NS = 'http://www.w3.org/1999/xhtml';

  function styleOf(el: Element): CSSStyleDeclaration | null {
    return el.ownerDocument.defaultView?.getComputedStyle(el) ?? null;
  }

  function matches(el: Element, selector: string): boolean {
    try {
      return el.matches(selector);
    } catch {
      // Pseudo-classe inconnue du moteur : l'élément ne peut pas en relever.
      return false;
    }
  }

  /**
   * Un dialogue modal, un popover ouvert, un plein écran : peints hors de
   * l'arbre de leurs ancêtres. Pendant une transition de sortie, l'élément
   * quitte `:modal` et `:popover-open` mais reste dans la top layer, ce que
   * Chromium seul dit, par `overlay: auto`.
   */
  function inTopLayer(el: Element, style: CSSStyleDeclaration | null): boolean {
    if (el === fullscreen || style?.getPropertyValue('overlay') === 'auto') return true;
    if (el.tagName === 'DIALOG' && matches(el, ':modal')) return true;
    return el.hasAttribute('popover') && matches(el, ':popover-open');
  }

  /**
   * Les éléments dont Chromium place les enfants par une racine shadow d'agent
   * utilisateur : `::details-content`, `::picker(select)`… que l'auteur peut
   * positionner, transformer ou rendre transparents.
   */
  const UA_HOSTS = new Set(['DETAILS', 'SELECT', 'OPTGROUP', 'OPTION', 'MARQUEE', 'OBJECT', 'EMBED']);

  /** Ce qui peut porter une racine shadow, hors éléments personnalisés (DOM, « valid shadow host name »). */
  const ATTACHABLE = new Set([
    'article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'main', 'nav', 'p', 'section', 'span',
  ]);

  /**
   * Un hôte : ses enfants (slottés, ou le haut de sa racine shadow) sont peints
   * à travers un arbre que le parcours ne voit pas.
   */
  function hosts(el: Element): boolean {
    if (el.shadowRoot !== null || UA_HOSTS.has(el.tagName)) return true;
    if (options.closed !== undefined) return options.closed.has(el);
    return el.namespaceURI === HTML_NS && (el.localName.includes('-') || ATTACHABLE.has(el.localName));
  }

  const PLAIN = 0;
  const CLIPPER = 1;
  const OPAQUE = 2;
  type Kind = typeof PLAIN | typeof CLIPPER | typeof OPAQUE;

  /** Les affichages dont le débordement rogne à coup sûr. */
  const CLIPPING_DISPLAYS = new Set(['block', 'flow-root', 'list-item', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid']);

  /**
   * Un débordement qui rogne. La racine ne rogne jamais, son débordement est
   * celui de la fenêtre ; `body` non plus tant que la racine laisse le sien à
   * `visible` : il est alors reporté sur la fenêtre (le motif « modale
   * ouverte », `body { overflow:hidden }`).
   */
  function overflows(el: Element, value: string): boolean {
    if (value === 'visible') return false;
    const root = el.ownerDocument.documentElement;
    if (el === root) return false;
    if (el !== el.ownerDocument.body || root === null) return true;
    const up = styleOf(root);
    return up === null || up.overflowX !== 'visible' || up.overflowY !== 'visible';
  }

  /** Une propriété que ce moteur ne connaît pas se lit vide : elle ne peut rien y faire. */
  function unset(style: CSSStyleDeclaration, property: string): boolean {
    const value = style.getPropertyValue(property);
    return value === '' || value === 'none';
  }

  /**
   * Simple, qui rogne sur son axe nul, ou opaque — tout ce qui n'est pas sur la
   * liste blanche, ou n'est pas sûr. Un élément opaque ne décide rien, et rien
   * n'est décidé à travers lui par une règle qui demande un chemin simple. La
   * top layer, toujours positionnée, n'est jamais simple.
   */
  function kindOf(el: Element, style: CSSStyleDeclaration | null): Kind {
    if (style === null || el.namespaceURI !== HTML_NS) return OPAQUE;
    const position = style.position;
    if (position !== 'static' && (position !== 'relative' || style.display === 'contents')) return OPAQUE;
    const initial =
      style.transform === 'none' &&
      style.translate === 'none' &&
      style.rotate === 'none' &&
      style.scale === 'none' &&
      style.transformStyle === 'flat' &&
      style.perspective === 'none' &&
      style.filter === 'none' &&
      style.backdropFilter === 'none' &&
      style.contain === 'none' &&
      style.containerType === 'normal' &&
      style.willChange === 'auto' &&
      style.offsetPath === 'none' &&
      style.contentVisibility === 'visible' &&
      style.clipPath === 'none' &&
      style.maskImage === 'none' &&
      unset(style, '-webkit-mask-box-image-source') &&
      unset(style, 'overlay') &&
      style.zoom === '1';
    if (!initial) return OPAQUE;
    // Le rognage se fait au bord de la boîte de remplissage, bordures exclues.
    const clipsX = overflows(el, style.overflowX) && el.clientWidth === 0;
    const clipsY = overflows(el, style.overflowY) && el.clientHeight === 0;
    if (!clipsX && !clipsY) return PLAIN;
    // Une marge de rognage laisse peindre au-delà de la boîte ; la légende d'un
    // fieldset est peinte hors de son rognage.
    return CLIPPING_DISPLAYS.has(style.display) && style.overflowClipMargin === '0px' && el.tagName !== 'FIELDSET'
      ? CLIPPER
      : OPAQUE;
  }

  interface Judged {
    el: Element;
    /** Le parent dans l'arbre aplati, tel que le parcours l'a jugé. */
    up: Judged | null;
    /** Derrière une frontière : enfant d'un hôte. */
    fenced: boolean;
    /** Lu à la demande du premier enfant. */
    hosts?: boolean;
    style: CSSStyleDeclaration | null;
    rect: DOMRect;
    /** Le jugement de 0.5.0, inchangé : la boîte de l'élément et son propre style. */
    legacy: boolean;
    /** Caché, par une règle sûre. */
    hidden: boolean;
    /** Une opacité nulle sur une boîte HTML : rien n'est montré à travers elle, au repos ou non. */
    transparent: boolean;
    /** Ce que l'élément transmet à ses enfants : un rognage total au bout d'un chemin simple, une opacité nulle au repos. */
    clip: boolean;
    fade: boolean;
    kind?: Kind;
    plain?: boolean;
    view?: Region;
  }

  function kind(judged: Judged): Kind {
    judged.kind ??= kindOf(judged.el, judged.style);
    return judged.kind;
  }

  /**
   * Simple de la racine jusqu'à l'élément inclus, sans frontière ni élément
   * transparent : ce que demande la règle qui montre un emballage. Le rognage
   * lit `kind`, et cache encore sous un élément transparent.
   */
  function plainPath(judged: Judged): boolean {
    judged.plain ??=
      !judged.fenced && !judged.transparent && kind(judged) === PLAIN && (judged.up === null || plainPath(judged.up));
    return judged.plain;
  }

  /** Une part de la page, bornée ou non sur chaque axe. */
  interface Region {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }

  /** Ce qu'un défilement peut amener à l'écran : rien avant l'origine de la page. */
  const PAGE: Region = {
    left: -(doc.defaultView?.scrollX ?? 0),
    top: -(doc.defaultView?.scrollY ?? 0),
    right: Infinity,
    bottom: Infinity,
  };

  /**
   * Où les enfants d'un élément peuvent être peints : la page qu'un défilement
   * atteint, rognée par la boîte de remplissage de chaque ancêtre dont le
   * débordement n'est pas visible. Un contenu qu'une boîte pleine rogne
   * entièrement — décalé hors d'elle, ou défilé hors de vue —, ou posé avant
   * l'origine de la page, ne montre pas ses emballages. Exact sur un chemin
   * simple, sans transformation.
   */
  function viewOf(judged: Judged): Region {
    if (judged.view === undefined) {
      const { el, style, rect } = judged;
      const above = judged.up === null ? PAGE : viewOf(judged.up);
      const view = { ...above };
      if (style !== null && overflows(el, style.overflowX)) {
        view.left = Math.max(above.left, rect.left + el.clientLeft);
        view.right = Math.min(above.right, rect.left + el.clientLeft + el.clientWidth);
      }
      if (style !== null && overflows(el, style.overflowY)) {
        view.top = Math.max(above.top, rect.top + el.clientTop);
        view.bottom = Math.min(above.bottom, rect.top + el.clientTop + el.clientHeight);
      }
      judged.view = view;
    }
    return judged.view;
  }

  /** Une boîte peinte, en partie au moins, dans la région. */
  function within(box: DOMRect, region: Region): boolean {
    return (
      Math.min(box.right, region.right) > Math.max(box.left, region.left) &&
      Math.min(box.bottom, region.bottom) > Math.max(box.top, region.top)
    );
  }

  /** Une boîte tout entière dans la région. */
  function wholly(box: DOMRect, region: Region): boolean {
    return box.left >= region.left && box.top >= region.top && box.right <= region.right && box.bottom <= region.bottom;
  }

  /** Aucune animation ni transition propre en cours, en attente ou en pause. */
  function still(el: Element): boolean {
    return typeof el.getAnimations === 'function' && el.getAnimations().every((animation) => animation.playState === 'finished');
  }

  /** Un geste du pointeur ou du clavier, qu'un clic de Playwright joue en passant. */
  const GESTURE = /:(?:hover|focus-within|focus-visible|focus|active)(?![\w-])/g;

  /** Un `:not(…)` qui tient encore un geste remplacé : une liste, un `:is()`, un `:where()`. */
  function negates(selector: string): boolean {
    for (let at = selector.indexOf(':not('); at !== -1; at = selector.indexOf(':not(', at + 1)) {
      let depth = 0;
      let end = at + 4;
      do depth += selector[end] === '(' ? 1 : selector[end] === ')' ? -1 : 0;
      while (depth > 0 && ++end < selector.length);
      if (selector.slice(at, end).includes(':is(*)')) return true;
    }
    return false;
  }

  /** Les règles qu'un geste applique, et qui peuvent lever une opacité ; `null` si une ne se lit pas. */
  let gestures: { selector: string; inherited: boolean }[] | null | undefined;

  /**
   * Chaque règle d'un geste qui pose `opacity`, une animation ou une propriété
   * personnalisée (héritée, elle agit aussi depuis un ancêtre), le geste
   * remplacé par `:is(*)` : ce qu'un survol ou un focus peut encore révéler.
   * Une feuille illisible (d'une autre origine, ou un `@import` pas encore
   * chargé), une règle imbriquée ou dans `@scope`, dont le sélecteur dépend
   * d'un parent, un geste sous un `:not()` autre que `:not(:hover)`, ou un
   * sélecteur refusé : tout peut l'être.
   */
  function gestureRules(): { selector: string; inherited: boolean }[] | null {
    if (gestures !== undefined) return gestures;
    const found: { selector: string; inherited: boolean }[] = [];
    // 0 : au premier niveau ; 1 : sous un sélecteur parent ; 2 : sous un geste parent, ou un `@scope`.
    const visit = (rules: CSSRuleList, depth: number): boolean =>
      Array.from(rules).every((rule) => {
        const imported = (rule as CSSImportRule).styleSheet;
        if (imported !== undefined) return imported !== null && read(imported, depth);
        const { selectorText, style, cssRules } = rule as CSSStyleRule;
        const own = typeof selectorText === 'string' && selectorText.replace(GESTURE, ':is(*)') !== selectorText;
        if ((own || depth === 2) && style !== undefined) {
          const names = Array.from(style);
          const inherited = names.some((name) => name.startsWith('--'));
          if (inherited || names.includes('opacity') || names.includes('animation-name')) {
            if (depth !== 0 || !own) return false;
            // `:not(:hover)` : l'élément est estompé hors du geste, donc révélé par lui.
            const selector = selectorText.replace(GESTURE, ':is(*)').replace(/:not\(\s*:is\(\*\)\s*\)/g, ':is(*)');
            if (negates(selector)) return false;
            try {
              doc.documentElement.matches(selector);
            } catch {
              return false;
            }
            found.push({ selector, inherited });
          }
        }
        if (cssRules === undefined) return true;
        // Le prélude d'un `@scope` peut porter le geste : tout ce qu'il contient en relève.
        return visit(cssRules, own || depth === 2 || 'start' in rule ? 2 : typeof selectorText === 'string' ? 1 : depth);
      });
    const read = (sheet: CSSStyleSheet, depth: number): boolean => {
      try {
        return visit(sheet.cssRules, depth);
      } catch {
        return false;
      }
    };
    const sheets = [...Array.from(doc.styleSheets), ...(doc.adoptedStyleSheets ?? [])];
    gestures = sheets.every((sheet) => read(sheet, 0)) ? found : null;
    return gestures;
  }

  /**
   * Une opacité nulle au repos, là où l'utilisateur regarde déjà : la boîte
   * entière dans la fenêtre et dans ce que montrent ses ancêtres (un panneau
   * qui défile), son haut dans les trois premiers quarts de la hauteur sauf en
   * `fixed`, qu'aucun défilement ne déplace (une révélation au défilement
   * attend souvent que la boîte soit bien entrée), aucune animation ni
   * transition en cours, en attente ou en pause, et aucune règle d'un geste
   * qui puisse la lever (un survol, un focus). Ailleurs, un défilement, un
   * délai ou un geste peut encore la lever (une révélation au défilement, une
   * entrée échelonnée, un calque révélé au survol) : ses descendants gardent le
   * jugement de 0.5.0. Dans une racine shadow, ou dans ce que slotte un hôte,
   * les feuilles qui l'estompent ne se lisent pas de la page : jamais au repos.
   * La racine ou `body` transparents non plus : c'est une page qui attend de
   * se montrer (un masque d'A/B test ou anti-scintillement, un fondu
   * d'entrée), jamais un état de repos.
   */
  function atRest(judged: Judged): boolean {
    const { el, style, rect, up } = judged;
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    if (view === null || el === doc.documentElement || el === doc.body) return false;
    for (let at: Judged | null = judged; at !== null; at = at.up) if (at.fenced) return false;
    const inside = rect.left >= 0 && rect.top >= 0 && rect.right <= view.innerWidth && rect.bottom <= view.innerHeight;
    const shown = up === null || wholly(rect, viewOf(up));
    const entered = style?.position === 'fixed' || rect.top <= (view.innerHeight * 3) / 4;
    if (!inside || !shown || !entered || !still(el)) return false;
    const rules = gestureRules();
    return rules !== null && !rules.some(({ selector, inherited }) => (inherited ? el.closest(selector) !== null : el.matches(selector)));
  }

  function judge(el: Element, up: Judged | null): Judged {
    const fenced = up !== null && (up.hosts ??= hosts(up.el));
    const style = styleOf(el);
    const rect = el.getBoundingClientRect();
    // Chaque propriété calculée n'est lue qu'une fois : chaque lecture la resérialise.
    const display = style?.display;
    const opacity = style === null ? 1 : Number.parseFloat(style.opacity);
    const legacy =
      rect.width > 0 &&
      rect.height > 0 &&
      (style === null || (style.visibility !== 'hidden' && display !== 'none' && opacity !== 0));
    // Sans boîte, l'opacité ne s'applique pas ; en SVG, rien n'est supposé.
    const transparent = opacity === 0 && display !== 'contents' && el.namespaceURI === HTML_NS;
    const judged: Judged = { el, up, fenced, style, rect, legacy, hidden: false, transparent, clip: false, fade: false };
    const parent = fenced ? null : up;
    const clipped = parent !== null && parent.clip && kind(judged) !== OPAQUE;
    // Une annotation ruby est peinte sous l'opacité nulle d'un ancêtre en ligne ;
    // un `rt` qui n'est plus affiché en annotation ne l'est pas. Le contenu SVG
    // garde le jugement de 0.5.0 : ce que Chromium en peint sous un ancêtre
    // transparent varie d'une plateforme à l'autre (peint sous Linux en CI).
    const faded =
      parent !== null && parent.fade && el.namespaceURI === HTML_NS && !inTopLayer(el, style) && display !== 'ruby-text';
    judged.hidden =
      clipped || faded || transparent || (legacy && typeof el.checkVisibility === 'function' && !el.checkVisibility());
    // Une boîte vide qui rogne ? Le test rapide d'abord, la liste blanche
    // ensuite ; pas tant qu'elle ou son parent s'anime (une entrée par
    // `max-height` ou par la piste d'une grille, retardée).
    const mayClip =
      style !== null &&
      el.firstChild !== null &&
      style.overflow !== 'visible' &&
      (el.clientWidth === 0 || el.clientHeight === 0);
    judged.clip = clipped || (mayClip && kind(judged) === CLIPPER && still(el) && (up === null || still(up.el)));
    // Seuls des enfants éléments lisent l'opacité transmise : sans eux, inutile de lire les feuilles.
    judged.fade = faded || (transparent && options.action !== true && el.firstElementChild !== null && atRest(judged));
    return judged;
  }

  /** Une couleur d'alpha nul : `rgba(…, 0)`, ou `… / 0)` hors de sRGB. */
  function inkless(color: string): boolean {
    return /^rgba\(.*,\s*0\)$/.test(color) || /\/\s*0\)$/.test(color);
  }

  /**
   * Une boîte qui peint à coup sûr : une couleur de fond sous toute la boîte,
   * une bordure sans image. Une image, de fond, de bordure ou non, peut ne pas
   * être chargée, ou transparente ; un élément remplacé ou de formulaire sans
   * fond ni bordure ne peint parfois rien. Ni ombre ni contour.
   */
  function paintsBox(style: CSSStyleDeclaration): boolean {
    // Rognée à la boîte de remplissage ou au texte, la couleur peut ne rien couvrir.
    if (style.backgroundClip === 'border-box' && !inkless(style.backgroundColor)) return true;
    if (style.borderStyle === 'none' || style.borderImageSource !== 'none') return false;
    return ['top', 'right', 'bottom', 'left'].some((side) => {
      const line = style.getPropertyValue(`border-${side}-style`);
      return (
        line !== 'none' &&
        line !== 'hidden' &&
        Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 &&
        !inkless(style.getPropertyValue(`border-${side}-color`))
      );
    });
  }

  /** Un texte nu posé dans l'élément, peint là : sa ligne a une boîte, et ses glyphes une encre. */
  function paintsText(judged: Judged): boolean {
    const { el, style } = judged;
    if (style === null || style.visibility !== 'visible' || (judged.hosts ??= hosts(el))) return false;
    if (inkless(style.color) || inkless(style.webkitTextFillColor)) return false;
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType !== 3 || (child.textContent ?? '').trim() === '') continue;
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(child);
      if (Array.from(range.getClientRects()).some((box) => within(box, viewOf(judged)))) return true;
    }
    return false;
  }

  /**
   * Visible : le jugement de 0.5.0, sauf caché par une règle sûre, ou montré
   * par un descendant qui peint au bout d'un chemin simple.
   */
  function visibleOf(judged: Judged, below: () => boolean): boolean {
    if (judged.hidden) return false;
    if (judged.legacy) return true;
    if (judged.el.firstChild === null || judged.style?.display === 'none' || !plainPath(judged)) return false;
    // Playwright n'agit pas sur une boîte vide, sauf à travers `display:contents`.
    if (options.action === true && judged.style?.display !== 'contents') return false;
    return below() || paintsText(judged);
  }

  /**
   * Visible par les règles nouvelles seules, jamais par repli sur 0.5.0, et
   * qui peint : de quoi montrer un ancêtre. Une boîte que 0.5.0 jugeait
   * visible doit encore être dans ce que ses ancêtres laissent voir, sans
   * ancêtre transparent dans l'arbre aplati, et peindre : sa boîte, son texte,
   * ou un descendant qui peint de même.
   */
  function plainlyVisible(judged: Judged, visible: boolean, below: () => boolean): boolean {
    if (!visible || !plainPath(judged)) return false;
    if (!judged.legacy) return true;
    const { el, style, up, rect } = judged;
    if (style === null || style.visibility !== 'visible' || (up !== null && !within(rect, viewOf(up)))) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ opacityProperty: true })) return false;
    return paintsText(judged) || paintsBox(style) || below();
  }

  /** La même décision, sans construire de nœud : pour ce que l'arbre ne parcourt pas. */
  function plainDeep(el: Element, up: Judged): boolean {
    // Les balises écartées par le parcours ne comptent pas davantage ici.
    if (SKIP.has(el.tagName)) return false;
    const judged = judge(el, up);
    const below = (): boolean => Array.from(el.children).some((child) => plainDeep(child, judged));
    return plainlyVisible(judged, visibleOf(judged, below), below);
  }

  /** Le parent, ou l'hôte pour le haut d'une racine shadow. */
  function parentOf(el: Element): Element | null {
    if (el.parentElement !== null) return el.parentElement;
    const up = el.parentNode;
    return up !== null && up.nodeType === 11 ? ((up as ShadowRoot).host ?? null) : null;
  }

  /**
   * Les ancêtres d'une racine qui n'est pas le document, jugés comme le parcours
   * les jugerait : `resolve` décrit un élément seul, et doit le juger comme
   * l'arbre complet.
   */
  function judgedAbove(el: Element): Judged | null {
    const chain: Element[] = [];
    for (let up = parentOf(el); up !== null; up = parentOf(up)) chain.unshift(up);
    let judged: Judged | null = null;
    for (const ancestor of chain) judged = judge(ancestor, judged);
    return judged;
  }

  /**
   * Unobserved zones (`options.zones`). The walk reads `el.children` only: what
   * a shadow root holds of its own, and what a frame shows, are in no node. A
   * zone is reported on its anchor when the anchor could be rendered, so that
   * the engine refuses to prove `absent` over it.
   *
   * - A frame owner (`iframe`, `frame`, an `object` or `embed` with a source)
   *   shows its document inside its own box only: it counts when its v0.6.0
   *   verdict is visible, `visibility` is `visible`, the box inside its
   *   borders is not empty, and the box is not wholly before the origin of
   *   the page. Hidden, transparent,
   *   zero-size, clipped or undisplayed frames show nothing.
   * - A shadow host counts unless `display:none` sits on it or on an ancestor.
   *   Nothing else proves its shadow content hidden: a fixed-position or
   *   top-layer element inside it escapes a clipping or transparent ancestor,
   *   and a `display:contents` host has no box and still shows its content.
   *   An open root counts only if it holds content of its own: an element
   *   other than a style or script, text, or the fallback of a slot that has
   *   nothing assigned. A root that only slots the host's children shows
   *   nothing the walk does not read. A closed root (listed in `closed`, by
   *   the driver) always counts: its content cannot be read.
   */
  const FRAME_OWNERS = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED']);

  function ownContent(parent: ParentNode): boolean {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        if ((child.textContent ?? '').trim() !== '') return true;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const element = child as Element;
      if (SKIP.has(element.tagName)) continue;
      if (element.tagName === 'SLOT') {
        if ((element as HTMLSlotElement).assignedNodes().length === 0 && ownContent(element)) return true;
        continue;
      }
      return true;
    }
    return false;
  }

  function sourceOf(el: Element): string {
    if (el.tagName === 'IFRAME' && el.hasAttribute('srcdoc')) return 'srcdoc';
    const source = el.tagName === 'OBJECT' ? (el as HTMLObjectElement).data : (el as HTMLIFrameElement).src;
    // Origin and path only: a query or a fragment may carry a signed token.
    let shown = source === '' ? 'about:blank' : source;
    try {
      const url = new URL(shown);
      shown = url.origin === 'null' ? `${url.protocol}${url.pathname}` : `${url.origin}${url.pathname}`;
    } catch {
      // Not an absolute address: shown as written.
    }
    return shown.length <= 200 ? shown : `${shown.slice(0, 200)}…`;
  }

  function zoneOf(judged: Judged, visible: boolean): string | undefined {
    const { el, style, rect } = judged;
    const tag = el.localName;
    if (FRAME_OWNERS.has(el.tagName)) {
      if ((el.tagName === 'OBJECT' || el.tagName === 'EMBED') && !el.getAttribute(el.tagName === 'OBJECT' ? 'data' : 'src')) {
        return undefined;
      }
      if (!visible || style?.visibility !== 'visible' || el.clientWidth <= 0 || el.clientHeight <= 0 || !within(rect, PAGE)) {
        return undefined;
      }
      return `frame content of ${tag} ${sourceOf(el)}`;
    }
    const open = el.shadowRoot;
    const closed = open === null && options.closed?.has(el) === true;
    if (open === null ? !closed : !ownContent(open)) return undefined;
    for (let at: Judged | null = judged; at !== null; at = at.up) if (at.style?.display === 'none') return undefined;
    return `${closed ? 'closed' : 'open'} shadow root of ${tag}`;
  }

  function ariaFlag(el: Element, attr: string): boolean | undefined {
    const raw = el.getAttribute(attr);
    if (raw === null) return undefined;
    return raw === 'true';
  }

  function stateOf(el: Element, visible: boolean): UINode['state'] {
    const state: UINode['state'] = { visible };

    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') state.checked = el.checked;
      if (el.disabled) state.disabled = true;
    } else if (
      el instanceof HTMLButtonElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
    ) {
      if (el.disabled) state.disabled = true;
    }

    const checked = ariaFlag(el, 'aria-checked');
    if (checked !== undefined) state.checked = checked;
    const disabled = ariaFlag(el, 'aria-disabled');
    if (disabled !== undefined) state.disabled = disabled;
    const expanded = ariaFlag(el, 'aria-expanded');
    if (expanded !== undefined) state.expanded = expanded;
    const selected = ariaFlag(el, 'aria-selected');
    if (selected !== undefined) state.selected = selected;

    if (el.ownerDocument.activeElement === el) state.focused = true;

    return state;
  }

  function keep(node: UINode): boolean {
    if (!options.interactiveOnly) return true;
    if (INTERACTIVE.has(node.role) || node.unobserved !== undefined) return true;
    if (node.children.length > 0) return true;
    return node.name.length > 0 && node.role !== 'group';
  }

  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;

  /** Le nœud construit, et si l'élément montre ses ancêtres — même quand le nœud est écarté. */
  interface Walked {
    node: UINode | null;
    /** Visible par les règles nouvelles seules, et peint : évalué seulement à la demande d'un parent qui ne se peint pas. */
    plain: () => boolean;
  }

  function walk(el: Element, isRoot: boolean, depth: number, up: Judged | null): Walked {
    // Les balises écartées ne sont jamais rendues ; `aria-hidden` l'est
    // peut-être, et n'est jugé qu'à la demande d'un parent qui ne se peint pas.
    if (!isRoot && SKIP.has(el.tagName)) return { node: null, plain: () => false };
    if (!isRoot && el.getAttribute('aria-hidden') === 'true') {
      return { node: null, plain: () => up !== null && plainDeep(el, up) };
    }

    const judged = judge(el, up);
    const rect = judged.rect;

    const children: UINode[] = [];
    const walked: Walked[] = [];
    for (const child of Array.from(el.children)) {
      const built =
        depth < maxDepth ? walk(child, false, depth + 1, judged) : { node: null, plain: () => plainDeep(child, judged) };
      walked.push(built);
      if (built.node !== null) children.push(built.node);
    }

    const below = (): boolean => walked.some((each) => each.plain());
    const visible = visibleOf(judged, below);
    if (visible !== judged.legacy && options.report !== undefined) options.report.changed = true;
    let plainly: boolean | undefined;
    const plain = (): boolean => (plainly ??= plainlyVisible(judged, visible, below));

    const node: UINode = {
      id: `n${counter++}`,
      role: roleOf(el),
      name: accessibleName(el),
      state: stateOf(el, visible),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      children,
    };

    const value = valueOf(el);
    if (value !== undefined) node.value = value;

    const testId = el.getAttribute('data-testid');
    if (testId !== null && testId !== '') node.testId = testId;

    // A zone anchor stays, visible or not: it is dropped only when it cannot be rendered.
    const zone = options.zones === true ? zoneOf(judged, visible) : undefined;
    if (zone !== undefined) node.unobserved = zone;

    if (isRoot) return { node, plain };
    if (!visible && children.length === 0 && zone === undefined) return { node: null, plain };

    // Aplatir les emballages anonymes. Un conteneur non interactif, sans nom
    // accessible et n'ayant qu'un seul enfant survivant, ne dit rien au modèle
    // et double le poids de l'arbre sur une application à composants — ce qui
    // se paie directement en jetons à chaque réparation.
    const only = children[0];
    if (
      options.interactiveOnly &&
      only !== undefined &&
      children.length === 1 &&
      node.name === '' &&
      !INTERACTIVE.has(node.role) &&
      zone === undefined
    ) {
      // L'identifiant de test d'un emballage aplati descend sur son unique
      // enfant : c'est le même élément aux yeux de l'auteur de la page.
      if (node.testId !== undefined && only.testId === undefined) only.testId = node.testId;
      return { node: only, plain };
    }

    return { node: keep(node) ? node : null, plain };
  }

  return walk(root, true, 0, judgedAbove(root)).node as UINode;
}
