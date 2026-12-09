// A session's addresses on the Cloudflare host (21.4): its page at
// `/sessions/<name>/`, and its socket at `/sessions/<name>/connect`. The
// agent's Worker routes by them, and the page reads its session from its own
// address. Pure: no I/O.

/** A session's name in an address: what the client protocol allows. */
const SESSION_NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}';

/** Where a session's object is asked for: `/sessions/<name>/connect`. */
export const SESSION_SOCKET_PATH = new RegExp(`^/sessions/(${SESSION_NAME})/connect$`);

/** A session's address, where its page is: `/sessions/<name>/`, or without the last slash, which is sent there. */
export const SESSION_PAGE_PATH = new RegExp(`^/sessions/(${SESSION_NAME})(/?)$`);

/** The session a page's address names, if it names one as it is served: with the last slash. */
export function sessionOfPage(pathname: string): string | undefined {
  const match = SESSION_PAGE_PATH.exec(pathname);
  return match !== null && match[2] === '/' ? match[1] : undefined;
}
