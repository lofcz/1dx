/**
 * How to launch service scripts in a Linux terminal emulator.
 *
 * Konsole `--new-tab` only attaches when "single process" mode is on.
 * DBus `Session.runCommand` / `sendText` / `setProfile` are AccessDenied
 * unless the user enables the security-sensitive DBus API.
 *
 * `Window.loadLayout` is allowed and *adds* a tab to the existing window.
 * The layout's Command is typed into the new session (same as Konsole's
 * own layout loader). Prefer that when 1dx is already inside Konsole.
 * Otherwise open one new window via `--tabs-from-file`.
 *
 * Every other terminal is found by walking up the process tree and matching
 * known names plus installed desktop entries in the TerminalEmulator category.
 * Tabs go to the running instance where the terminal has a command for that
 * (`attachCommand`), otherwise to new windows of the same terminal.
 */

import { readFileSync, readdirSync, readlinkSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";
import { execFileSync, spawnSync } from "child_process";

export const LINUX_TERMINALS = [
  "gnome-terminal",
  "konsole",
  "kwi",
  "xfce4-terminal",
  "mate-terminal",
  "alacritty",
  "ghostty",
  "kitty",
  "wezterm",
  "ptyxis",
  "foot",
  "xterm",
] as const;

export type LinuxTerminal = (typeof LINUX_TERMINALS)[number];

/** Processes whose name differs from the command that launches the terminal. */
const PROCESS_ALIASES: Record<string, string> = {
  "gnome-terminal-server": "gnome-terminal",
  "gnome-terminal-": "gnome-terminal",
  "wezterm-gui": "wezterm",
  "ptyxis-agent": "ptyxis",
  "tmux: server": "tmux",
};

export type LinuxTab = {
  title: string;
  tempFile: string;
};

export type LaunchCommand = { command: string; args: string[] };

/** `X-TerminalArg*` keys from the xdg-terminal-exec specification. */
export type TerminalDesktopEntry = {
  command: string;
  execArg: string;
  titleArg?: string;
};

export function parseTerminalDesktopEntry(text: string): TerminalDesktopEntry | null {
  const keys: Record<string, string> = {};
  let inEntry = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("[")) {
      inEntry = line.trim() === "[Desktop Entry]";
      continue;
    }
    const eq = line.indexOf("=");
    if (inEntry && eq > 0) keys[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  if (!keys.Categories?.split(";").includes("TerminalEmulator")) return null;
  const command = (keys.TryExec || keys.Exec?.split(/\s+/)[0] || "").replace(/^"|"$/g, "");
  // The real terminal is hidden behind these; their name says nothing.
  if (!command || ["env", "flatpak", "snap", "sh", "bash"].includes(basename(command))) return null;
  return {
    command,
    execArg: keys["X-TerminalArgExec"] ?? "-e",
    titleArg: keys["X-TerminalArgTitle"] || undefined,
  };
}

/** Installed terminal emulators by executable name. */
export function readTerminalDesktopEntries(env: NodeJS.ProcessEnv = process.env) {
  const dataDirs = [
    env.XDG_DATA_HOME || join(homedir(), ".local/share"),
    ...(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"),
  ];
  const entries = new Map<string, TerminalDesktopEntry>();
  for (const dir of dataDirs) {
    let files: string[];
    try {
      files = readdirSync(join(dir, "applications"));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".desktop")) continue;
      try {
        const entry = parseTerminalDesktopEntry(readFileSync(join(dir, "applications", file), "utf8"));
        const name = entry && basename(entry.command);
        if (entry && name && !entries.has(name)) entries.set(name, entry);
      } catch {
        // unreadable entry
      }
    }
  }
  return entries;
}

