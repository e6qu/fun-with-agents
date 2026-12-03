# @fwa/design

The design system of the web UI (DESIGN 32.1, 32.2, D57): tokens, a light and a
dark theme, and components in plain TypeScript and DOM. The web client
(`packages/ui/ui-web`) and the browser host's pages use it. The server sends
these sources to the browser as they are, with their types removed, so a
module here imports only other modules of this package, by relative path with
`.ts`.

## Layout

- `styles/tokens.css`: the tokens, as CSS custom properties on `:root`.
- `styles/components.css`: the styles of the components. They use tokens only.
- `src/pure`: code with no DOM. It reads the colour tokens and computes contrast
  (`contrast.ts`), lists the pairs that must meet it (`pairs.ts`), and holds the
  key handling of the tree and of roving focus (`keys.ts`) and the theme's boot
  script (`boot.ts`). `scripts/check-core.ts` keeps it pure.
- `src/dom`, `src/theme`, `src/components`: the DOM helpers, the theme button,
  and one module per component. The icons (`icons.ts`) are inline SVG, one
  set, drawn in `currentColor` and hidden from assistive technology.
- `stories`: one Storybook story per component.
- `test`: tests that need no browser. `test-a11y`: the tests in Chromium.

## Tokens

Every colour is `light-dark(#light, #dark)`, in lower-case six-digit hex, or a
`var()` of another colour token. The root's `color-scheme` is `light dark`, and
`data-theme="light"` or `"dark"` on the root fixes one theme. So the system's
choice is followed with no script, and the theme button only sets or removes
`data-theme`.

To add a colour token:

1. Declare it in `styles/tokens.css`.
2. Add every foreground and background pair it is used in to `src/pure/pairs.ts`.
   A pair is `text` (4.5:1), `large-text` (3:1) or `ui` (3:1). A token that is
   never read against another goes in `DECORATIVE`, with the reason.
3. Run `node --test packages/ui/design/test/tokens.test.ts`. It computes every pair
   in both themes from the stylesheet, and fails on a token no pair covers.

## Adding a component

1. Write it in `src/components/<name>.ts`, using `el`, `svg` and the other helpers
   in `src/dom/dom.ts`.
   - Follow the WAI-ARIA Authoring Practices pattern for what it is.
   - Give it an accessible name.
   - Draw its focus with `--color-focus` and `--focus-width`.
   - Keep its targets at least `--target-min` in each direction.
   - Never write a `style` attribute. The pages' content security policy refuses
     it, so set a computed value through the style object.
   - If it is redrawn from data, keep the focus with `keepFocus` or by key.
   - For a button with an icon and no text, use `iconButton` (or `makeIconButton`
     on a button in the page). Its name is its tooltip's text, so the two never
     differ. Keep the words on a button whose icon would not be clear on its own.
2. Export it from `src/index.ts`, and style it in `styles/components.css` with
   tokens only.
3. Add a story to one of the files in `stories`, and add its name to `EXPECTED` in
   `test-a11y/components.test.ts`.
4. Add keyboard tests for its pattern to that file.

## Testing

```bash
pnpm run typecheck          # includes this package's DOM code and stories
pnpm run test               # tokens, contrast and isolation
pnpm run test:a11y          # axe and the keyboard, in Chromium
pnpm run storybook:build    # the static Storybook, in build/storybook
pnpm --filter @fwa/design run storybook   # Storybook while working, on port 6006
```

`test:a11y` runs axe-core against WCAG 2.2 AA on every story, and on every view
of the web client, in the light and the dark scheme. It also checks:

- that Tab reaches every control, shows the focus and leaves again;
- each pattern's keys.

It needs the Chromium that the pinned Playwright runs. CI installs it with
`pnpm --filter @fwa/host-browser exec playwright install --with-deps --only-shell chromium`.
The tests do not need Storybook: they bundle the stories with esbuild and draw
them in a plain page.
