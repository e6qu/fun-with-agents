// The theme button's cycle (DESIGN 32.1): each press goes from the system's
// choice to light, to dark, and back to the system's, and the button says the
// choice shown and what a press does.

export type ThemeChoice = 'light' | 'dark' | 'system';

export const THEME_CYCLE: readonly ThemeChoice[] = ['system', 'light', 'dark'];

export function isThemeChoice(value: string | null): value is ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** The choice a press of the theme button makes. */
export function nextTheme(choice: ThemeChoice): ThemeChoice {
  switch (choice) {
    case 'system':
      return 'light';
    case 'light':
      return 'dark';
    case 'dark':
      return 'system';
  }
}

/** The button's accessible name and tooltip: the choice shown, and what a press does. */
export function themeButtonLabel(choice: ThemeChoice): string {
  return `Theme: ${choice}. Switch to ${nextTheme(choice)}`;
}
