import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
  configFromSettings,
  isColorToken,
  isStyleWord,
  parseColor,
  parseStyle,
  type FrameConfig,
} from "./config";
import { paletteForName } from "./palette";
import { barComponent, headerComponent, headerSpacer, titleText } from "./frame";
import { readPullRequest, type PullRequest } from "./pull-request";

const BAR_KEY = "pism-bar";
const COMMAND = "pism-frame";
const HELP = "Set the pism session frame: /pism-frame [full|header|bar|title|off] [color|#hex]";

/** Frame the current Pi session using the pismFrame block in Pi settings. */
export default function pismFrame(pi: ExtensionAPI): void {
  // pi-web also reports TUI mode, but its server has piped stdout. Terminal shells can inherit its hostname.
  if (process.env.PI_WEB_HOSTNAME && !process.stdout.isTTY) return;

  let defaults = configFromSettings(undefined);
  let overrides = defaults;
  let firstName = "";
  let ownsTitle = false;
  let closeHeader: (() => void) | undefined;
  let renderHeader: (() => void) | undefined;
  let renderBar: (() => void) | undefined;
  let runningPrompt: string | undefined;
  let pullRequest: PullRequest | undefined;
  let lookup: AbortController | undefined;

  const setRunningPrompt = (prompt: string | undefined): void => {
    const next = prompt?.trim() ? prompt : undefined;
    if (runningPrompt === next) return;
    runningPrompt = next;
    renderBar?.();
  };

  const clearPullRequest = (): void => {
    lookup?.abort();
    lookup = undefined;
    pullRequest = undefined;
  };

  const refreshPullRequest = (ctx: ExtensionContext): void => {
    if (!renderHeader || !overrides.showPullRequest) return;
    lookup?.abort();
    const request = new AbortController();
    lookup = request;
    void readPullRequest((...args) => pi.exec(...args), ctx.cwd, request.signal).then((result) => {
      if (request.signal.aborted) return;
      lookup = undefined;
      if (!pullRequest && !result) return;
      pullRequest = result;
      renderHeader?.();
    });
  };

  const hideHeader = (): void => {
    closeHeader?.();
    closeHeader = undefined;
    renderHeader = undefined;
  };

  // The header is a non-capturing overlay anchored to the top of the terminal,
  // so it stays visible however far the transcript scrolls.
  const pinHeader = (ui: ExtensionContext["ui"], cfg: FrameConfig): void => {
    hideHeader();
    void ui.custom<void>(
      (tui: TUI, theme: Theme, _keybindings, done) => {
        closeHeader = () => done();
        renderHeader = () => tui.requestRender();
        return headerComponent(theme, cfg, () => pullRequest);
      },
      {
        overlay: true,
        overlayOptions: { anchor: "top-left", width: "100%", nonCapturing: true },
      },
    );
  };

  const apply = (ctx: ExtensionContext): FrameConfig => {
    const cfg = { ...overrides, name: pi.getSessionName() || defaults.name };
    firstName ||= cfg.name;
    if (cfg.color.kind === "auto" && firstName) {
      cfg.color = { kind: "pastel", pastel: paletteForName(firstName) };
    }
    const ui = ctx.ui;
    if (!cfg.name || cfg.style === "off") {
      clear(ui);
      clearPullRequest();
      if (ownsTitle) ui.setTitle(pi.getSessionName() || "pi");
      ownsTitle = false;
      return cfg;
    }
    const showHeader = cfg.style === "full" || cfg.style === "header";
    const showBar = cfg.style === "full" || cfg.style === "bar";

    // Terminal title is shown for every active style.
    ui.setTitle(titleText(cfg));
    ownsTitle = true;

    if (showHeader && ctx.mode === "tui") {
      // Reserve the overlay's rows in pi's header slot so content starts below it.
      ui.setHeader(() => headerSpacer());
      const alreadyVisible = Boolean(renderHeader);
      pinHeader(ui, cfg);
      if (!alreadyVisible) refreshPullRequest(ctx);
    } else {
      ui.setHeader(undefined);
      hideHeader();
      clearPullRequest();
    }

    if (showBar) {
      // A full-width widget above the editor showing the currently running prompt.
      ui.setWidget(
        BAR_KEY,
        (tui: TUI, theme: Theme) => {
          renderBar = () => tui?.requestRender();
          return barComponent(theme, cfg, () => runningPrompt);
        },
        { placement: "aboveEditor" },
      );
    } else {
      renderBar = undefined;
      ui.setWidget(BAR_KEY, undefined);
    }
    return cfg;
  };

  const clear = (ui: ExtensionContext["ui"]): void => {
    ui.setHeader(undefined);
    hideHeader();
    renderBar = undefined;
    ui.setWidget(BAR_KEY, undefined);
  };

  // Apply on session start and whenever the session identity changes.
  pi.on("session_start", (_event, ctx) => {
    const settings = pi.getSettings();
    defaults = configFromSettings("pismFrame" in settings ? settings.pismFrame : undefined);
    overrides = defaults;
    firstName = "";
    runningPrompt = undefined;
    hideHeader();
    clearPullRequest();
    apply(ctx);
  });
  pi.on("session_info_changed", (_event, ctx) => { apply(ctx); });
  pi.on("before_agent_start", (event) => {
    setRunningPrompt(event.messageType === "user" ? event.prompt : messageText(event.message.content));
  });
  pi.on("message_start", (event) => {
    if ("role" in event.message && event.message.role === "user") {
      setRunningPrompt(messageText(event.message.content));
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    setRunningPrompt(undefined);
    refreshPullRequest(ctx);
  });
  pi.on("session_shutdown", () => {
    runningPrompt = undefined;
    renderBar = undefined;
    clearPullRequest();
  });

  // Live control: `/pism-frame [style] [color]`
  pi.registerCommand(COMMAND, {
    description: HELP,
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim();
      const status = (cfg: FrameConfig): string =>
        cfg.name
          ? `pism frame: ${cfg.name} · ${cfg.style}${cfg.style === "off" ? "" : ` (${describeColor(cfg)})`}`
          : "pism frame: no session name; name the session in Pi or set pismFrame.name";
      if (!arg) {
        ctx.ui.notify(
          `${HELP}
${status({ ...overrides, name: pi.getSessionName() || defaults.name })}`,
          "info",
        );
        return;
      }
      try {
        overrides = applyArgs(overrides, arg);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        return;
      }
      ctx.ui.notify(status(apply(ctx)), "info");
    },
  });
}

/**
 * Parse `/pism-frame` args. Tokens are classified: an exact style word sets the
 * style, a theme-color name or #hex sets the color. Anything else is rejected.
 */
function applyArgs(cfg: FrameConfig, arg: string): FrameConfig {
  const tokens = arg.split(/\s+/).filter(Boolean);
  let { style, color } = cfg;
  for (const tok of tokens) {
    if (isStyleWord(tok)) style = parseStyle(tok);
    else if (isColorToken(tok)) color = parseColor(tok);
    else throw new Error(`pism frame: unknown argument "${tok}"`);
  }
  return { ...cfg, style, color };
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function describeColor(cfg: FrameConfig): string {
  switch (cfg.color.kind) {
    case "auto":
      return "auto";
    case "pastel":
      return cfg.color.pastel.name;
    case "theme":
      return cfg.color.name;
    case "rgb":
      return `#${[cfg.color.r, cfg.color.g, cfg.color.b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  }
}
