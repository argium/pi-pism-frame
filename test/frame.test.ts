import assert from "node:assert/strict";
import { test } from "node:test";
import { getOsc8LinkAtColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { configFromSettings, parseColor, parseHex, parseStyle } from "../src/config";
import { barLines, HEADER_ROWS, headerLines, plainWidth, rgbTo256, titleText } from "../src/frame";
import { PALETTE, paletteForName, type RGB } from "../src/palette";

// A stand-in for the pi Theme with the methods the frame uses.
const fakeTheme = (mode: "truecolor" | "256color" = "truecolor") => ({
  fg: (color: string, text: string) => `<${color}>${text}</>`,
  getColorMode: () => mode,
  getFgAnsi: (color: string) =>
    color === "accent" ? "\x1b[38;2;10;20;30m" : "\x1b[38;5;109m",
});

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function contrast(a: RGB, b: RGB): number {
  const lum = ([r, g, b]: RGB) => {
    const c = [r, g, b].map((v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const L1 = lum(a);
  const L2 = lum(b);
  const hi = Math.max(L1, L2);
  const lo = Math.min(L1, L2);
  return (hi + 0.05) / (lo + 0.05);
}

test("palette has 32 entries, all AAA contrast", () => {
  assert.equal(PALETTE.length, 32);
  for (const p of PALETTE) {
    const c = contrast(p.bg, p.fg);
    assert.ok(c >= 7, `${p.name} contrast ${c.toFixed(2)} < 7`);
  }
});

test("paletteForName is deterministic and in-range", () => {
  const a = paletteForName("calm-otter");
  const b = paletteForName("calm-otter");
  assert.equal(a.name, b.name);
  assert.ok(PALETTE.includes(a));
});

test("parseStyle accepts known styles, defaults to full", () => {
  assert.equal(parseStyle("bar"), "bar");
  assert.equal(parseStyle("OFF"), "off");
  assert.equal(parseStyle("nonsense"), "full");
});

test("parseHex handles #rrggbb, rrggbb and shorthand", () => {
  assert.deepEqual(parseHex("#c96442"), { r: 0xc9, g: 0x64, b: 0x42 });
  assert.deepEqual(parseHex("#abc"), { r: 0xaa, g: 0xbb, b: 0xcc });
  assert.equal(parseHex("nope"), null);
});

test("parseColor: pastel name > theme name > hex > auto", () => {
  assert.deepEqual(parseColor("rose"), { kind: "pastel", pastel: PALETTE.find((p) => p.name === "rose") });
  assert.deepEqual(parseColor("warning"), { kind: "theme", name: "warning" });
  assert.deepEqual(parseColor("#010203"), { kind: "rgb", r: 1, g: 2, b: 3 });
  assert.deepEqual(parseColor(""), { kind: "auto" });
  assert.deepEqual(parseColor("totally-unknown"), { kind: "auto" });
});

test("configFromSettings default color is auto (per-name pastel)", () => {
  const cfg = configFromSettings({ name: "calm-otter" });
  assert.deepEqual(cfg.color, { kind: "auto" });
});

test("rgbTo256 maps primaries sensibly", () => {
  assert.equal(rgbTo256([0, 0, 0]), 16);
  assert.equal(rgbTo256([255, 255, 255]), 231);
  assert.ok(rgbTo256([255, 0, 0]) >= 16);
});

test("barLines: empty when no prompt is running", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "x", color: "rose" });
  assert.deepEqual(barLines(t, cfg, 40), []);
  assert.deepEqual(barLines(t, cfg, 40, "   \n  "), []);
});

test("barLines: pastel tints toward black with legible pastel text, padding, and margins", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "x", host: "mac", color: "rose" });
  const lines = barLines(t, cfg, 40, "Explain the frame layout");
  assert.equal(lines.length, 5); // margin, pad, content, pad, margin
  const rose = PALETTE.find((p) => p.name === "rose")!;
  const tinted: RGB = [Math.round(rose.bg[0] * 0.2), Math.round(rose.bg[1] * 0.2), Math.round(rose.bg[2] * 0.2)];
  assert.doesNotMatch(lines[0], /48;/);
  assert.doesNotMatch(lines[4], /48;/);
  assert.match(lines[1], new RegExp(`48;2;${tinted[0]};${tinted[1]};${tinted[2]}m`));
  assert.match(lines[3], new RegExp(`48;2;${tinted[0]};${tinted[1]};${tinted[2]}m`));
  const content = lines[2];
  assert.match(content, new RegExp(`48;2;${tinted[0]};${tinted[1]};${tinted[2]}m`));
  assert.match(content, new RegExp(`38;2;${rose.bg[0]};${rose.bg[1]};${rose.bg[2]}m`));
  assert.match(content, /\x1b\[0m$/);
  assert.ok(contrast(tinted, rose.bg) >= 7, "tinted bar keeps AAA contrast");
  for (const row of lines) assert.equal(plainWidth(stripAnsi(row)), 40);
  assert.match(stripAnsi(content), /^  Explain the frame layout\s+$/);
});

