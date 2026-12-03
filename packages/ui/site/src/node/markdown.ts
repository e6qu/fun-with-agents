// Renders one document of the repository for the site (DESIGN 32.4) with
// `marked`. What it changes from plain rendering:
//   - headings get the anchors GitHub gives them, so links work on both;
//   - links are rewritten for the site (`../pure/documents.ts`);
//   - a `mermaid` block becomes a figure that the page's script draws, with the
//     source kept beside it as the text the reader can open;
//   - raw HTML in the Markdown is shown as text, never run: the documents have
//     none on purpose, and a stray `<file>` stays readable;
//   - wide tables and code blocks scroll on their own, and can be scrolled with
//     the keyboard.

import { Marked, Renderer } from 'marked';
import type { Tokens } from 'marked';
import { classify, siteHref } from '../pure/documents.ts';
import type { SiteDocument } from '../pure/documents.ts';
import { Slugger } from '../pure/slug.ts';

export interface Heading {
  readonly depth: number;
  readonly text: string;
  readonly id: string;
}

export interface RenderedDocument {
  /** The body of the page. */
  readonly html: string;
  /** The text of the first heading, the document's title. */
  readonly title: string;
  readonly headings: readonly Heading[];
  /** Every link as written in the Markdown, for the link check. */
  readonly links: readonly string[];
  /** How many diagrams the page has, so that only those pages load the renderer. */
  readonly diagrams: number;
}

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
]);

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ESCAPES.get(character) ?? character);
}

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#39;', "'"],
]);

/** The text a reader sees in a piece of rendered inline HTML: tags dropped, entities read. */
export function plainText(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES.get(entity) ?? entity);
}

class SiteRenderer extends Renderer {
  readonly #document: SiteDocument;
  readonly #slugger = new Slugger();
  readonly #tables = new Map<string, number>();
  readonly headings: Heading[] = [];
  readonly links: string[] = [];
  diagrams = 0;

  constructor(document: SiteDocument) {
    super();
    this.#document = document;
  }

  override heading({ tokens, depth }: Tokens.Heading): string {
    const inner = this.parser.parseInline(tokens);
    const text = plainText(inner);
    const id = this.#slugger.next(text);
    this.headings.push({ depth, text, id });
    return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
  }

  override link({ href, title, tokens }: Tokens.Link): string {
    this.links.push(href);
    const target = siteHref(this.#document.page, classify(this.#document.source, href));
    const titled = title === undefined || title === null ? '' : ` title="${escapeHtml(title)}"`;
    return `<a href="${escapeHtml(target)}"${titled}>${this.parser.parseInline(tokens)}</a>`;
  }

  override code({ text, lang }: Tokens.Code): string {
    if (lang === 'mermaid') {
      this.diagrams += 1;
      return [
        '<figure class="site-diagram">',
        '<div class="site-diagram-drawing" tabindex="0" data-diagram-status="waiting"><p class="site-diagram-note">The diagram is drawn by a script; its text is below.</p></div>',
        '<details class="site-diagram-source"><summary>The diagram as text</summary>',
        `<pre class="fwa-code" tabindex="0"><code>${escapeHtml(text)}</code></pre>`,
        '</details></figure>\n',
      ].join('');
    }
    const language = lang === undefined || lang === '' ? '' : ` data-language="${escapeHtml(lang)}"`;
    return `<pre class="fwa-code" tabindex="0"${language}><code>${escapeHtml(text)}</code></pre>\n`;
  }

  override html({ text }: Tokens.HTML | Tokens.Tag): string {
    return escapeHtml(text);
  }

  override table(token: Tokens.Table): string {
    // Named for the section it is in, and numbered when a section has more than one, so each region's name is its own.
    const section = this.headings.at(-1)?.text ?? this.#document.title;
    const count = (this.#tables.get(section) ?? 0) + 1;
    this.#tables.set(section, count);
    const name = `Table${count === 1 ? '' : ` ${count}`} in ${section}`;
    // The design system's table, so that the documents' tables read as the app's do.
    const table = super.table(token);
    if (!table.startsWith('<table>')) throw new Error(`a table was rendered as ${table.slice(0, 20)}, not a <table>`);
    return `<div class="fwa-table-scroll" tabindex="0" role="region" aria-label="${escapeHtml(name)}"><table class="fwa-table">${table.slice('<table>'.length)}</div>\n`;
  }
}

/** The headings, links and diagrams of any Markdown file of the repository, as the site would render it. */
export function outline(document: SiteDocument, markdown: string): Omit<RenderedDocument, 'title'> {
  const renderer = new SiteRenderer(document);
  // Given to `parse`, not to the constructor: `use` copies a renderer's methods
  // onto its own and would drop this one's state (the headings and links it collects).
  const marked = new Marked({ gfm: true, async: false });
  const html = marked.parse(markdown, { async: false, renderer });
  return { html, headings: renderer.headings, links: renderer.links, diagrams: renderer.diagrams };
}

/** Renders the Markdown of `document`. Fails if it has no title. */
export function renderDocument(document: SiteDocument, markdown: string): RenderedDocument {
  const rendered = outline(document, markdown);
  const first = rendered.headings[0];
  if (first === undefined || first.depth !== 1) throw new Error(`${document.source} does not start with a heading of level 1`);
  return { ...rendered, title: first.text };
}
