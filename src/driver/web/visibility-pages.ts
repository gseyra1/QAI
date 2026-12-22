import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Les pages que relisent à la fois les tests du collecteur (visibility.test.ts)
 * et la comparaison des deux arbres (prune.test.ts) : chaque règle qui ne
 * décide qu'à certaines conditions doit juger pareil dans l'un et l'autre.
 */

/**
 * Une boîte vide qui rogne pendant que sa taille, ou celle de la piste de
 * grille qui la porte, s'anime encore : une entrée retardée par `max-height`
 * ou par `grid-template-rows`. Elle peut s'ouvrir d'un instant à l'autre, comme
 * une opacité nulle qu'une animation lève : son contenu garde le jugement de
 * 0.5.0. Sans animation, elle cache.
 */
export const ENTRANCES = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Entrances</title>
<style>
  body { margin: 0; padding: 8px; font: 16px/20px sans-serif; color: #c00; }
  @keyframes open { to { max-height: 40px; } }
  @keyframes rows { to { grid-template-rows: 1fr; } }
  .bar { max-height: 0; overflow: hidden; animation: open .4s 600s forwards; }
  .grid { display: grid; grid-template-rows: 0fr; animation: rows .4s 600s forwards; }
  .grid > div { overflow: hidden; min-height: 0; }
</style></head>
<body>
  <div class="bar"><p data-testid="e-bar" data-legacy style="margin:0">Free shipping this week</p></div>
  <div class="grid"><div><p data-testid="e-grid" data-legacy style="margin:0">Members save 10%</p></div></div>
  <div style="max-height:0;overflow:hidden"><p data-testid="e-still" data-expect="0" style="margin:0">Collapsed for good</p></div>
</body></html>`;

/**
 * Une racine ou un `body` transparents : une page qui attend de se montrer.
 * Le masque d'un outil d'A/B test (`body { opacity: 0 !important }`), celui
 * d'un anti-scintillement (`.async-hide` sur la racine), un fondu d'entrée :
 * un script le lève, parfois des secondes après le repos réseau, parfois
 * jamais quand l'outil est bloqué. Ce n'est jamais un état de repos : tout
 * garde le jugement de 0.5.0, et une étape qui n'affirme qu'une absence
 * échoue sur un contenu présent, comme en 0.5.0.
 */
const prehidden = (html: string, style: string): string => `<!doctype html>
<html lang="en"${html}><head><meta charset="utf-8"><title>Checkout</title>
<style>${style}</style>
<style>body { margin: 0; padding: 24px; font: 16px/20px sans-serif; } .alert { background: #fee; color: #900; border: 1px solid #c00; }</style></head>
<body>
  <h1>Order summary</h1>
  <div class="alert" role="alert"><p>Payment failed: card declined</p></div>
  <button>Pay again</button>
</body></html>`;

export const PREHIDDEN: readonly (readonly [label: string, html: string])[] = [
  ['body { opacity: 0 }', prehidden('', 'body { opacity: 0 !important; }')],
  ['.async-hide sur la racine', prehidden(' class="async-hide"', '.async-hide { opacity: 0 !important; }')],
  [
    'une coquille à 100 % de la hauteur, plus longue que la fenêtre',
    prehidden('', 'html, body { height: 100%; } body { box-sizing: border-box; opacity: 0; } button { margin-bottom: 2000px; }'),
  ],
];

/** Un contenu estompé au repos, sous une tête qui peut rendre une règle de geste illisible. */
export function unreadable(head: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Unreadable</title>${head}
<style>body { margin: 0; color: #c00; } .veil { opacity: 0; }</style></head>
<body><div class="wrap"><div class="veil"><p data-testid="u-veil" data-legacy>Veiled</p></div></div></body></html>`;
}

/**
 * Chaque façon, une par tête, de rendre une règle de geste illisible : une
 * feuille d'une autre origine, une règle imbriquée dont le sélecteur dépend
 * de son parent, sous un parent qui porte le geste ou dans un `@scope`, un
 * geste sous un `:not()` en liste ou autour d'un `:is()` ou d'un `:where()`,
 * un sélecteur que le moteur refuse une fois le geste remplacé (Chromium les
 * accepte tous : un moteur qui refuse est simulé). Une seule par page : une
 * règle illisible en masque une autre.
 */
export function unreadableHeads(origin: string): string[] {
  return [
    `<link rel="stylesheet" href="${origin}/remote.css">`,
    '<style>.wrap { &:hover .veil { opacity: 1; } }</style>',
    '<style>.wrap:hover { .veil { opacity: 1; } }</style>',
    '<style>@scope (.wrap:hover) { .veil { opacity: 1; } }</style>',
    '<style>.wrap:not(:hover, :focus-within) .veil { opacity: 0; }</style>',
    '<style>.wrap:not(:is(:hover, :focus-within)) .veil { opacity: 0; }</style>',
    '<style>.veil:not(:where(:hover)) { opacity: 0; }</style>',
    `<script>
        const matches = Element.prototype.matches;
        Element.prototype.matches = function (selector) {
          if (selector.includes(':is(*)')) throw new SyntaxError('refused');
          return matches.call(this, selector);
        };
      </script><style>.elsewhere:hover .other { opacity: 1; }</style>`,
  ];
}

/**
 * Un `@import` posé une fois la page chargée (avant, il retiendrait le
 * chargement), vers une feuille qui ne répond pas : en attente pendant toute
 * la lecture.
 */
export function pendingImportHead(origin: string): string {
  return `<script>addEventListener('load', () => {
    const style = document.createElement('style');
    style.textContent = '@import url("${origin}/slow.css");';
    document.head.append(style);
  });</script>`;
}

/**
 * Des feuilles servies sur `localhost`, une autre origine que `127.0.0.1` où
 * sont servies les pages, sans CORS : illisibles de la page. `/slow.css` ne
 * répond pas tant que le serveur n'est pas fermé.
 */
export async function serveStyles(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === '/slow.css') return;
    res.writeHead(200, { 'content-type': 'text/css' });
    res.end('.remote:hover .veil { opacity: 1; }');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
