import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  hyperlink, replaceControlCharacters, truncateToWidth, visibleWidth, type Component,
} from "@earendil-works/pi-tui";
import type { FrameConfig } from "./config";
import { paletteForName, type Pastel, type RGB } from "./palette";
import type { PullRequest } from "./pull-request";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const GITHUB_LOGO = "\uF09B";
const AZURE_DEVOPS_LOGO = "\uEBE8";
const DAY_MS = 86_400_000;
const MIN_NAME_COLUMNS = 20;

/** Visible width of a plain (un-styled) string, counting code points. */
export function plainWidth(s: string): number {
  return Array.from(s).length;
}

/** Map an 8-bit RGB channel triple to the nearest xterm-256 palette index. */
export function rgbTo256([r, g, b]: RGB): number {
  const toCube = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.round((v - 35) / 40));
  const ri = toCube(r);
  const gi = toCube(g);
  const bi = toCube(b);
  const cube = 16 + 36 * ri + 6 * gi + bi;
  // Consider the grayscale ramp too, pick whichever is closer.
  const gray = Math.round((r + g + b) / 3);
  const grayIdx = gray < 8 ? 16 : gray > 238 ? 231 : 232 + Math.round((gray - 8) / 10);
  const cubeVal = [ri, gi, bi].map((i) => (i === 0 ? 0 : 55 + i * 40));
  const dCube = (cubeVal[0] - r) ** 2 + (cubeVal[1] - g) ** 2 + (cubeVal[2] - b) ** 2;
  const dGray = 3 * ((gray - r) ** 2 + (gray - g) ** 2 + (gray - b) ** 2) / 3;
  return dGray < dCube ? grayIdx : cube;
}

