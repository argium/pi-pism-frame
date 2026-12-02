import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { paletteByName, type Pastel } from "./palette";

/**
 * Which pieces of chrome to show. The user chooses the style — no piece is
 * forced (there is deliberately no full-viewport rectangle; pi owns the
 * screen, so we decorate the header/footer/title instead).
 *
 *  - "full":   pinned header + status bar + terminal title
 *  - "header": pinned header + terminal title
 *  - "bar":    status bar + terminal title
 *  - "title":  terminal title only
 *  - "off":    nothing (extension stays dormant)
 */
export type FrameStyle = "full" | "header" | "bar" | "title" | "off";

const STYLES: FrameStyle[] = ["full", "header", "bar", "title", "off"];

/**
 * A resolved color:
 *  - "auto":   derive a stable pastel from the session name (default)
 *  - "pastel": one of the 32 curated pastels (readable text baked in)
 *  - "theme":  a named pi theme color
 *  - "rgb":    an arbitrary hex color
 */
export type FrameColor =
  | { kind: "auto" }
  | { kind: "pastel"; pastel: Pastel }
  | { kind: "theme"; name: ThemeColor }
  | { kind: "rgb"; r: number; g: number; b: number };

/** Theme color names a user may pick by name. */
const THEME_COLOR_NAMES: ThemeColor[] = [
  "accent",
  "success",
  "error",
  "warning",
  "muted",
  "dim",
  "text",
  "border",
  "borderAccent",
  "borderMuted",
];

export interface FrameConfig {
  /** Session name shown in the frame. Empty means the extension is dormant. */
  name: string;
  /** Optional host label (e.g. "mac", "local"); shown after the name. */
  host: string;
  style: FrameStyle;
  color: FrameColor;
  /** Glyph shown before the name. */
  icon: string;
  /** Look up the current branch's open pull request for the pinned header. */
  showPullRequest: boolean;
}

export function parseStyle(raw: string | undefined): FrameStyle {
  const v = (raw ?? "").trim().toLowerCase();
  return (STYLES as string[]).includes(v) ? (v as FrameStyle) : "full";
}

/** True when raw is an exact style word (unlike parseStyle, no "full" default). */
export function isStyleWord(raw: string): boolean {
  return (STYLES as string[]).includes(raw.trim().toLowerCase());
}

/** True when raw is a recognized color: a pastel name, theme color, or hex. */
export function isColorToken(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return (
    paletteByName(v) !== undefined ||
    (THEME_COLOR_NAMES as string[]).includes(v) ||
    parseHex(v) !== null
  );
}

/**
 * Parse a color spec, in priority order: a curated pastel name (e.g. "rose",
 * "sky"), a pi theme color name (e.g. "accent"), or a hex value. An empty or
 * unrecognized spec means "auto" — derive a stable pastel from the name.
 */
export function parseColor(raw: string | undefined): FrameColor {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return { kind: "auto" };
  const pastel = paletteByName(v);
  if (pastel) return { kind: "pastel", pastel };
  if ((THEME_COLOR_NAMES as string[]).includes(v)) {
    return { kind: "theme", name: v as ThemeColor };
  }
  const rgb = parseHex(v);
  if (rgb) return { kind: "rgb", ...rgb };
  return { kind: "auto" };
}

export function parseHex(raw: string): { r: number; g: number; b: number } | null {
  let h = raw.trim().toLowerCase();
  if (h.startsWith("#")) h = h.slice(1);
  if (/^[0-9a-f]{3}$/.test(h)) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (!/^[0-9a-f]{6}$/.test(h)) return null;
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

/** Read the pismFrame block of Pi's effective settings. Launch metadata supplies fallback labels only. */
export function configFromSettings(settings: unknown, env: NodeJS.ProcessEnv = process.env): FrameConfig {
  if (settings !== undefined && (!settings || typeof settings !== "object" || Array.isArray(settings))) {
    throw new Error("pismFrame must be an object in Pi settings.json");
  }
  function field(key: string): string | undefined {
    const value = (settings as Record<string, unknown> | undefined)?.[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`pismFrame.${key} must be a string`);
    return value.trim();
  }
  const style = field("style");
  const color = field("color");
  const showPullRequest = (settings as Record<string, unknown> | undefined)?.showPullRequest;
  if (showPullRequest !== undefined && typeof showPullRequest !== "boolean") {
    throw new Error("pismFrame.showPullRequest must be a boolean");
  }
  if (style !== undefined && !isStyleWord(style)) throw new Error(`Unknown pismFrame.style: ${style}`);
  if (color !== undefined && color !== "auto" && !isColorToken(color)) throw new Error(`Unknown pismFrame.color: ${color}`);
  return {
    name: field("name") ?? env.PISM_SESSION_NAME?.trim() ?? "",
    host: field("host") ?? env.PISM_HOST?.trim() ?? "",
    style: parseStyle(style),
    color: parseColor(color),
    icon: field("icon") ?? "⬢",
    showPullRequest: showPullRequest ?? true,
  };
}
