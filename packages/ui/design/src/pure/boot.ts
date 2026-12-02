// The script that applies a stored theme before the first paint (DESIGN 32.1).
// It is here, apart from the theme's DOM code, so that the servers and the
// tests can read it without a document.

/** Where the reader's choice of theme is kept, in `localStorage`. */
export const THEME_KEY = 'fwa.theme';

/**
 * The script a page puts first in its head, inline, so that a stored choice
 * is applied before anything is drawn. A page's policy allows it by its hash;
 * `test/theme.test.ts` checks that the web client's page carries exactly this.
 */
export const THEME_BOOT_SCRIPT = 'try{var t=localStorage.getItem("fwa.theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}';