/** Foreground SGR for an RGB color (truecolor or nearest 256). */
export function fgSGR(rgb: RGB, truecolor: boolean): string {
  return truecolor ? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[38;5;${rgbTo256(rgb)}m`;
}

/** Background SGR for an RGB color (truecolor or nearest 256). */
export function bgSGR(rgb: RGB, truecolor: boolean): string {
  return truecolor ? `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[48;5;${rgbTo256(rgb)}m`;
}

/** Black/white text SGR for an arbitrary background RGB (relative luminance). */
export function textForRGB([r, g, b]: RGB, truecolor: boolean): string {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum > 140 ? fgSGR([0, 0, 0], truecolor) : fgSGR([255, 255, 255], truecolor);
}

/** The pastel backing a config, or null for theme/rgb colors. */
export function resolvePastel(cfg: FrameConfig): Pastel | null {
  if (cfg.color.kind === "pastel") return cfg.color.pastel;
  if (cfg.color.kind === "auto") return paletteForName(cfg.name || "pism");
  return null;
}

/** Background and foreground SGR for the frame surfaces (bar and pinned header). */
function frameColors(theme: Theme, cfg: FrameConfig): { bg: string; fg: string } {
  const truecolor = theme.getColorMode() === "truecolor";
  const pastel = resolvePastel(cfg);
  if (pastel) {
    return { bg: bgSGR(pastel.bg, truecolor), fg: fgSGR(pastel.fg, truecolor) };
  }
  if (cfg.color.kind === "rgb") {
    const rgb: RGB = [cfg.color.r, cfg.color.g, cfg.color.b];
    return { bg: bgSGR(rgb, truecolor), fg: textForRGB(rgb, truecolor) };
  }
  // Named theme color: flip its fg ansi to a background, pick contrasting text.
  const name = cfg.color.kind === "theme" ? cfg.color.name : "accent";
  const bg = theme.getFgAnsi(name).replace("[38;", "[48;");
  const m = bg.match(/48;2;(\d+);(\d+);(\d+)/);
  const fg = m
    ? textForRGB([Number(m[1]), Number(m[2]), Number(m[3])], truecolor)
    : fgSGR([255, 255, 255], truecolor);
  return { bg, fg };
}

/** Build the frame label, reserving room for the PR number before fitting the detail. */
function labelText(cfg: FrameConfig, width: number, pr?: PullRequest): string {
  let name = replaceControlCharacters(`${cfg.icon} ${cfg.name}`);
  const host = cfg.host ? `  ·  ${replaceControlCharacters(cfg.host)}` : "";
  if (!pr) return name + host;
  const label = pr.service === "github"
    ? `${GITHUB_LOGO} ${hyperlink(`#${pr.number}`, pr.url)}`
    : `${AZURE_DEVOPS_LOGO} ${hyperlink(`!${pr.number}`, pr.url)}`;
  const suffix = ` · ${label}`;
  const nameWidth = width - visibleWidth(suffix);
  if (nameWidth < 1) return name + host;
  let detail = "";
  const roomForDetail = nameWidth - Math.min(visibleWidth(name), MIN_NAME_COLUMNS);
  const addDetail = (text: string): boolean => {
    if (detail.length + text.length > roomForDetail) return false;
    detail += text;
    return true;
  };
  if (pr.build) {
    const { state, count } = pr.build;
    addDetail(`  ${count === 1 ? "build" : `${count} builds`} ${state}`);
  }
  const comments = pr.comments;
  if (comments) {
    const count = `  ${comments.count} open ${comments.count === 1 ? "comment" : "comments"}`;
    const days = comments.newest === undefined ? undefined
      : Math.max(0, Math.floor((Date.now() - comments.newest) / DAY_MS));
    const age = days === undefined ? "" : days === 0 ? " from today"
      : ` from ${days} ${days === 1 ? "day" : "days"} ago`;
    if (addDetail(count)) addDetail(age);
  }
  name = truncateToWidth(name, nameWidth - detail.length, "…");
  return name + suffix + detail + host;
}

/** One full-width row of `text` (left-aligned, clipped to `width`) on the frame colors. */
function paintedRow(colors: { bg: string; fg: string }, text: string, width: number, bold = false): string {
  const paint = `${colors.bg}${colors.fg}${bold ? BOLD : ""}`;
  // truncateToWidth ends a clipped name with a reset, which would drop the background for the PR link after it.
  const row = truncateToWidth(text, width, "", true).replaceAll(RESET, `${RESET}${paint}`);
  return `${paint}${row}${RESET}`;
}

/**
 * Status bar: a full-width colored strip carrying the icon, name and host,
 * padded across the whole width so it reads as a bar. Pastel/auto colors use
 * their baked-in AAA-contrast text; theme/hex colors compute a black/white
 * text from luminance.
 */
export function barLines(theme: Theme, cfg: FrameConfig, width: number): string[] {
  if (width <= 0) return [""];
  return [paintedRow(frameColors(theme, cfg), ` ${labelText(cfg, width - 1)} `, width)];
}

/** Rows the pinned header occupies: padding, label, padding, margin. */
export const HEADER_ROWS = 4;

/**
 * Pinned header: a full-width colored band — a padding row, the bold label
 * (indented), a padding row — followed by one unpainted margin row. Pure given a theme + width.
 */
export function headerLines(theme: Theme, cfg: FrameConfig, width: number, pr?: PullRequest): string[] {
  if (width <= 0) return Array(HEADER_ROWS).fill("");
  const colors = frameColors(theme, cfg);
  return [
    paintedRow(colors, "", width),
    paintedRow(colors, `  ${labelText(cfg, width - 2, pr)}`, width, true),
    paintedRow(colors, "", width),
    " ".repeat(width),
  ];
}

/** Terminal window/tab title (plain text, no escapes). */
export function titleText(cfg: FrameConfig): string {
  const who = cfg.host && cfg.host !== "local" ? `${cfg.host}:${cfg.name}` : cfg.name;
  return `pism: ${who}`;
}

/** The pinned header, drawn as an overlay so it stays put while the transcript scrolls. */
export function headerComponent(
  theme: Theme, cfg: FrameConfig, getPullRequest: () => PullRequest | undefined,
): Component {
  return {
    render(width: number): string[] {
      return headerLines(theme, cfg, width, getPullRequest());
    },
    invalidate(): void {},
  };
}

/** Blank rows in pi's header slot so the transcript starts below the pinned header. */
export function headerSpacer(): Component {
  return {
    render(): string[] {
      return Array(HEADER_ROWS).fill("");
    },
    invalidate(): void {},
  };
}

/** A full-width bar Component for ctx.ui.setWidget. */
export function barComponent(theme: Theme, cfg: FrameConfig): Component {
  return {
    render(width: number): string[] {
      return barLines(theme, cfg, width);
    },
    invalidate(): void {},
  };
}
