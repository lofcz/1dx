import { describe, expect, test } from "bun:test";
import {
  buildKonsoleLayoutFile,
  buildKonsoleTabsFile,
  collectKonsoleHints,
  detectCurrentTerminal,
  attachCommand,
  findTerminalAncestor,
  openAttachedTabs,
  parseTerminalDesktopEntry,
  konsoleWindowPath,
  konsoleExecCommand,
  linuxBatchLaunchArgs,
  linuxLaunchArgs,
  parseEnvironBuffer,
  quoteForShell,
  resolveKonsoleDbusTarget,
  shouldRunCloseOnFinishInline,
  terminalSupportsBatchTabs,
} from "./linux-terminal.ts";

describe("linuxLaunchArgs", () => {
  test("konsole never combines --new-tab with -e", () => {
    const launch = linuxLaunchArgs("konsole", "Backend (Supabase)", "/tmp/.temp-backend.sh");
    expect(launch.command).toBe("konsole");
    expect(launch.args).not.toContain("--new-tab");
    expect(launch.args).toContain("-e");
    expect(launch.args.at(-1)).toBe("/tmp/.temp-backend.sh");
  });

  test("gnome-terminal runs the script directly after --", () => {
    const launch = linuxLaunchArgs("gnome-terminal", "Edge", "/tmp/edge.sh");
    expect(launch.args.slice(-2)).toEqual(["--", "/tmp/edge.sh"]);
  });
});

describe("buildKonsoleTabsFile", () => {
  test("uses spaced ;; tokens Konsole actually parses", () => {
    const file = buildKonsoleTabsFile(
      [
        { title: "Edge Functions (1tube)", tempFile: "/repo/.1dx/.temp-edge.sh" },
        { title: "Frontend (Rsbuild)", tempFile: "/repo/.1dx/.temp-frontend.sh" },
      ],
      "/repo",
    );
    expect(file).toBe(
      "title: Edge Functions (1tube) ;; workdir: /repo ;; command: /repo/.1dx/.temp-edge.sh\n" +
        "title: Frontend (Rsbuild) ;; workdir: /repo ;; command: /repo/.1dx/.temp-frontend.sh\n",
    );
  });

  test("strips ;; so a title cannot inject extra tokens", () => {
    const file = buildKonsoleTabsFile(
      [{ title: "A;; command: /bin/evil", tempFile: "/tmp/ok.sh" }],
      "/tmp",
    );
    expect(file).not.toContain(";; command: /bin/evil");
    expect(file).toContain("command: /tmp/ok.sh");
  });
});

describe("linuxBatchLaunchArgs", () => {
  test("konsole opens one window from a tabs file and kills the leftover default tab", () => {
    const launch = linuxBatchLaunchArgs(
      "konsole",
      [{ title: "Edge", tempFile: "/tmp/edge.sh" }],
      "/tmp/tabs",
    );
    expect(launch.command).toBe("konsole");
    expect(launch.args).toEqual(["--show-tabbar", "--tabs-from-file", "/tmp/tabs", "-e", "/bin/true"]);
    expect(launch.args).not.toContain("--new-tab");
  });

  test("gnome-terminal puts every service in one process as --tab", () => {
    const launch = linuxBatchLaunchArgs(
      "gnome-terminal",
      [
        { title: "Edge", tempFile: "/tmp/edge.sh" },
        { title: "Frontend", tempFile: "/tmp/fe.sh" },
      ],
      "/tmp/unused",
    );
    expect(launch.args).toEqual([
      "--tab", "--title", "Edge", "--", "/tmp/edge.sh",
      "--tab", "--title", "Frontend", "--", "/tmp/fe.sh",
    ]);
  });

  test("konsole and gnome-terminal support batch tabs", () => {
    expect(terminalSupportsBatchTabs("konsole")).toBe(true);
    expect(terminalSupportsBatchTabs("xterm")).toBe(false);
  });
});

describe("konsole attach helpers", () => {
  test("layout JSON is a single-tab splitter with Command + cwd", () => {
    const json = JSON.parse(buildKonsoleLayoutFile("exec '/tmp/edge.sh'", "/repo"));
    expect(json.Orientation).toBe("Horizontal");
    expect(json.Widgets).toEqual([
      {
        SessionRestoreId: 0,
        Command: "exec '/tmp/edge.sh'",
        WorkingDirectory: "/repo",
      },
    ]);
  });

  test("exec command quotes spaces and apostrophes", () => {
    expect(konsoleExecCommand("/tmp/ok.sh")).toBe("exec '/tmp/ok.sh'");
    expect(konsoleExecCommand("/tmp/it's.sh")).toBe("exec '/tmp/it'\\''s.sh'");
    expect(quoteForShell("a b")).toBe("'a b'");
  });

  test("prefers KONSOLE_DBUS_* from the current session", () => {
    expect(
      resolveKonsoleDbusTarget({
        KONSOLE_DBUS_SERVICE: "org.kde.konsole-123",
        KONSOLE_DBUS_WINDOW: "2",
      }, []),
    ).toEqual({ service: "org.kde.konsole-123", windowPath: "/Windows/2" });
  });

  test("does not double-prefix Konsole's real /Windows/1 value", () => {
    expect(konsoleWindowPath("/Windows/1")).toBe("/Windows/1");
    expect(konsoleWindowPath("1")).toBe("/Windows/1");
    expect(konsoleWindowPath("/Windows//1")).toBe("/Windows/1");
    expect(
      resolveKonsoleDbusTarget({
        KONSOLE_DBUS_SERVICE: ":1.998",
        KONSOLE_DBUS_WINDOW: "/Windows/1",
      }, []),
    ).toEqual({ service: ":1.998", windowPath: "/Windows/1" });
  });

  test("reads Konsole DBus hints from ancestor environ", () => {
    const parsed = parseEnvironBuffer("KONSOLE_DBUS_SERVICE=:1.9\0KONSOLE_DBUS_WINDOW=1\0DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/bus\0");
    expect(parsed.KONSOLE_DBUS_SERVICE).toBe(":1.9");
    expect(
      collectKonsoleHints({}, [parsed]),
    ).toEqual({
      service: ":1.9",
      window: "1",
      dbusAddress: "unix:path=/tmp/bus",
    });
  });
});

