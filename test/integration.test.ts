import assert from "node:assert/strict";
import { test } from "node:test";
import pismFrame from "../src/index";

// Use the terminal host by default, even when the tests run from pi-web.
delete process.env.PI_WEB_HOSTNAME;

// Minimal fakes matching the shapes the extension actually touches.
function fakeTheme() {
  return {
    fg: (color: string, text: string) => `<${color}>${text}</>`,
    getColorMode: () => "truecolor" as const,
    getFgAnsi: (_color: string) => "\x1b[38;2;10;20;30m",
  };
}

function fakeUI(requestRender = () => {}) {
  type Factory = ((tui: unknown, theme: unknown) => { render(w: number): string[] }) | undefined;
  const state: {
    title?: string;
    header?: Factory;
    overlay?: { render(w: number): string[] };
    overlayOptions?: unknown;
    widgets: Record<string, Factory>;
    widgetOptions: Record<string, unknown>;
    notes: string[];
  } = { widgets: {}, widgetOptions: {}, notes: [] };
  const theme = fakeTheme();
  return {
    state,
    theme,
    setTitle: (t: string) => (state.title = t),
    setHeader: (f: Factory) => (state.header = f),
    setWidget: (key: string, f: Factory, options?: unknown) => {
      state.widgets[key] = f;
      state.widgetOptions[key] = options;
    },
    custom: (
      factory: (tui: unknown, theme: unknown, kb: unknown, done: () => void) => { render(w: number): string[] },
      options: { overlay?: boolean; overlayOptions?: unknown },
    ) => {
      assert.equal(options.overlay, true, "header must be an overlay");
      state.overlay = factory({ requestRender }, theme, null, () => (state.overlay = undefined));
      state.overlayOptions = options.overlayOptions;
      return Promise.resolve();
    },
    notify: (msg: string) => state.notes.push(msg),
  };
}

function fakePi(pismFrame: Record<string, unknown> = {}) {
  const handlers: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
  const commands: Record<string, (args: string, ctx: unknown) => unknown> = {};
  return {
    handlers,
    commands,
    getSettings: () => ({ pismFrame }),
    getSessionName: (): string | undefined => undefined,
    exec: async (_command: string, _args: string[]) => ({ code: 1, stdout: "" }),
    on: (event: string, h: (e: unknown, ctx: unknown) => unknown) => (handlers[event] = h),
    registerCommand: (name: string, opts: { handler: (a: string, c: unknown) => unknown }) =>
      (commands[name] = opts.handler),
  };
}

