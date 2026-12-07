// The site's script (DESIGN 32.4): the theme button of the design system at the
// right of the header, and the diagrams. A page with diagrams names the renderer in
// `data-diagrams` on its root; the script loads it from the site itself and
// draws each figure in the colours of the theme shown, and draws them again
// when the theme changes. Each diagram's text alternative is its own
// `accTitle` and `accDescr`, which the renderer writes into the SVG as its
// title and description; the source stays in the page as text.

import { THEME_EVENT, resolvedTheme, themeButton } from '@fwa/design';

/** The part of the renderer's interface the site uses. */
interface Renderer {
  initialize(config: {
    readonly startOnLoad: boolean;
    readonly securityLevel: 'strict';
    readonly theme: 'base';
    readonly darkMode: boolean;
    readonly fontFamily: string;
    readonly sequence: { readonly useMaxWidth: boolean; readonly width: number; readonly actorMargin: number; readonly mirrorActors: boolean };
    readonly themeVariables: { readonly [name: string]: string | boolean };
  }): void;
  render(id: string, text: string): Promise<{ readonly svg: string }>;
}

declare global {
  // Set by the renderer's script, once it has loaded.
  var mermaid: Renderer | undefined;
}

function mountThemeButton(): void {
  const slot = document.getElementById('site-theme');
  if (slot === null) throw new Error('the page has no place for the theme button (#site-theme)');
  slot.append(themeButton());
}

/** A colour token as the theme shown resolves it, in a form the renderer reads (`rgb(...)`). */
function tokenColour(name: string): string {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

function themeVariables(): { readonly [name: string]: string | boolean } {
  const text = tokenColour('--color-text');
  const surface = tokenColour('--color-surface');
  const sunken = tokenColour('--color-surface-sunken');
  const border = tokenColour('--color-border-strong');
  const muted = tokenColour('--color-text-muted');
  const selected = tokenColour('--color-selected');
  return {
    darkMode: resolvedTheme() === 'dark',
    background: surface,
    mainBkg: sunken,
    primaryColor: sunken,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: selected,
    secondaryTextColor: text,
    secondaryBorderColor: border,
    tertiaryColor: surface,
    tertiaryTextColor: text,
    tertiaryBorderColor: border,
    textColor: text,
    nodeTextColor: text,
    titleColor: text,
    lineColor: muted,
    edgeLabelBackground: surface,
    clusterBkg: surface,
    clusterBorder: border,
    noteBkgColor: tokenColour('--color-warning-bg'),
    noteTextColor: text,
    noteBorderColor: tokenColour('--color-warning'),
    actorBkg: sunken,
    actorBorder: border,
    actorTextColor: text,
    actorLineColor: muted,
    signalColor: text,
    signalTextColor: text,
    labelBoxBkgColor: sunken,
    labelBoxBorderColor: border,
    labelTextColor: text,
    loopTextColor: text,
    activationBkgColor: selected,
    activationBorderColor: border,
    sequenceNumberColor: surface,
  };
}

let generation = 0;

async function drawDiagrams(renderer: Renderer, figures: readonly Element[]): Promise<void> {
  generation += 1;
  const drawing = generation;
  const font = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim();
  // A sequence diagram is wide; shrunk to the column its text would be too small to read, so it keeps its size and scrolls.
  renderer.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base', darkMode: resolvedTheme() === 'dark', fontFamily: font, sequence: { useMaxWidth: false, width: 104, actorMargin: 24, mirrorActors: false }, themeVariables: themeVariables() });
  for (const [index, figure] of figures.entries()) {
    const target = figure.querySelector('.site-diagram-drawing');
    const source = figure.querySelector('.site-diagram-source code')?.textContent;
    if (target === null || source === undefined || source === null) throw new Error('a diagram has no drawing or no source');
    try {
      const { svg } = await renderer.render(`site-diagram-${index}-${drawing}`, source);
      // A newer drawing (the theme changed meanwhile) wins.
      if (drawing !== generation) return;
      target.innerHTML = svg;
      target.setAttribute('data-diagram-status', 'drawn');
    } catch (error) {
      // A newer drawing wins over a failure too.
      if (drawing !== generation) return;
      // The reason goes to the console; the reader has the source below.
      target.textContent = "Couldn't draw the diagram";
      target.setAttribute('data-diagram-status', 'failed');
      console.error(error);
    }
  }
}

function startDiagrams(): void {
  const source = document.documentElement.getAttribute('data-diagrams');
  if (source === null) return;
  const figures = [...document.querySelectorAll('figure.site-diagram')];
  const script = document.createElement('script');
  script.src = source;
  script.addEventListener('error', () => {
    for (const figure of figures) {
      const target = figure.querySelector('.site-diagram-drawing');
      if (target !== null) {
        target.textContent = "Couldn't draw the diagram";
        target.setAttribute('data-diagram-status', 'failed');
      }
    }
  });
  script.addEventListener('load', () => {
    const renderer = globalThis.mermaid;
    if (renderer === undefined) throw new Error('the diagrams renderer loaded but defined no `mermaid`');
    const redraw = (): void => void drawDiagrams(renderer, figures);
    redraw();
    // Drawn again in the new colours when the reader picks a theme, or the system's changes.
    document.addEventListener(THEME_EVENT, redraw);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);
  });
  document.head.append(script);
}

/** The same width as the site's narrow layout (site.css, and the comment in tokens.css). */
const NARROW = '(max-width: 800px)';

/** On a narrow screen, the lists of documents and sections start closed, so the text is the first thing under the header. */
function foldNavigation(): void {
  if (!matchMedia(NARROW).matches) return;
  for (const details of document.querySelectorAll('.site-aside details')) details.removeAttribute('open');
}

mountThemeButton();
foldNavigation();
startDiagrams();