export function linuxLaunchArgs(
  terminal: LinuxTerminal | string,
  title: string,
  tempFile: string,
  desktopEntry?: TerminalDesktopEntry,
): LaunchCommand {
  switch (terminal) {
    case "gnome-terminal":
      return { command: "gnome-terminal", args: ["--tab", "--title", title, "--", tempFile] };
    case "konsole":
      return { command: "konsole", args: ["-p", `tabtitle=${title}`, "-e", tempFile] };
    case "kwi":
      return { command: "kwi", args: ["--tab-title", title, "-e", tempFile] };
    case "ghostty":
      return { command: "ghostty", args: [`--title=${title}`, "-e", tempFile] };
    case "ptyxis":
      return { command: "ptyxis", args: ["--new-window", "-T", title, "--", tempFile] };
    case "xfce4-terminal":
      return { command: "xfce4-terminal", args: ["--tab", "--title", title, "-e", tempFile] };
    case "mate-terminal":
      return { command: "mate-terminal", args: ["--tab", "--title", title, "-e", tempFile] };
    case "alacritty":
      return { command: "alacritty", args: ["--title", title, "-e", tempFile] };
    case "kitty":
      return { command: "kitty", args: ["--title", title, tempFile] };
    case "wezterm":
      return { command: "wezterm", args: ["start", "--", tempFile] };
    case "foot":
      return { command: "foot", args: ["-T", title, tempFile] };
    case "xterm":
      return { command: "xterm", args: ["-title", title, "-e", tempFile] };
    default: {
      const titleArg = desktopEntry?.titleArg;
      const execArg = desktopEntry?.execArg ?? "-e";
      return {
        command: desktopEntry?.command ?? terminal,
        args: [
          ...(!titleArg ? [] : titleArg.endsWith("=") ? [titleArg + title] : [titleArg, title]),
          ...(execArg ? [execArg] : []),
          tempFile,
        ],
      };
    }
  }
}

/**
 * Command that adds a tab to the instance 1dx is running in, or null when the
 * terminal has none. Alacritty has no tabs; its window joins the same process.
 */
export function attachCommand(
  terminal: string,
  tab: LinuxTab,
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): LaunchCommand | null {
  const { title, tempFile } = tab;
  switch (terminal) {
    case "kwi":
      return { command: "kwi", args: ["--new-tab", "--workdir", workdir, "--tab-title", title, "-e", tempFile] };
    case "ghostty":
      // Ghostty picks the window from GHOSTTY_SURFACE_ID.
      return { command: "ghostty", args: ["+new-tab", `--working-directory=${workdir}`, `--title=${title}`, "-e", tempFile] };
    case "tmux":
      return { command: "tmux", args: ["new-window", "-d", "-n", title, "-c", workdir, quoteForShell(tempFile)] };
    case "wezterm":
      return { command: "wezterm", args: ["cli", "spawn", "--cwd", workdir, "--", tempFile] };
    case "kitty":
      // Without a socket kitty would answer through this tty, which the dashboard owns.
      return env.KITTY_LISTEN_ON
        ? { command: "kitten", args: ["@", "launch", "--type=tab", "--keep-focus", "--tab-title", title, "--cwd", workdir, tempFile] }
        : null;
    case "ptyxis":
      return { command: "ptyxis", args: ["--tab", "-d", workdir, "-T", title, "--", tempFile] };
    case "alacritty":
      return { command: "alacritty", args: ["msg", "create-window", "--working-directory", workdir, "--title", title, "-e", tempFile] };
    default:
      return null;
  }
}

/** Opens tabs one after another to keep their order. Returns how many opened. */
export function openAttachedTabs(
  terminal: string,
  tabs: LinuxTab[],
  workdir: string,
  run: (launch: LaunchCommand) => boolean = ({ command, args }) =>
    spawnSync(command, args, { stdio: "ignore", cwd: workdir, timeout: 10_000 }).status === 0,
) {
  let opened = 0;
  for (const tab of tabs) {
    const launch = attachCommand(terminal, tab, workdir);
    if (!launch || !run(launch)) break;
    opened += 1;
  }
  return opened;
}

