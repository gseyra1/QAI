import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UINode } from '../types.ts';
import { fixture } from './fake-appium.ts';
import { renderTree } from '../../generate/render.ts';
import { readScreen } from './source.ts';

function flatten(node: UINode): UINode[] {
  return [node, ...node.children.flatMap(flatten)];
}

function named(root: UINode, role: UINode['role'], name: string): UINode {
  const found = flatten(root).filter((node) => node.role === role && node.name === name);
  assert.equal(found.length, 1, `exactly one ${role} "${name}" expected, found ${found.length}`);
  return found[0] as UINode;
}

const LOGIN = fixture('login.xml');

describe('XCUITest page source → UINode tree', () => {
  const { root, location, viewport, bundleId, elements } = readScreen(LOGIN, { mode: 'complete' });

  it('maps XCUIElementTypes to roles as documented in docs/driver.md', () => {
    assert.equal(named(root, 'button', 'Sign In').testId, 'login_button');
    assert.equal(named(root, 'link', 'Forgot password?').role, 'link');
    assert.equal(named(root, 'image', 'Acme logo').testId, 'logo');
    assert.equal(named(root, 'switch', 'Remember me').testId, 'remember_me');
    assert.equal(named(root, 'combobox', 'Delivery').value, 'Standard delivery');
    assert.equal(named(root, 'tablist', 'Tab Bar').children.length, 2);
    // Un bouton de barre d'onglets est un onglet, pas un bouton.
    assert.equal(named(root, 'tab', 'Settings').role, 'tab');
    assert.equal(root.role, 'group');
    assert.equal(root.name, 'Acme');
  });

  it('turns a StaticText carrying the Header trait into a heading', () => {
    assert.equal(named(root, 'heading', 'Welcome back').role, 'heading');
    // Le titre de la barre de navigation porte le trait, lui aussi.
    assert.equal(named(root, 'heading', 'Sign In').role, 'heading');
    assert.equal(named(root, 'text', 'Terms & Conditions').role, 'text');
  });

  it('names a field by its label, then its placeholder, never by its value', () => {
    const email = named(root, 'textbox', 'Email');
    assert.equal(email.testId, 'email_field');
    // WebDriverAgent rend l'indication comme valeur d'un champ vide.
    assert.equal(email.value, '');
  });

  it('never exposes the value of a secure text field', () => {
    const password = named(root, 'textbox', 'Password');
    assert.equal(password.value, undefined);
    assert.equal(JSON.stringify(root).includes('••'), false);
  });

  it('decodes entities in names', () => {
    assert.equal(named(root, 'text', 'Café — "open"').role, 'text');
  });

  it('reads state: enabled, visible, switch value, selected trait', () => {
    assert.equal(named(root, 'button', 'Create account').state.disabled, true);
    assert.equal(named(root, 'button', 'Sign In').state.disabled, undefined);
    assert.equal(named(root, 'switch', 'Remember me').state.checked, true);
    assert.equal(named(root, 'tab', 'Home').state.selected, true);
    assert.equal(named(root, 'tab', 'Settings').state.selected, undefined);
    // Sous le pli mais rendu : visible, comme sur le web ; sans boîte : non.
    assert.equal(named(root, 'button', 'Ghost').state.visible, true);
    assert.equal(named(root, 'button', 'Collapsed').state.visible, false);
  });

  it('keeps what XCUITest calls visible — on screen — apart, for scrolling only', () => {
    assert.equal(elements.get(named(root, 'button', 'Ghost').id)?.onScreen, false);
    assert.equal(elements.get(named(root, 'button', 'Sign In').id)?.onScreen, true);
  });

  it('reads the rect from x, y, width and height', () => {
    assert.deepEqual(named(root, 'button', 'Sign In').rect, { x: 16, y: 476, width: 358, height: 50 });
    assert.deepEqual(viewport, { x: 0, y: 0, width: 390, height: 844 });
  });

  it('sets testId only when the accessibility identifier differs from the label', () => {
    assert.equal(named(root, 'button', 'Create account').testId, undefined);
    assert.equal(named(root, 'link', 'Forgot password?').testId, undefined);
  });

  /**
   * UIKit donne à la barre de navigation le titre de l'écran pour
   * identifiant, sans libellé : « #Sign In » s'offrait au modèle comme repli
   * stable alors que c'est du texte affiché.
   */
  it('never takes a navigation bar title for a test id', () => {
    for (const [file, title] of [['login.xml', 'Sign In'], ['orders.xml', 'Orders']] as const) {
      const screen = readScreen(fixture(file), { mode: 'complete' });
      const bar = flatten(screen.root).filter((node) => node.role === 'group' && node.name === title);
      assert.equal(bar.length, 1, `${file}: one navigation bar named "${title}"`);
      assert.equal(bar[0]?.testId, undefined, file);
      assert.equal(flatten(screen.root).some((node) => node.testId === title), false, file);
    }
  });

  it('leaves the keyboard out of the tree', () => {
    const names = flatten(root).map((node) => node.name);
    assert.equal(names.includes('q'), false);
    assert.equal(names.includes('return'), false);
  });

  it('locates the screen by bundle id and navigation bar title', () => {
    assert.equal(bundleId, 'com.example.acme');
    assert.equal(location, 'com.example.acme/Sign In');
  });

  it('records a positional XPath for each node, counted on the raw source, closed by its identity', () => {
    const button = named(root, 'button', 'Sign In');
    assert.deepEqual(elements.get(button.id), {
      type: 'XCUIElementTypeButton',
      xpath:
        '//XCUIElementTypeApplication[1]/XCUIElementTypeWindow[1]/XCUIElementTypeOther[1]' +
        '/XCUIElementTypeOther[1]/XCUIElementTypeOther[1]/XCUIElementTypeButton[1][@name="login_button"]',
      onScreen: true,
    });
    const settings = named(root, 'tab', 'Settings');
    assert.equal(
      elements.get(settings.id)?.xpath,
      '//XCUIElementTypeApplication[1]/XCUIElementTypeWindow[1]/XCUIElementTypeOther[1]' +
        '/XCUIElementTypeTabBar[1]/XCUIElementTypeButton[2][@name="Settings"]',
    );
    // Sans `name`, le libellé ; sans rien, le rang seul.
    const wrapper = elements.get(named(root, 'tablist', 'Tab Bar').id);
    assert.match(wrapper?.xpath ?? '', /XCUIElementTypeTabBar\[1\]\[@name="Tab Bar"\]$/);
  });

  it('quotes an identity that carries quotes, with concat() when it carries both', () => {
    const xml =
      '<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="A" label="A" x="0" y="0" width="100" height="100">' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="Say &quot;hi&quot;" label="x" x="0" y="0" width="10" height="10"/>' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="It&apos;s &quot;on&quot;" label="y" x="0" y="20" width="10" height="10"/>' +
      '</XCUIElementTypeApplication></AppiumAUT>';
    const screen = readScreen(xml, { mode: 'complete' });
    const paths = flatten(screen.root).slice(1).map((node) => screen.elements.get(node.id)?.xpath);
    assert.deepEqual(paths, [
      `//XCUIElementTypeApplication[1]/XCUIElementTypeButton[1][@name='Say "hi"']`,
      `//XCUIElementTypeApplication[1]/XCUIElementTypeButton[2][@name=concat("It's ", '"', "on", '"', "")]`,
    ]);
  });

  it('drops leaves without a box when observing, like hidden nodes on the web', () => {
    const observed = readScreen(LOGIN, { mode: 'observe' }).root;
    assert.equal(flatten(observed).some((node) => node.name === 'Collapsed'), false);
    assert.equal(flatten(observed).some((node) => node.name === 'Ghost'), true);
    assert.equal(flatten(observed).some((node) => node.name === 'Sign In' && node.role === 'button'), true);
  });

  it('prunes and flattens anonymous wrappers with interactiveOnly', () => {
    const full = flatten(readScreen(LOGIN, { mode: 'observe' }).root);
    const pruned = flatten(readScreen(LOGIN, { mode: 'observe', interactiveOnly: true }).root);
    assert.ok(pruned.length < full.length, `${pruned.length} < ${full.length}`);
    // Aucun emballage anonyme à enfant unique ne survit, hors racine.
    const wrappers = pruned.slice(1).filter((node) => node.role === 'group' && node.name === '' && node.children.length === 1);
    assert.deepEqual(wrappers, []);
    for (const name of ['Sign In', 'Email', 'Password', 'Remember me', 'Delivery', 'Settings']) {
      assert.ok(pruned.some((node) => node.name === name), name);
    }
  });

  it('maps tables to lists and cells to list items', () => {
    const orders = readScreen(fixture('orders.xml'), { mode: 'complete' });
    const table = flatten(orders.root).find((node) => node.role === 'list');
    assert.equal(table?.testId, 'orders_table');
    assert.deepEqual(
      table?.children.map((cell) => [cell.role, cell.testId]),
      [['listitem', 'order_1040'], ['listitem', 'order_1041'], ['listitem', 'order_1042']],
    );
    assert.equal(orders.location, 'com.example.acme/Orders');
  });

  it('maps an alert and an action sheet to dialogs, and records them as open', () => {
    for (const [file, name, button] of [
      ['alert.xml', 'Delete account?', 'Delete'],
      ['sheet.xml', 'Order actions', 'Share'],
    ] as const) {
      const screen = readScreen(fixture(file), { mode: 'complete' });
      const dialog = named(screen.root, 'dialog', name);
      const inside = flatten(dialog).find((node) => node.role === 'button' && node.name === button);
      assert.ok(inside !== undefined, file);
      assert.deepEqual(screen.modals, [{ id: dialog.id, name }]);
      assert.equal(screen.elements.get(inside.id)?.modal, dialog.id);
    }
    assert.deepEqual(readScreen(LOGIN, { mode: 'complete' }).modals, []);
  });

  it('reads on-screen from geometry when the visible attribute is excluded from the source', () => {
    const xml =
      '<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="A" label="A" x="0" y="0" width="100" height="100">' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="Shown" label="Shown" x="0" y="0" width="10" height="10"/>' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="Flat" label="Flat" x="0" y="0" width="0" height="0"/>' +
      '</XCUIElementTypeApplication></AppiumAUT>';
    const screen = readScreen(xml, { mode: 'complete', bundleId: 'com.example.known' });
    assert.equal(named(screen.root, 'button', 'Shown').state.visible, true);
    assert.equal(named(screen.root, 'button', 'Flat').state.visible, false);
    assert.equal(screen.elements.get(named(screen.root, 'button', 'Shown').id)?.onScreen, true);
    // Sans attribut bundleId dans la source, le bundle connu du pilote sert.
    assert.equal(screen.location, 'com.example.known');
  });
});