function withEnv(env: Record<string, string>, fn: () => void) {
  const keys = Object.keys(env);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("Pi settings configure a header without a status bar", () => {
  const pi = fakePi({ style: "header", name: "work", host: "dev", icon: "*", color: "#123456" });
  pismFrame(pi as never);
  const ui = fakeUI();
  pi.handlers.session_start(null, { ui, mode: "tui" });
  assert.equal(ui.state.title, "pism: dev:work");
  assert.equal(ui.state.widgets["pism-bar"], undefined);
  const label = ui.state.overlay!.render(40)[1];
  assert.match(label, /\* work/);
  assert.match(label, /48;2;18;52;86m/);
});

test("pi-web does not show a frame even when it reports TUI mode", () => {
  withEnv({ PI_WEB_HOSTNAME: "127.0.0.1" }, () => {
    const pi = fakePi({ style: "full", name: "work" });
    const ui = fakeUI();
    pismFrame(pi as never);
    pi.handlers.session_start?.(null, { ui, mode: "tui" });
    assert.deepEqual(ui.state, { widgets: {}, widgetOptions: {}, notes: [] });
  });
});

test("terminal Pi still shows the frame with an inherited pi-web hostname", (t) => {
  const originalIsTTY = process.stdout.isTTY;
  t.after(() => { process.stdout.isTTY = originalIsTTY; });
  process.stdout.isTTY = true;
  withEnv({ PI_WEB_HOSTNAME: "127.0.0.1" }, () => {
    const pi = fakePi({ style: "header", name: "work" });
    const ui = fakeUI();
    pismFrame(pi as never);
    pi.handlers.session_start(null, { ui, mode: "tui" });
    assert.ok(ui.state.overlay);
  });
});

test("RPC mode keeps the title without opening the persistent overlay", () => {
  const pi = fakePi({ style: "header", name: "work", host: "local" });
  pismFrame(pi as never);
  const ui = fakeUI();
  const ctx = { ui, mode: "rpc" };
  pi.handlers.session_start(null, ctx);
  assert.equal(ui.state.title, "pism: work");
  assert.equal(ui.state.header, undefined);
  assert.equal(ui.state.overlay, undefined);

  pi.getSessionName = () => "Renamed";
  pi.handlers.session_info_changed(null, ctx);
  assert.equal(ui.state.title, "pism: Renamed");
  assert.equal(ui.state.overlay, undefined);
});

test("the terminal header updates after the PR lookup without reopening the overlay", { timeout: 1_000 }, async () => {
  const pi = fakePi({ style: "header", name: "work" });
  pi.exec = async (command, args) => {
    if (command === "git") return { code: 0, stdout: args[0] === "symbolic-ref"
      ? "refs/heads/header" : "origin\tgit@github.com:acme/app.git (fetch)" };
    if (args[0] === "pr") return {
      code: 0, stdout: JSON.stringify({ state: "OPEN", number: 42, url: "https://github.com/acme/app/pull/42" }),
    };
    return { code: 1, stdout: "" }; // Link still works without review-thread scope.
  };
  pismFrame(pi as never);
  const rendered = Promise.withResolvers<void>();
  const ui = fakeUI(rendered.resolve);
  pi.handlers.session_start(null, { ui, mode: "tui", cwd: "." });
  const overlay = ui.state.overlay!;
  assert.doesNotMatch(overlay.render(72)[1], /#42/);
  await rendered.promise;
  assert.equal(ui.state.overlay, overlay);
  assert.match(overlay.render(72)[1], /#42/);
});

test("disabling PR details keeps the header without running Git", () => {
  const pi = fakePi({ style: "header", name: "work", showPullRequest: false });
  let calls = 0;
  pi.exec = async () => {
    calls++;
    return { code: 1, stdout: "" };
  };
  pismFrame(pi as never);
  const ui = fakeUI();
  const ctx = { ui, mode: "tui", cwd: "." };
  pi.handlers.session_start(null, ctx);
  pi.handlers.agent_settled(null, ctx);
  assert.ok(ui.state.overlay);
  assert.equal(calls, 0);
});

test("full style wires title + header + status", () => {
  withEnv(
    { PISM_SESSION_NAME: "calm-otter", PISM_HOST: "mac" },
    () => {
      const pi = fakePi();
      pismFrame(pi as never);
      const ui = fakeUI();
      pi.handlers["session_start"](null, { ui, mode: "tui" });

      assert.equal(ui.state.title, "pism: mac:calm-otter");
      assert.ok(ui.state.header, "header factory should be set");
      assert.ok(ui.state.widgets["pism-bar"], "bar widget should be set");
      assert.deepEqual(ui.state.widgetOptions["pism-bar"], { placement: "aboveEditor" });

      // The bar widget is empty while idle and shows the running prompt during a run.
      let renders = 0;
      const bar = ui.state.widgets["pism-bar"]!({ requestRender: () => renders++ }, ui.theme);
      assert.deepEqual(bar.render(30), []);

      pi.handlers["before_agent_start"]({ type: "before_agent_start", messageType: "user", prompt: "Fix the failing build" }, { ui, mode: "tui" });
      assert.equal(renders, 1);
      assert.match(bar.render(30).join("\n"), /Fix the failing build/);

      pi.handlers["message_start"]({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "Steer onto the tests instead" }] } }, { ui, mode: "tui" });
      assert.equal(renders, 2);
      assert.match(bar.render(40).join("\n"), /Steer onto the tests instead/);

      pi.handlers["agent_settled"]({ type: "agent_settled", aborted: false }, { ui, mode: "tui" });
      assert.equal(renders, 3);
      assert.deepEqual(bar.render(30), []);

      // pi's header slot only reserves space; the visible header is a pinned overlay.
      assert.equal(ui.state.header!(null, ui.theme).render(50).length, 4);
      assert.deepEqual(ui.state.overlayOptions, { anchor: "top-left", width: "100%", nonCapturing: true });
      const [, label] = ui.state.overlay!.render(50);
      assert.match(label, /calm-otter/);
      assert.match(label, /mac/);
    },
  );
});