export function terminalSupportsBatchTabs(terminal: LinuxTerminal | string) {
  return (
    terminal === "konsole" ||
    terminal === "gnome-terminal" ||
    terminal === "xfce4-terminal" ||
    terminal === "mate-terminal"
  );
}

export function sanitizeKonsoleTabsField(value: string) {
  return value.replace(/;;/g, " ").replace(/[\r\n]+/g, " ").trim();
}

export function buildKonsoleTabsFile(tabs: LinuxTab[], workdir: string) {
  const dir = sanitizeKonsoleTabsField(workdir);
  return tabs
    .map((tab) => {
      const title = sanitizeKonsoleTabsField(tab.title);
      const command = sanitizeKonsoleTabsField(tab.tempFile);
      return `title: ${title} ;; workdir: ${dir} ;; command: ${command}`;
    })
    .join("\n") + "\n";
}

export function linuxBatchLaunchArgs(
  terminal: LinuxTerminal | string,
  tabs: LinuxTab[],
  tabsFile: string,
): { command: string; args: string[] } {
  if (terminal === "konsole") {
    return {
      command: "konsole",
      args: ["--show-tabbar", "--tabs-from-file", tabsFile, "-e", "/bin/true"],
    };
  }

  if (terminal === "gnome-terminal") {
    const args: string[] = [];
    for (const tab of tabs) {
      args.push("--tab", "--title", tab.title, "--", tab.tempFile);
    }
    return { command: "gnome-terminal", args };
  }

  if (terminal === "xfce4-terminal" || terminal === "mate-terminal") {
    const args: string[] = [];
    for (const tab of tabs) {
      args.push("--tab", "--title", tab.title, "-e", tab.tempFile);
    }
    return { command: terminal, args };
  }

  const first = tabs[0];
  return linuxLaunchArgs(terminal, first?.title ?? "1dx", first?.tempFile ?? "/bin/true");
}

export function shouldRunCloseOnFinishInline(isWin: boolean, closeOnFinish: boolean): boolean {
  return !isWin && closeOnFinish;
}

