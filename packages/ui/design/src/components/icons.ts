// The icons (DESIGN 32.1): one small set, drawn here as inline SVG on a 24 by
// 24 grid, in the text's colour (`currentColor`), so that they follow the
// theme, a hover, a disabled state and forced colours like text does. No icon
// font and no symbol characters: a screen reader would read a character, and a
// font may be missing. An icon is decoration: it is hidden from assistive
// technology, and the control it is in is named in words (`iconButton`).

import { svg } from '../dom/dom.ts';

/** A shape of an icon: a path drawn with the stroke, or filled. */
interface Shape {
  readonly d: string;
  readonly fill?: boolean;
}

const ICONS = {
  /** A paper clip: attach files. */
  attach: [{ d: 'M20 11.5l-8.4 8.4a5.4 5.4 0 0 1-7.6-7.6l8.9-8.9a3.6 3.6 0 0 1 5.1 5.1l-8.8 8.8a1.8 1.8 0 0 1-2.5-2.5l8.1-8.1' }],
  /** An arrow pointing up: send. */
  send: [{ d: 'M12 19V5M6 11l6-6 6 6' }],
  /** A filled square: stop. */
  stop: [{ d: 'M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z', fill: true }],
  /** A cross: close, dismiss, remove. */
  close: [{ d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }],
  /** A waste bin: delete what is stored. */
  trash: [{ d: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5' }],
  /** A circular arrow: read again. */
  refresh: [{ d: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3' }, { d: 'M19.5 4v4.5H15' }],
  /** A panel at the left of a window: the list of agents. */
  panel: [{ d: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16' }],
  /** An arrowhead pointing right: something folded that opens. It turns down when open. */
  chevron: [{ d: 'M9.5 6.5 15 12l-5.5 5.5' }],
  /** A circle with a letter i: something to know. */
  info: [{ d: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 11v5.5' }, { d: 'M12 7a1.2 1.2 0 1 1 0 2.4A1.2 1.2 0 0 1 12 7z', fill: true }],
  /** A triangle with a bar: something to watch. */
  warning: [{ d: 'M12 3.8 21.5 20h-19zM12 9.5v5' }, { d: 'M12 16.3a1.2 1.2 0 1 1 0 2.4 1.2 1.2 0 0 1 0-2.4z', fill: true }],
  /** A circle with a cross: something failed. */
  error: [{ d: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM9 9l6 6M15 9l-6 6' }],
  /** Two sheets, one over the other: copy. */
  copy: [{ d: 'M9 9h10.5v11.5H9zM15 9V4H4.5v11.5H9' }],
  /** A sun: the light theme. */
  sun: [{ d: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4' }],
  /** A crescent moon: the dark theme. */
  moon: [{ d: 'M19.5 14.5A8 8 0 1 1 9.5 4.5a6.5 6.5 0 0 0 10 10z' }],
  /**
   * An apple, the fruit: a whole round body, a stem and a leaf. It stands for
   * the system's choice. It has no bite out of it, so that it is not mistaken
   * for any company's mark.
   */
  apple: [
    { d: 'M12 8.5c-1.6-1.2-5.1-1.3-6.4 1.5-1.3 2.9-.2 7.1 2.2 9.4 1.3 1.2 2.7 1.1 4.2.4 1.5.7 2.9.8 4.2-.4 2.4-2.3 3.5-6.5 2.2-9.4-1.3-2.8-4.8-2.7-6.4-1.5z' },
    { d: 'M12 8.5c0-2 .5-3.6 1.6-4.8' },
    { d: 'M13.2 6.2c1.1-1.7 3-2.4 4.8-2.1-.3 1.8-2 3.3-4.8 2.1z' },
  ],
  /** Boxes joined by a line: the agents. */
  agents: [{ d: 'M4 4h6v5H4zM14 10.5h6v5h-6zM14 17h6v4h-6zM7 9v10.5h7M7 13h7' }],
  /** A folder: the files. */
  files: [{ d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z' }],
  /** A window with a prompt: the terminal. */
  terminal: [{ d: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 10l3 2.5L7 15M12.5 15H17' }],
  /** A magnifying glass: find. */
  search: [{ d: 'M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zM15.5 15.5 20 20' }],
  /** A panel at the right of a window: the Review bar. */
  panelRight: [{ d: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM15 4v16' }],
  /** An arrow out of a box: open elsewhere. */
  external: [{ d: 'M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }],
  /** An arrow turning back: rewind. */
  rewind: [{ d: 'M4 5v5h5' }, { d: 'M5 10a7.5 7.5 0 1 1 1.4 6' }],
  /** A sheet with a plus and a minus: a diff. */
  diff: [{ d: 'M6 3h8l4 4v14H6zM9 10.5h6M12 7.5v6M9 17h6' }],
  /** A sheet with a folded corner: a file. */
  file: [{ d: 'M6 3h8l4 4v14H6zM14 3v4h4' }],
  /** A pin: keep. */
  pin: [{ d: 'M9 4h6l-1 5 3 3v2H7v-2l3-3zM12 14v6' }],
  /** A plus: add. */
  plus: [{ d: 'M12 5v14M5 12h14' }],
  /** Three dots: more. */
  more: [{ d: 'M5 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM12 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM19 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z', fill: true }],
  /** A speech bubble: the chat. */
  chat: [{ d: 'M4 5h16v11H9.5L5 20v-4H4z' }],
  /** Four lines: how dense the conversation is. */
  density: [{ d: 'M4 6h16M4 10h16M4 14h16M4 18h16' }],
  /** Lines and an arrow: when a message is delivered. */
  queue: [{ d: 'M4 7h11M4 12h11M4 17h7M17 14l3 3-3 3' }],
  /** Two boxes joined: a graph. */
  graph: [{ d: 'M4 5h5v5H4zM15 14h5v5h-5zM6.5 10v4a2.5 2.5 0 0 0 2.5 2.5h6' }],
  /** A sheet of lines: logs. */
  logs: [{ d: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5' }],
  /** A pulse: traces. */
  pulse: [{ d: 'M3 12h4l2-6 4 12 2-6h6' }],
  /** Bars: metrics. */
  bars: [{ d: 'M5 20V11M10 20V5M15 20v-8M20 20v-4' }],
  /** A gauge: usage. */
  gauge: [{ d: 'M4 16a8 8 0 1 1 16 0' }, { d: 'M12 16l4-5' }],
  /** Corners pointing out: maximize. */
  maximize: [{ d: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5' }],
  /** Corners pointing in: restore. */
  restore: [{ d: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' }],
  /** A speech bubble with a line: go to the call. */
  goto: [{ d: 'M4 5h16v11H9.5L5 20v-4H4z' }, { d: 'M9 10.5h6' }],
  /** A clock with an arrow back round it: past sessions. */
  sessions: [{ d: 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4 4v3.5h3.5' }, { d: 'M12 8v4l2.5 2' }],
  /** A box: a workspace, the working tree its sessions share. */
  workspace: [{ d: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9' }],
} as const satisfies { readonly [name: string]: readonly Shape[] };

export type IconName = keyof typeof ICONS;

export const ICON_NAMES: readonly IconName[] = [
  'attach', 'send', 'stop', 'close', 'trash', 'refresh', 'panel', 'chevron', 'info', 'warning', 'error', 'copy', 'sun', 'moon', 'apple',
  'agents', 'files', 'terminal', 'search', 'panelRight', 'external', 'rewind', 'diff', 'file', 'pin', 'plus', 'more', 'chat', 'density',
  'queue', 'graph', 'logs', 'pulse', 'bars', 'gauge', 'maximize', 'restore', 'goto', 'sessions', 'workspace',
];

/** An icon, hidden from assistive technology: what it means is said by the control it is in. */
export function icon(name: IconName): SVGSVGElement {
  const shapes: readonly Shape[] = ICONS[name];
  const drawn = svg('svg', { class: `fwa-icon fwa-icon--${name}`, viewBox: '0 0 24 24', width: '20', height: '20', 'aria-hidden': 'true', focusable: 'false', 'data-icon': name });
  for (const shape of shapes) {
    drawn.append(svg('path', shape.fill === true ? { d: shape.d, fill: 'currentColor', stroke: 'none' } : { d: shape.d }));
  }
  return drawn;
}