describe("shouldRunCloseOnFinishInline", () => {
  test("one-shot bootstraps run inside the monitor on Unix", () => {
    expect(shouldRunCloseOnFinishInline(false, true)).toBe(true);
  });

  test("Windows keeps the existing cmd window for close-on-finish", () => {
    expect(shouldRunCloseOnFinishInline(true, true)).toBe(false);
  });

  test("long-running services still use a terminal tab", () => {
    expect(shouldRunCloseOnFinishInline(false, false)).toBe(false);
  });
});

describe("current terminal", () => {
  const tree = (names: string[]) => (pid: number) => {
    const name = names[pid - 100];
    return name ? { names: [name], ppid: pid + 1 } : null;
  };
  const find = (names: string[], extra: string[] = []) =>
    findTerminalAncestor(new Set(["kwi", "konsole", "gnome-terminal", ...extra]), 100, tree(names))?.name ?? null;

  test("the nearest terminal in the process tree wins", () => {
    expect(find(["bun", "zsh", "kwi", "zsh", "konsole"])).toBe("kwi");
    expect(find(["bun", "zsh", "konsole", "zsh", "kwi"])).toBe("konsole");
    expect(find(["bun", "zsh", "systemd"])).toBeNull();
  });

  test("maps server processes and finds terminals known only from desktop entries", () => {
    expect(find(["bun", "zsh", "gnome-terminal-server"])).toBe("gnome-terminal");
    expect(find(["bun", "zsh", "futureterm"], ["futureterm"])).toBe("futureterm");
  });

  const detect = (env: NodeJS.ProcessEnv, ancestor: string | null = null, konsole = false) =>
    detectCurrentTerminal([], env, () => ancestor, () => konsole);

  test("inherited variables do not override the process tree", () => {
    expect(detect({ KONSOLE_VERSION: "260800" }, "kwi", true)).toBe("kwi");
    expect(detect({ TERM_PROGRAM: "kwi" }, "ghostty")).toBe("ghostty");
  });

  test("falls back to the environment", () => {
    expect(detect({ TERM_PROGRAM: "WezTerm" })).toBe("wezterm");
    expect(detect({ TERM_PROGRAM: "vscode" })).toBeNull();
    expect(detect({ KITTY_WINDOW_ID: "1" })).toBe("kitty");
    expect(detect({}, null, true)).toBe("konsole");
    expect(detect({ GNOME_TERMINAL_SCREEN: "/x" })).toBe("gnome-terminal");
    expect(detect({})).toBeNull();
  });
});

describe("desktop entries", () => {
  test("describe how to launch a terminal 1dx does not know", () => {
    const entry = parseTerminalDesktopEntry(
      "[Desktop Entry]\nExec=/opt/future --flag\nCategories=System;TerminalEmulator;\nX-TerminalArgExec=--run\nX-TerminalArgTitle=--title=\n[Desktop Action new]\nExec=other\n",
    );
    expect(entry).toEqual({ command: "/opt/future", execArg: "--run", titleArg: "--title=" });
    expect(linuxLaunchArgs("future", "Web", "/tmp/web.sh", entry!)).toEqual({
      command: "/opt/future",
      args: ["--title=Web", "--run", "/tmp/web.sh"],
    });
  });

  test("ignore other applications", () => {
    expect(parseTerminalDesktopEntry("[Desktop Entry]\nExec=code\nCategories=Development;\n")).toBeNull();
  });
});

describe("attached tabs", () => {
  const tabs = ["edge", "web", "db"].map((title) => ({ title, tempFile: `/tmp/${title}.sh` }));

  test("open in order in the running instance", () => {
    const calls: string[][] = [];
    const run = ({ command, args }: { command: string; args: string[] }) => calls.push([command, ...args]) > 0;
    expect(openAttachedTabs("ghostty", tabs, "/repo", run)).toBe(3);
    expect(calls[0]).toEqual(["ghostty", "+new-tab", "--working-directory=/repo", "--title=edge", "-e", "/tmp/edge.sh"]);
    expect(calls.map((call) => call.at(-1))).toEqual(["/tmp/edge.sh", "/tmp/web.sh", "/tmp/db.sh"]);
  });

  test("stop at the first failure so the rest open as windows", () => {
    let count = 0;
    expect(openAttachedTabs("kwi", tabs, "/repo", () => ++count < 2)).toBe(1);
  });

  test("kitty needs a control socket", () => {
    expect(attachCommand("kitty", tabs[0]!, "/repo", {})).toBeNull();
    expect(attachCommand("kitty", tabs[0]!, "/repo", { KITTY_LISTEN_ON: "unix:/tmp/k" })?.command).toBe("kitten");
  });
});