export function quoteForShell(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function konsoleExecCommand(scriptPath: string) {
  return `exec ${quoteForShell(scriptPath)}`;
}

export function buildKonsoleLayoutFile(command: string, workdir: string) {
  return `${JSON.stringify({
    Orientation: "Horizontal",
    Widgets: [
      {
        SessionRestoreId: 0,
        Command: command,
        WorkingDirectory: workdir,
      },
    ],
  }, null, 2)}\n`;
}

export type KonsoleDbusTarget = {
  service: string;
  windowPath: string;
  dbusAddress?: string;
};

export type AttachKonsoleResult =
  | { ok: true }
  | { ok: false; reason: string };

export function parseEnvironBuffer(buf: Buffer | string) {
  const text = typeof buf === "string" ? buf : buf.toString("utf8");
  const out: Record<string, string> = {};
  for (const part of text.split("\0")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

/** Konsole sets KONSOLE_DBUS_WINDOW to `/Windows/1`, not `1`. */
export function konsoleWindowPath(window: string) {
  const trimmed = window.trim();
  if (!trimmed) return "/Windows/1";
  if (trimmed.startsWith("/")) return trimmed.replace(/\/{2,}/g, "/");
  return `/Windows/${trimmed}`;
}

export function collectKonsoleHints(
  env: NodeJS.ProcessEnv,
  ancestorEnvs: Array<Record<string, string>> = [],
) {
  let service: string | undefined;
  let window: string | undefined;
  let dbusAddress: string | undefined;
  for (const src of [env as Record<string, string | undefined>, ...ancestorEnvs]) {
    if (!service && src.KONSOLE_DBUS_SERVICE) service = src.KONSOLE_DBUS_SERVICE;
    if (!window && src.KONSOLE_DBUS_WINDOW) window = src.KONSOLE_DBUS_WINDOW;
    if (!dbusAddress && src.DBUS_SESSION_BUS_ADDRESS) dbusAddress = src.DBUS_SESSION_BUS_ADDRESS;
  }
  return { service, window, dbusAddress };
}

export function readAncestorEnvirons(startPid = process.pid) {
  const envs: Array<Record<string, string>> = [];
  let pid = startPid;
  for (let i = 0; i < 24; i++) {
    if (!pid || pid <= 1) break;
    try {
      envs.push(parseEnvironBuffer(readFileSync(`/proc/${pid}/environ`)));
    } catch {
      // process exited or environ is unreadable
    }
    const status = readProcStatus(pid);
    if (!status) break;
    pid = status.ppid;
  }
  return envs;
}

function commandExists(bin: string) {
  try {
    execFileSync("which", [bin], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

export function findQdbus() {
  for (const bin of ["qdbus6", "qdbus-qt6", "qdbus"]) {
    if (commandExists(bin)) return bin;
  }
  return null;
}

function readProcStatus(pid: number) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, "utf8");
    const name = text.match(/^Name:\s*(.+)$/m)?.[1]?.trim() ?? "";
    const ppid = Number.parseInt(text.match(/^PPid:\s*(\d+)/m)?.[1] ?? "", 10);
    if (!name || !Number.isFinite(ppid)) return null;
    return { name, ppid };
  } catch {
    return null;
  }
}

type ProcInfo = { names: string[]; ppid: number };

function readProcInfo(pid: number): ProcInfo | null {
  const status = readProcStatus(pid);
  if (!status) return null;
  const names = [status.name];
  try {
    // comm is cut to 15 characters; the executable name is not.
    names.push(basename(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "")));
  } catch {
    // another user's process
  }
  return { names, ppid: status.ppid };
}

/** Nearest ancestor process that is one of the given terminals. */
export function findTerminalAncestor(
  terminals: ReadonlySet<string>,
  startPid = process.pid,
  readInfo: (pid: number) => ProcInfo | null = readProcInfo,
): { name: string; pid: number } | null {
  let pid = startPid;
  for (let i = 0; i < 24; i++) {
    if (!pid || pid <= 1) return null;
    const info = readInfo(pid);
    if (!info) return null;
    for (const raw of info.names) {
      const name = PROCESS_ALIASES[raw] ?? raw;
      if (terminals.has(name)) return { name, pid };
    }
    pid = info.ppid;
  }
  return null;
}

export function findKonsoleAncestorPid(startPid = process.pid) {
  return findTerminalAncestor(new Set(["konsole"]), startPid)?.pid ?? null;
}

/**
 * The terminal 1dx is running in. A terminal started from another terminal
 * inherits its variables, so the process tree wins over the environment.
 */
export function detectCurrentTerminal(
  installed: Iterable<string> = readTerminalDesktopEntries().keys(),
  env: NodeJS.ProcessEnv = process.env,
  findAncestor: (terminals: ReadonlySet<string>) => string | null = (terminals) =>
    findTerminalAncestor(terminals)?.name ?? null,
  hasKonsoleTarget: () => boolean = () => resolveKonsoleDbusTarget(env) !== null,
): string | null {
  const terminals = new Set<string>([...LINUX_TERMINALS, "tmux", ...installed]);
  const ancestor = findAncestor(terminals);
  if (ancestor) return ancestor;
  const program = env.TERM_PROGRAM?.toLowerCase();
  if (program && terminals.has(program)) return program;
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.ALACRITTY_WINDOW_ID) return "alacritty";
  if (env.KONSOLE_VERSION || hasKonsoleTarget()) return "konsole";
  if (env.GNOME_TERMINAL_SERVICE || env.GNOME_TERMINAL_SCREEN) return "gnome-terminal";
  return null;
}

export function resolveKonsoleDbusTarget(
  env: NodeJS.ProcessEnv = process.env,
  ancestorEnvs: Array<Record<string, string>> = readAncestorEnvirons(),
): KonsoleDbusTarget | null {
  const hints = collectKonsoleHints(env, ancestorEnvs);
  if (hints.service && hints.window) {
    return {
      service: hints.service,
      windowPath: konsoleWindowPath(hints.window),
      dbusAddress: hints.dbusAddress,
    };
  }

  const pid = findKonsoleAncestorPid();
  if (pid === null) return null;
  return {
    service: `org.kde.konsole-${pid}`,
    windowPath: "/Windows/1",
    dbusAddress: hints.dbusAddress,
  };
}

function qdbusCall(qdbus: string, args: string[], dbusAddress?: string) {
  return execFileSync(qdbus, args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: dbusAddress
      ? { ...process.env, DBUS_SESSION_BUS_ADDRESS: dbusAddress }
      : process.env,
  }).trim();
}

