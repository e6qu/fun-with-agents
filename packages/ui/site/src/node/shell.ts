// The frame every page of the site shares (DESIGN 32.4): the head with the
// theme's boot script and the page's policy, the skip link, the header with the
// site's navigation and the theme button, and the footer. Paths are relative to
// the page, because the site is served under a path of its own.

import { createHash } from 'node:crypto';
import { THEME_BOOT_SCRIPT } from '@fwa/design/pure';
import { REPOSITORY_URL, relativeHref } from '../pure/documents.ts';
import { escapeHtml } from './markdown.ts';

export const SITE_NAME = 'fun-with-agents';

export type Section = 'home' | 'docs';

export interface PageFrame {
  /** Where the page is written, relative to the site's root. */
  readonly page: string;
  readonly title: string;
  readonly description: string;
  readonly section: Section;
  /** The page's main content, inside `<main>`. */
  readonly main: string;
  /** Navigation beside the main content, if any. */
  readonly aside: string | undefined;
  /** Whether the page has diagrams, and so loads the renderer. */
  readonly diagrams: boolean;
}

const BOOT_HASH = `sha256-${createHash('sha256').update(THEME_BOOT_SCRIPT).digest('base64')}`;

/**
 * The page's policy. Scripts come only from the site, but for the theme's boot
 * script, named by its hash. Styles may be inline because the diagrams'
 * renderer writes its SVG with style attributes; nothing else on the site does.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' '${BOOT_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function navLink(page: string, target: string, label: string, current: boolean): string {
  return `<li><a href="${escapeHtml(relativeHref(page, target))}"${current ? ' aria-current="page"' : ''}>${label}</a></li>`;
}

export function renderPage(frame: PageFrame): string {
  const asset = (name: string): string => escapeHtml(relativeHref(frame.page, `assets/${name}`));
  const title = frame.section === 'home' ? `${SITE_NAME}: ${frame.title}` : `${frame.title} · ${SITE_NAME}`;
  const layout = frame.aside === undefined ? 'site-layout site-layout--single' : 'site-layout';
  return `<!doctype html>
<html lang="en"${frame.diagrams ? ` data-diagrams="${asset('mermaid.min.js')}"` : ''}>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">
<script>${THEME_BOOT_SCRIPT}</script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${escapeHtml(frame.description)}">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${asset('tokens.css')}">
<link rel="stylesheet" href="${asset('components.css')}">
<link rel="stylesheet" href="${asset('site.css')}">
<script defer src="${asset('site.js')}"></script>
</head>
<body>
<a class="fwa-skip-link" href="#main">Skip to content</a>
<header class="site-header">
<a class="site-brand" href="${escapeHtml(relativeHref(frame.page, 'index.html'))}">${SITE_NAME}</a>
<nav class="site-nav" aria-label="Site">
<ul>
${navLink(frame.page, 'index.html', 'Home', frame.section === 'home')}
${navLink(frame.page, 'docs/index.html', 'Docs', frame.section === 'docs')}
${navLink(frame.page, 'demo/index.html', 'Demo', false)}
${navLink(frame.page, 'storybook/index.html', 'Storybook', false)}
<li><a href="${REPOSITORY_URL}">Source on GitHub</a></li>
</ul>
</nav>
<div class="site-theme" id="site-theme"></div>
</header>
<div class="${layout}">
${frame.aside ?? ''}
<main id="main" class="site-main" tabindex="-1">
${frame.main}
</main>
</div>
<footer class="site-footer">
<p>MIT licence, copyright Adrian Mârza. <a href="${REPOSITORY_URL}">Source on GitHub</a>.</p>
</footer>
</body>
</html>
`;
}
