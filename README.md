# pi-pism-frame

A [pi](https://pi.dev) extension that **frames your session** — a colored, named
header pinned to the top of the window, a status bar, and the terminal tab title — so you always know
which session you're in. Built to pair with [pism](https://github.com/vandlol/pism)'s
memorable session names, but it works on its own too.

```
▐ ⬢ calm-otter  ·  mac  (full-width colored band, pinned) ▌
  … your pi conversation …
                                              ⬢ calm-otter · mac
```

No forced box, no fighting pi's TUI — it decorates the official header, footer
and title surfaces and nothing else. **You pick the style and color.**

---

## Install

From git (works today, no npm account needed) — pin a released tag:

```sh
pi install git:github.com/argium/pi-pism-frame
```

From npm (stable releases, once published):

```sh
pi install npm:pi-pism-frame
```

Or drop a built copy in `~/.pi/agent/extensions/`, or load it ad-hoc for a run:

```sh
pi -e ./dist/index.js
```

> Stable releases ship to npm; pre-releases are git-only (`…@<tag>`). See
> [CONTRIBUTING.md](CONTRIBUTING.md) for the release model.

The frame appears when Pi has a session name, a fallback name is configured, or you supply a temporary name with `/pism-frame`.

---

## Configure

Add a `pismFrame` object to Pi's user settings (`~/.pi/agent/settings.json`) or project settings (`.pi/settings.json`). The extension reads Pi's merged settings on session start or reload. A trusted project's settings override user settings for the same key. For a pinned header without the bottom status bar:

```json
{
  "pismFrame": { "style": "header" }
}
```

| Key | Meaning | Default |
|---|---|---|
| `style` | Which frame elements to show (below) | `full` |
| `color` | Pastel name, theme colour, hex, or `auto` | `auto` |
| `icon` | Glyph before the name | `⬢` |
| `name` | Fallback when Pi hasn't named the session | Launcher's `PISM_SESSION_NAME`, if supplied |
| `host` | Optional host label | Launcher's `PISM_HOST`, if supplied |

Move any former `PISM_FRAME_STYLE`, `PISM_FRAME_COLOR` and `PISM_FRAME_ICON` preferences into this block. In-session commands don't write settings. `/pism-frame reset` clears the temporary name and resumes following Pi's session name.

**Styles** (you choose — there is deliberately no full-screen rectangle):

- `full` — pinned header + status bar + terminal title
- `header` — pinned header + title
- `bar` — status bar + title
- `title` — terminal title only
- `off` — nothing

### Colors

`pismFrame.color` (or the color token to `/pism-frame`) accepts, in priority
order:

1. **A curated pastel name** — 32 modern pastels, each with a hand-tuned,
   high-contrast text color (all verified **WCAG AAA** in truecolor, **AA** after
   256-color quantization), so bar text is always readable:

   ```
   rose  coral  salmon  peach  apricot  amber  honey  gold
   lemon citron lime    fern   green    sage   mint   emerald
   teal  aqua   cyan    sky    azure    cerulean blue  denim
   indigo violet grape  plum   orchid   magenta fuchsia blush
   ```

2. **A pi theme color** — `accent`, `warning`, `success`, `error`, `muted`, … —
   mapped through the active theme.
3. **A hex value** — `#c96442` (truecolor; nearest 256 on 256-color terminals),
   with black/white text chosen by luminance.

The default is **`auto`**: each session *name* deterministically maps to one of
the 32 pastels, so different sessions get different (readable) colors for free.

### Change it live

```
/pism-frame                 show current style
/pism-frame bar             switch to the status-bar style
/pism-frame header rose     header style in the rose pastel
/pism-frame bar #c96442     bar style in a custom hex color
/pism-frame off             hide the frame
```

---

## How it pairs with pism

[pism](https://github.com/vandlol/pism) gives every session a memorable
`adjective-noun` name (e.g. `calm-otter`). When it launches pi it can export
`PISM_SESSION_NAME` / `PISM_HOST`, and this extension turns that
into an always-visible header/bar/title — so when you switch between sessions
(even across hosts) you can see exactly where you landed, without running any
command.

Without pism, name the session in Pi or configure `pismFrame.name`.

---

## Develop

Requires Node ≥ 22.19.

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # node:test via tsx
npm run build       # tsup -> dist/index.js (+ .d.ts)
npm run check       # typecheck + test + build
```

The extension imports the pi SDK **types only**, so the runtime bundle has zero
dependencies — it's a single small ESM file.

Built against `@earendil-works/pi-coding-agent` (pi) using the official
`ExtensionUIContext` surface: `setHeader`, `setStatus`, `setTitle`.

---

## License

MIT © vandlol