function parseSessionList(raw: string) {
  return raw
    .split(/\s+/)
    .map((id) => Number.parseInt(id, 10))
    .filter((id) => Number.isFinite(id) && id > 0);
}

export function tryAttachKonsoleTabs(
  tabs: LinuxTab[],
  workdir: string,
  layoutFile: string,
  writeFile: (path: string, contents: string) => void,
  options?: { restoreFocus?: boolean; env?: NodeJS.ProcessEnv; target?: KonsoleDbusTarget },
): AttachKonsoleResult {
  const target = options?.target ?? resolveKonsoleDbusTarget(options?.env);
  if (!target) return { ok: false, reason: "no Konsole DBus target in this process tree" };

  const qdbus = findQdbus();
  if (!qdbus) return { ok: false, reason: "qdbus not found" };

  const call = (args: string[]) => qdbusCall(qdbus, args, target.dbusAddress);

  let original = "";
  let known: number[];
  try {
    original = call([target.service, target.windowPath, "org.kde.konsole.Window.currentSession"]);
    known = parseSessionList(
      call([target.service, target.windowPath, "org.kde.konsole.Window.sessionList"]),
    );
  } catch (error) {
    return { ok: false, reason: `cannot talk to ${target.service}: ${error instanceof Error ? error.message : error}` };
  }

  const knownSet = new Set(known);
  let created = 0;
  let lastError = "";

  for (const tab of tabs) {
    writeFile(layoutFile, buildKonsoleLayoutFile(konsoleExecCommand(tab.tempFile), workdir));
    try {
      call([target.service, target.windowPath, "org.kde.konsole.Window.loadLayout", layoutFile]);
    } catch (error) {
      lastError = `loadLayout failed: ${error instanceof Error ? error.message : error}`;
      break;
    }

    const deadline = Date.now() + 2000;
    let added: number[] = [];
    while (Date.now() < deadline) {
      try {
        const now = parseSessionList(
          call([target.service, target.windowPath, "org.kde.konsole.Window.sessionList"]),
        );
        added = now.filter((id) => !knownSet.has(id));
        if (added.length > 0) break;
      } catch {
        // Session list may briefly disappear while the tab is inserted.
      }
      Bun.sleepSync(40);
    }

    if (added.length === 0) {
      lastError = "loadLayout returned but no new session appeared";
      break;
    }
    for (const id of added) {
      knownSet.add(id);
      try {
        call([target.service, `/Sessions/${id}`, "org.kde.konsole.Session.setTabTitleFormat", "0", tab.title]);
        call([target.service, `/Sessions/${id}`, "org.kde.konsole.Session.setTitle", "0", tab.title]);
      } catch {
        // Title is cosmetic; the tab still launched.
      }
    }
    created += 1;
  }

  if (created === 0) return { ok: false, reason: lastError || "no tabs created" };

  if (options?.restoreFocus !== false && original) {
    try {
      call([target.service, target.windowPath, "org.kde.konsole.Window.setCurrentSession", original]);
    } catch {
      // Tabs were created even if we cannot hop back to the dashboard.
    }
  }

  if (created !== tabs.length) {
    return { ok: false, reason: `only attached ${created}/${tabs.length} tab(s)${lastError ? `: ${lastError}` : ""}` };
  }
  return { ok: true };
}