/**
 * Les règles du pilote web, là où la source XCUITest permet de les appliquer
 * sans ambiguïté ; ailleurs, le jugement de 0.5.0 — une boîte non vide.
 *
 * Une boîte vide montre ses enfants que XCUITest dit à l'écran ; elle ne les
 * cache que si XCUITest les dit hors de l'écran alors qu'une part non vide de
 * leur cadre est dans ce que montrent leurs ancêtres — la source ne porte pas
 * `clipsToBounds`, c'est la seule preuve disponible.
 */
describe('XCUITest page source → visibility under an empty frame', () => {
  const app = (body: string, height = 800): string =>
    '<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="A" label="A" ' +
    `visible="true" x="0" y="0" width="400" height="${height}">${body}</XCUIElementTypeApplication></AppiumAUT>`;
  const wrapper = (inner: string): string =>
    `<XCUIElementTypeOther type="XCUIElementTypeOther" visible="true" x="0" y="100" width="400" height="0">${inner}</XCUIElementTypeOther>`;
  const button = (name: string, attributes: string): string =>
    `<XCUIElementTypeButton type="XCUIElementTypeButton" name="${name}" label="${name}" ${attributes}/>`;

  it('shows a rendered child through its empty wrapper, and renders both', () => {
    const xml = app(wrapper(button('Inside', 'visible="true" x="0" y="100" width="100" height="40"')));
    const screen = readScreen(xml, { mode: 'complete' });
    const outer = flatten(screen.root).find((node) => node.role === 'group' && node.children.length === 1 && node.rect.height === 0);
    assert.equal(outer?.state.visible, true);
    assert.equal(named(screen.root, 'button', 'Inside').state.visible, true);
    assert.match(renderTree(readScreen(xml, { mode: 'observe' }).root), /button "Inside"/);
  });

  it('hides what XCUITest reports off screen while it lies inside the application', () => {
    const xml = app(wrapper(button('Clipped', 'visible="false" x="0" y="100" width="100" height="40"')));
    assert.equal(named(readScreen(xml, { mode: 'complete' }).root, 'button', 'Clipped').state.visible, false);
    const observed = readScreen(xml, { mode: 'observe' }).root;
    assert.equal(flatten(observed).some((node) => node.name === 'Clipped'), false);
  });

  it('keeps below-the-fold content rendered, as on the web', () => {
    const xml = app(wrapper(button('Below', 'visible="false" x="0" y="900" width="100" height="40"')));
    assert.equal(named(readScreen(xml, { mode: 'complete' }).root, 'button', 'Below').state.visible, true);
  });

  it('infers no clipping outside an empty frame, nor without the visible attribute', () => {
    const scrolled = app(
      '<XCUIElementTypeTable type="XCUIElementTypeTable" visible="true" x="0" y="100" width="400" height="200">' +
        button('Scrolled out', 'visible="false" x="0" y="400" width="100" height="40"') +
        '</XCUIElementTypeTable>',
    );
    assert.equal(named(readScreen(scrolled, { mode: 'complete' }).root, 'button', 'Scrolled out').state.visible, true);

    const bare = app(wrapper(button('No attribute', 'x="0" y="100" width="100" height="40"')));
    assert.equal(named(readScreen(bare, { mode: 'complete' }).root, 'button', 'No attribute').state.visible, true);
  });

  /**
   * Une boîte vide qui rogne ne laisse rien voir : une liste que XCUITest dit
   * à l'écran prouve que la boîte vide au-dessus ne la rogne pas. La ligne
   * qu'elle a fait défiler hors de ses bords reste dans la liste, à un geste.
   */
  it('keeps a row an inner list scrolled out rendered, even under an empty frame', () => {
    const xml = app(
      wrapper(
        '<XCUIElementTypeTable type="XCUIElementTypeTable" visible="true" x="0" y="100" width="400" height="200">' +
          button('Scrolled out', 'visible="false" x="0" y="3" width="100" height="40"') +
          '</XCUIElementTypeTable>',
      ),
    );
    assert.equal(named(readScreen(xml, { mode: 'complete' }).root, 'button', 'Scrolled out').state.visible, true);
    assert.match(renderTree(readScreen(xml, { mode: 'observe' }).root), /button "Scrolled out"/);
  });

  /**
   * Une boîte vide DANS une ligne sortie de sa liste : hors de ce que la liste
   * montre, XCUITest dit la ligne hors de l'écran parce qu'elle a défilé, pas
   * parce qu'une boîte vide la rogne. Dans ce qu'elle montre, le repli reste lu.
   */
  it('reads clipping only inside what the enclosing list shows', () => {
    const cell = (y: number, visible: boolean, name: string): string =>
      `<XCUIElementTypeCell type="XCUIElementTypeCell" visible="${visible}" x="0" y="${y}" width="400" height="88">` +
      `<XCUIElementTypeOther type="XCUIElementTypeOther" visible="false" x="0" y="0" width="0" height="0">` +
      button(name, `visible="false" x="290" y="${y + 30}" width="84" height="34"`) +
      '</XCUIElementTypeOther></XCUIElementTypeCell>';
    const xml = app(
      '<XCUIElementTypeTable type="XCUIElementTypeTable" visible="true" x="0" y="91" width="400" height="709">' +
        cell(3, false, 'Scrolled out row') +
        cell(200, true, 'Collapsed in a shown row') +
        '</XCUIElementTypeTable>',
    );
    const root = readScreen(xml, { mode: 'complete' }).root;
    assert.equal(named(root, 'button', 'Scrolled out row').state.visible, true);
    assert.equal(named(root, 'button', 'Collapsed in a shown row').state.visible, false);
  });

  it('hides every descendant of a clipped element, even one whose frame lies off screen', () => {
    const xml = app(
      wrapper(
        '<XCUIElementTypeOther type="XCUIElementTypeOther" visible="false" x="0" y="100" width="400" height="80">' +
          button('Bottom of a collapsed panel', 'visible="false" x="0" y="900" width="100" height="40"') +
          '</XCUIElementTypeOther>',
      ),
    );
    const screen = readScreen(xml, { mode: 'complete' });
    assert.equal(named(screen.root, 'button', 'Bottom of a collapsed panel').state.visible, false);
  });

  /**
   * La chaîne passe seulement par des éléments rognés eux aussi : un élément de
   * cadre vide entre l'élément rogné et le descendant la coupe. Hors du cadre
   * de l'élément rogné, le descendant garde alors le jugement de 0.5.0 ; dans
   * ce cadre, sous la boîte vide, le repli reste lu.
   */
  it('keeps 0.5.0\'s verdict below a zero-frame element inside a clipped one, outside its frame', () => {
    const xml = (y: number): string =>
      app(
        wrapper(
          '<XCUIElementTypeOther type="XCUIElementTypeOther" visible="false" x="0" y="100" width="400" height="80">' +
            '<XCUIElementTypeOther type="XCUIElementTypeOther" visible="false" x="0" y="100" width="400" height="0">' +
            button('Below a zero frame', `visible="false" x="0" y="${y}" width="100" height="40"`) +
            '</XCUIElementTypeOther></XCUIElementTypeOther>',
        ),
      );
    assert.equal(named(readScreen(xml(900), { mode: 'complete' }).root, 'button', 'Below a zero frame').state.visible, true);
    assert.equal(named(readScreen(xml(120), { mode: 'complete' }).root, 'button', 'Below a zero frame').state.visible, false);
  });

  /**
   * Une liste intérieure sous le pli : la part de l'application qu'elle montre
   * est une ligne, d'aire nulle. Une ligne qui chevauche son bord n'est pas
   * rognée pour autant : rien n'est déduit, le jugement de 0.5.0.
   */
  it('infers no clipping from a zero-area overlap with what the ancestors show', () => {
    const xml = app(
      '<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="true" x="0" y="0" width="400" height="800">' +
        wrapper(
          '<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="false" x="0" y="900" width="400" height="300">' +
            button('Row A', 'visible="false" x="0" y="880" width="400" height="88"') +
            '</XCUIElementTypeScrollView>',
        ) +
        '</XCUIElementTypeScrollView>',
    );
    assert.equal(named(readScreen(xml, { mode: 'complete' }).root, 'button', 'Row A').state.visible, true);
    assert.match(renderTree(readScreen(xml, { mode: 'observe', interactiveOnly: true }).root), /button "Row A"/);
  });

  /**
   * Un texte défilé dans sa vue de texte sort du cadre de celle-ci : déplacé,
   * pas rogné. Toute boîte pleine borne ce que ses descendants peuvent montrer,
   * sans liste de types qui fassent défiler.
   */
  it('reads an element outside the frame of a non-empty ancestor as moved, not clipped', () => {
    const xml = app(
      wrapper(
        '<XCUIElementTypeTextView type="XCUIElementTypeTextView" visible="false" x="0" y="900" width="400" height="200">' +
          '<XCUIElementTypeLink type="XCUIElementTypeLink" name="Terms" label="Terms" visible="false" x="0" y="600" width="80" height="20"/>' +
          '</XCUIElementTypeTextView>',
      ),
    );
    const link = flatten(readScreen(xml, { mode: 'complete' }).root).find((node) => node.name === 'Terms');
    assert.equal(link?.state.visible, true);
  });

  it('keeps the 0.5.0 verdict where a frame is missing, and infers nothing below it', () => {
    const frameless = app(
      '<XCUIElementTypeOther type="XCUIElementTypeOther" name="Frameless" label="Frameless" visible="true">' +
        button('Under it', 'visible="true" x="0" y="100" width="100" height="40"') +
        '</XCUIElementTypeOther>',
    );
    const root = readScreen(frameless, { mode: 'complete' }).root;
    assert.equal(flatten(root).find((node) => node.name === 'Frameless')?.state.visible, false);
    assert.equal(named(root, 'button', 'Under it').state.visible, true);

    const through = app(
      wrapper(
        '<XCUIElementTypeOther type="XCUIElementTypeOther" visible="false">' +
          button('Through a frameless element', 'visible="false" x="0" y="100" width="100" height="40"') +
          '</XCUIElementTypeOther>',
      ),
    );
    assert.equal(named(readScreen(through, { mode: 'complete' }).root, 'button', 'Through a frameless element').state.visible, true);

    // Une boîte vide plus bas ne relance pas la déduction : ce que montre
    // l'élément sans cadre, qui a peut-être fait défiler la ligne, est inconnu.
    const deeper = app(
      '<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="true">' +
        wrapper(
          button('Row 1', 'visible="true" x="0" y="100" width="400" height="88"') +
            button('Row 7', 'visible="false" x="0" y="400" width="400" height="88"'),
        ) +
        '</XCUIElementTypeScrollView>',
    );
    assert.equal(named(readScreen(deeper, { mode: 'complete' }).root, 'button', 'Row 7').state.visible, true);
    assert.match(renderTree(readScreen(deeper, { mode: 'observe', interactiveOnly: true }).root), /button "Row 7"/);
  });

  /**
   * Une boîte vide n'est rendue que par ce que XCUITest dit à l'écran, sur un
   * cadre complet : un enfant sous le pli, une source sans l'attribut
   * `visible`, ou un enfant à qui manque `x` (lu 0), ne prouvent pas qu'elle ne
   * le rogne pas. Le jugement de 0.5.0 : elle reste non rendue.
   */
  it('renders an empty frame only through a descendant XCUITest reports on screen', () => {
    const below = app(wrapper(button('Below', 'visible="false" x="0" y="900" width="100" height="40"')));
    const bare = app(wrapper(button('Bare', 'x="0" y="100" width="100" height="40"')));
    const partial = app(wrapper(button('Partial', 'visible="true" y="100" width="100" height="40"')));
    for (const xml of [below, bare, partial]) {
      const outer = flatten(readScreen(xml, { mode: 'complete' }).root).find((node) => node.role === 'group' && node.rect.height === 0);
      assert.equal(outer?.state.visible, false);
    }
  });

  /**
   * Rognée d'après sa géométrie, mais un descendant est à l'écran : il
   * l'emporte. L'élément reste rendu, le jugement de 0.5.0, et son contenu
   * reste dans l'arbre montré au modèle.
   */
  it('keeps an element rendered when a descendant is on screen, whatever its own geometry says', () => {
    const xml = app(
      wrapper(
        '<XCUIElementTypeOther type="XCUIElementTypeOther" name="Panel" label="Panel" visible="false" x="0" y="100" width="400" height="80">' +
          button('Still on screen', 'visible="true" x="0" y="100" width="100" height="40"') +
          '</XCUIElementTypeOther>',
      ),
    );
    const root = readScreen(xml, { mode: 'complete' }).root;
    assert.equal(flatten(root).find((node) => node.name === 'Panel')?.state.visible, true);
    assert.match(renderTree(readScreen(xml, { mode: 'observe' }).root), /button "Still on screen"/);
  });
});