test("barLines: 256-color mode emits 5-bit codes", () => {
  const t = fakeTheme("256color") as never;
  const cfg = configFromSettings({ name: "x", color: "sky" });
  const content = barLines(t, cfg, 20, "hello")[2];
  assert.match(content, /48;5;\d+m/);
  assert.match(content, /38;5;\d+m/);
});

test("barLines: arbitrary hex tints toward black and uses legible light text", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "x", color: "#f0f0f0" });
  const content = barLines(t, cfg, 20, "hello")[2];
  assert.match(content, /48;2;48;48;48m/);
  assert.match(content, /38;2;255;255;255m/); // darkened bg -> white text
});

test("barLines: wraps and truncates prompts to 3 lines with ellipsis", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "x", color: "sky" });
  const lines = barLines(t, cfg, 24, "line one\nline two\nline three\nline four");
  assert.equal(lines.length, 7); // margin, pad, 3 content lines, pad, margin
  const visible = lines.map((l) => stripAnsi(l));
  for (const row of visible) assert.equal(plainWidth(row), 24);
  assert.match(visible[2], /^  line one\s+$/);
  assert.match(visible[3], /^  line two\s+$/);
  assert.match(visible[4], /^  line three…\s+$/);

  const wrapped = barLines(t, cfg, 18, "one two three four five six seven eight nine ten");
  assert.equal(wrapped.length, 7);
  for (const row of wrapped) assert.equal(visibleWidth(row), 18);
  assert.match(stripAnsi(wrapped[4]), /…\s*$/);
});

test("barLines: strips escape sequences and control characters from prompt", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "x", color: "sky" });
  const content = barLines(t, cfg, 30, "\x1b[31mred\x1b[0m\tprompt")[2];
  const plain = stripAnsi(content);
  assert.match(plain, /red prompt/);
  assert.doesNotMatch(plain, /31m/);
});

test("headerLines is a full-width band with padding rows and a margin row", () => {
  const t = fakeTheme("truecolor") as never;
  const cfg = configFromSettings({ name: "calm-otter", host: "mac", color: "#f0f0f0" });
  const lines = headerLines(t, cfg, 40);
  assert.equal(lines.length, HEADER_ROWS);
  const visible = lines.map((l) => l.replace(/\[[0-9;]*m/g, ""));
  assert.ok(visible.every((l) => plainWidth(l) === 40), "every row spans the width");
  assert.match(visible[1], /calm-otter/);
  assert.match(visible[1], /mac/);
  assert.match(lines[1], /\[1m/); // bold label
  assert.match(lines[0], /48;2;240;240;240m/);
  assert.doesNotMatch(lines[3], /48;/); // margin row is unpainted
  for (const narrow of headerLines(t, cfg, 3)) assert.equal(plainWidth(narrow.replace(/\[[0-9;]*m/g, "")), 3);
});

test("the pinned header links the PR number and shows the build state and the age of the newest open thread", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 6, 7, 0, 5) });
  const theme = fakeTheme("truecolor") as never;
  const config = configFromSettings({ name: "Header layout", host: "" });
  const url = "https://github.com/acme/app/pull/42";
  const line = headerLines(theme, config, 72, {
    service: "github", number: 42, url,
    comments: { count: 5, newest: new Date(2026, 6, 4, 23, 55).getTime() },
    build: { state: "failed", count: 1 },
  })[1];
  const plain = stripTerminalSequences(line);
  assert.match(plain, /Header layout · . #42  build failed  5 open comments from 3 days ago/u);
  assert.equal(getOsc8LinkAtColumn(line, visibleWidth(plain.split("#42")[0])), url);
  assert.equal(visibleWidth(line), 72);

  const plural = stripTerminalSequences(headerLines(theme, config, 72, {
    service: "github", number: 42, url, build: { state: "failed", count: 2 },
  })[1]);
  assert.match(plural, /#42  2 builds failed/u);

  const narrow = headerLines(theme, { ...config, name: "Very long session name that must fit" }, 24, {
    service: "azure", number: 7, url: "https://dev.azure.com/acme/project/_git/app/pullrequest/7",
    comments: { count: 5 },
  })[1];
  assert.match(stripTerminalSequences(narrow), / · . !7/u);
  assert.doesNotMatch(stripTerminalSequences(narrow), /open/);
  assert.equal(visibleWidth(narrow), 24);
});

test("a truncated session name does not reset the band colour for the PR link after it", () => {
  const theme = fakeTheme("truecolor") as never;
  const config = configFromSettings({ name: "Very long session name that must be clipped", host: "" });
  const line = headerLines(theme, config, 40, {
    service: "azure", number: 7, url: "https://dev.azure.com/acme/project/_git/app/pullrequest/7",
  })[1];
  assert.match(stripTerminalSequences(line), /… · . !7/u);
  const resets = line.split("[0m").slice(1, -1);
  assert.ok(resets.length > 0);
  for (const after of resets) assert.match(after, /^\[48;/);
});

test("titleText shows the session name with a host only when remote", () => {
  assert.equal(titleText(configFromSettings({ name: "api", host: "mac" })), "mac:api");
  assert.equal(titleText(configFromSettings({ name: "api", host: "local" })), "api");
});

test("plainWidth counts code points", () => {
  assert.equal(plainWidth("◆ x"), 3);
});
