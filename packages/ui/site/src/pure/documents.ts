// The documents the site publishes (DESIGN 32.4), and how a link written for
// GitHub becomes a link on the site. A document links to another by its path
// in the repository (`docs/DESIGN.md#20-workflows`), which GitHub shows as it
// is; the site turns that into the other page's path, relative to the page it
// is on, because the site is served under a path of its own
// (`https://<owner>.github.io/<repository>/`). A link to any other file of the
// repository goes to that file on GitHub.

export const REPOSITORY_URL = 'https://github.com/e6qu/fun-with-agents';

/** The branch the site is built from, for links to files the site does not publish. */
export const BRANCH = 'main';

export interface SiteDocument {
  /** The Markdown file, relative to the repository's root. */
  readonly source: string;
  /** Where the site writes its page, relative to the site's root. */
  readonly page: string;
  /** The name in the documents' navigation. */
  readonly title: string;
  /** One line under the name, in the list of documents. */
  readonly summary: string;
}

export const DOCUMENTS: readonly SiteDocument[] = [
  { source: 'README.md', page: 'docs/index.html', title: 'Overview', summary: 'What this is, the headline features, and a quick start.' },
  { source: 'docs/USAGE.md', page: 'docs/usage.html', title: 'Usage', summary: 'The command line in detail: projects, snapshots, sandboxes, decisions, interfaces, logs.' },
  { source: 'docs/HARNESS.md', page: 'docs/harness.html', title: 'Harness', summary: 'How the harness is assembled, and how its parts mix and match with other harnesses, pi among them.' },
  { source: 'docs/ARCHITECTURE.md', page: 'docs/architecture.html', title: 'Architecture', summary: 'How the code works: the actors, the loop, subagents and mail, and recovery from a crash.' },
  { source: 'docs/INTEROP.md', page: 'docs/interop.html', title: 'Interop', summary: 'Mixing and matching with opencode, pi, Qwen Code, Codex CLI and Claude Code: worked examples, what was verified, the gaps.' },
  { source: 'CONTRIBUTING.md', page: 'docs/contributing.html', title: 'Contributing', summary: 'Set-up, house rules, checks, and how to add things.' },
  { source: 'docs/DESIGN.md', page: 'docs/design.html', title: 'Design', summary: 'The requirements and the design: the source of truth.' },
  { source: 'docs/STATUS.md', page: 'docs/status.html', title: 'Status', summary: 'What is built, what departs from the design, and what is not verified.' },
  { source: 'docs/CONTAINMENT.md', page: 'docs/containment.html', title: 'Containment', summary: 'What the sandbox contains, and how to check it.' },
  { source: 'docs/SECURITY-REVIEW.md', page: 'docs/security-review.html', title: 'Security review', summary: 'The security review and its findings.' },
];

export type Link =
  | { readonly kind: 'External'; readonly href: string }
  | { readonly kind: 'Anchor'; readonly anchor: string }
  | { readonly kind: 'Document'; readonly document: SiteDocument; readonly anchor: string | undefined }
  | { readonly kind: 'Repository'; readonly path: string; readonly anchor: string | undefined };

/** Joins a relative path to the directory of `from`, resolving `.` and `..`; undefined when it climbs above the root. */
export function resolvePath(from: string, relativePath: string): string | undefined {
  const parts = relativePath.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of relativePath.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/** The path from the page `from` to the page `to`, both relative to the site's root. */
export function relativeHref(from: string, to: string): string {
  const fromParts = from.split('/').slice(0, -1);
  const toParts = to.split('/');
  let shared = 0;
  while (shared < fromParts.length && shared < toParts.length - 1 && fromParts[shared] === toParts[shared]) shared += 1;
  const up = fromParts.slice(shared).map(() => '..');
  const href = [...up, ...toParts.slice(shared)].join('/');
  return href === '' ? './' : href;
}

/** What a link in the Markdown file `source` points at. */
export function classify(source: string, href: string): Link {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { kind: 'External', href };
  if (href.startsWith('#')) return { kind: 'Anchor', anchor: decodeURIComponent(href.slice(1)) };
  const hash = href.indexOf('#');
  const pathPart = hash === -1 ? href : href.slice(0, hash);
  const anchor = hash === -1 ? undefined : decodeURIComponent(href.slice(hash + 1));
  const path = resolvePath(source, decodeURIComponent(pathPart));
  if (path === undefined) return { kind: 'External', href };
  const document = DOCUMENTS.find((candidate) => candidate.source === path);
  if (document !== undefined) return { kind: 'Document', document, anchor };
  return { kind: 'Repository', path, anchor };
}

/** The href the site writes for a link of the page `page`. */
export function siteHref(page: string, link: Link): string {
  switch (link.kind) {
    case 'External':
      return link.href;
    case 'Anchor':
      return `#${encodeURIComponent(link.anchor)}`;
    case 'Document':
      return `${relativeHref(page, link.document.page)}${link.anchor === undefined ? '' : `#${encodeURIComponent(link.anchor)}`}`;
    case 'Repository':
      // A directory or a file: GitHub shows either under `tree`, and redirects a file there to `blob`.
      return `${REPOSITORY_URL}/tree/${BRANCH}/${link.path.split('/').map(encodeURIComponent).join('/')}${link.anchor === undefined ? '' : `#${encodeURIComponent(link.anchor)}`}`;
  }
}