test("bar style: status only, no header", () => {
  withEnv({ PISM_SESSION_NAME: "zippy-rabbit" }, () => {
    const pi = fakePi({ style: "bar" });
    pismFrame(pi as never);
    const ui = fakeUI();
    pi.handlers["session_start"](null, { ui, mode: "tui" });
    assert.equal(ui.state.header, undefined, "no header in bar style");
    assert.equal(ui.state.overlay, undefined, "no pinned header in bar style");
    assert.ok(ui.state.widgets["pism-bar"], "bar widget set in bar style");
    assert.equal(ui.state.title, "pism: zippy-rabbit");
  });
});

test("switching to title style closes the pinned header", async () => {
  await withEnvAsync({ PISM_SESSION_NAME: "calm-otter" }, async () => {
    const pi = fakePi();
    pismFrame(pi as never);
    const ui = fakeUI();
    pi.handlers["session_start"](null, { ui, mode: "tui" });
    assert.ok(ui.state.overlay);
    await pi.commands["pism-frame"]("title", { ui, mode: "tui" });
    assert.equal(ui.state.overlay, undefined);
  });
});

test("dormant without a name: clears everything", () => {
  withEnv({ PISM_SESSION_NAME: "" }, () => {
    const pi = fakePi();
    pismFrame(pi as never);
    const ui = fakeUI();
    pi.handlers["session_start"](null, { ui, mode: "tui" });
    assert.equal(ui.state.header, undefined);
    assert.equal(ui.state.widgets["pism-bar"], undefined);
    assert.equal(ui.state.title, undefined);
  });
});

test("/pism-frame command changes style live", async () => {
  await withEnvAsync(
    { PISM_SESSION_NAME: "calm-otter" },
    async () => {
      const pi = fakePi();
      pismFrame(pi as never);
      const ui = fakeUI();
      // Switch to title-only via the command.
      await pi.commands["pism-frame"]("title", { ui, mode: "tui" });
      assert.equal(ui.state.header, undefined, "title style drops the header");
      assert.equal(ui.state.overlay, undefined, "title style drops the pinned header");
      assert.equal(ui.state.widgets["pism-bar"], undefined, "title style drops the bar");
      assert.equal(ui.state.title, "pism: calm-otter");
      assert.ok(ui.state.notes.length > 0, "command should notify");
    },
  );
});

test("/pism-frame with no arguments prints help", async () => {
  await withEnvAsync({ PISM_SESSION_NAME: "calm-otter" }, async () => {
    const pi = fakePi();
    pismFrame(pi as never);
    const ui = fakeUI();
    pi.handlers["session_start"](null, { ui, mode: "tui" });
    await pi.commands["pism-frame"]("", { ui, mode: "tui" });
    assert.match(ui.state.notes[0], /Set the pism session frame/);
    assert.match(ui.state.notes[0], /pism frame: calm-otter · full \(auto\)/);
  });
});

test("/pism-frame rejects a name argument", async () => {
  await withEnvAsync({ PISM_SESSION_NAME: "calm-otter" }, async () => {
    const pi = fakePi();
    pismFrame(pi as never);
    const ui = fakeUI();
    pi.handlers["session_start"](null, { ui, mode: "tui" });
    await pi.commands["pism-frame"]("other-name", { ui, mode: "tui" });
    assert.equal(ui.state.title, "pism: calm-otter");
  });
});

async function withEnvAsync(env: Record<string, string>, fn: () => Promise<void>) {
  const keys = Object.keys(env);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
