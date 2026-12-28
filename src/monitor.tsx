#!/usr/bin/env bun

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { render, Box, Text, useApp, useInput, useWindowSize, useBoxMetrics, type DOMElement } from "ink";
import net from "net";
import { arch, platform, tmpdir } from "os";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { execSync, spawn, spawnSync } from "child_process";
import { killPortProcess } from "kill-port-process";
import type { OneDxAction, OneDxConfig, OneDxService } from "./config.ts";
import { ActionMenu } from "./action-menu.tsx";
import { CommandRunner } from "./command-runner.tsx";
import { resolveServiceStartCommand } from "./shell-command.ts";
import {
  LINUX_TERMINALS,
  buildKonsoleTabsFile,
  detectCurrentTerminal,
  linuxBatchLaunchArgs,
  linuxLaunchArgs,
  openKwiTabs,
  resolveKonsoleDbusTarget,
  shouldRunCloseOnFinishInline,
  terminalSupportsBatchTabs,
  tryAttachKonsoleTabs,
} from "./linux-terminal.ts";

const IS_WIN = platform() === "win32";
const IS_MAC = platform() === "darwin";
const IS_LINUX = !IS_WIN && !IS_MAC;
const ONE_DX_VERSION = (() => {
  try {
    const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return packageJson.version || "unknown";
  } catch {
    return "unknown";
  }
})();

type ServiceStatus = {
  running: boolean;
  pid: string | null;
};

type ActiveCommand = {
  command: string;
  args: string[];
  label: string;
  action?: OneDxAction;
};

type RuntimeOptions = {
  projectRoot: string;
  config: OneDxConfig;
};

type SpawnedTab = {
  safeTitle: string;
  tempFile: string;
  shouldPersistShell: boolean;
  title?: string;
};

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function Spinner({ message, color = "yellow" }: { message: string; color?: string }) {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setFrame((current) => (current + 1) % SPINNER_FRAMES.length);
    }, 80);
    return () => clearInterval(interval);
  }, []);

  return <Text color={color}>{SPINNER_FRAMES[frame]} {message}</Text>;
}

function StatusBadge({ running, stopping = false }: { running: boolean; stopping?: boolean }) {
  if (stopping) {
    return <Text color="yellow" bold>◐ STOPPING</Text>;
  }
  return running ? <Text color="green" bold>● RUNNING</Text> : <Text color="red">○ STOPPED</Text>;
}

function ServiceRow({
  service,
  status,
  stopping = false,
}: {
  service: OneDxService;
  status: ServiceStatus;
  stopping?: boolean;
}) {
  return (
    <Box>
      <Box width={24}>
        <Text color={service.color}>{service.title}</Text>
      </Box>
      <Box width={14}>
        <StatusBadge running={status.running} stopping={stopping} />
      </Box>
      <Box width={10}>
        {service.health?.type === "port" && status.running && !stopping && <Text dimColor>:{service.health.port}</Text>}
      </Box>
      <Box>
        {status.pid && !stopping && <Text dimColor>PID {status.pid}</Text>}
      </Box>
    </Box>
  );
}

function isBunInstalled() {
  try {
    execSync(IS_WIN ? "where bun" : "which bun", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function isNpmAvailable() {
  try {
    execSync(IS_WIN ? "where npm" : "which npm", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function getBunInstallCommand() {
  return IS_WIN ? `powershell -c "irm bun.sh/install.ps1|iex"` : `curl -fsSL https://bun.com/install | bash`;
}

function installBun() {
  try {
    execSync(getBunInstallCommand(), {
      stdio: "inherit",
      shell: IS_WIN ? "cmd.exe" : "/bin/bash",
      timeout: 60000,
    });
    return true;
  } catch {
    return false;
  }
}

function isDockerInstalled() {
  try {
    execSync(IS_WIN ? "where docker" : "which docker", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function getDockerDownloadUrl() {
  if (IS_WIN) {
    return arch() === "arm64"
      ? "https://desktop.docker.com/win/main/arm64/Docker%20Desktop%20Installer.exe?utm_source=docker&utm_medium=webreferral&utm_campaign=dd-smartbutton&utm_location=module"
      : "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe?utm_source=docker&utm_medium=webreferral&utm_campaign=dd-smartbutton&utm_location=module";
  }
  if (IS_MAC) {
    return "https://desktop.docker.com/mac/main/arm64/Docker.dmg?utm_source=docker&utm_medium=webreferral&utm_campaign=dd-smartbutton&utm_location=module";
  }
  return "https://docs.docker.com/desktop/linux/install/";
}

let dockerStatusCache = { running: false, checkedAt: 0 };

function isDockerRunning(bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && now - dockerStatusCache.checkedAt < 10000) {
    return dockerStatusCache.running;
  }

  let running = false;
  try {
    execSync("docker version --format '{{.Server.Version}}'", {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    });
    running = true;
  } catch {
    // ignore
  }

  dockerStatusCache = { running, checkedAt: now };
  return running;
}

function findDockerDesktopPath() {
  if (IS_WIN) {
    const candidates = [
      `${process.env.ProgramFiles}\\Docker\\Docker\\Docker Desktop.exe`,
      `${process.env["ProgramFiles(x86)"]}\\Docker\\Docker\\Docker Desktop.exe`,
      `${process.env.LOCALAPPDATA}\\Docker\\Docker Desktop.exe`,
    ];
    return candidates.find((candidate) => existsSync(candidate)) || null;
  }
  if (IS_MAC && existsSync("/Applications/Docker.app")) {
    return "/Applications/Docker.app";
  }
  return null;
}

function startDockerDesktop() {
  if (IS_MAC) {
    try {
      spawn("open", ["-a", "Docker"], { detached: true, stdio: "ignore" }).unref();
      return true;
    } catch {
      return false;
    }
  }

  if (IS_LINUX) {
    try {
      execSync("systemctl start docker", { stdio: "pipe", timeout: 10000 });
      return true;
    } catch {
      // ignore
    }
    try {
      spawn("systemctl", ["--user", "start", "docker-desktop"], { detached: true, stdio: "ignore" }).unref();
      return true;
    } catch {
      return false;
    }
  }

  const exePath = findDockerDesktopPath();
  if (exePath) {
    try {
      spawn(exePath, [], { detached: true, stdio: "ignore" }).unref();
      return true;
    } catch {
      // ignore
    }
  }

  try {
    spawn("cmd", ["/c", "start", "", "Docker Desktop"], { detached: true, stdio: "ignore", shell: true }).unref();
    return true;
  } catch {
    return false;
  }
}

function areDepsOutdated(projectRoot: string) {
  const nodeModules = join(projectRoot, "node_modules");
  const lockfile = join(projectRoot, "bun.lock");
  const lockfileLegacy = join(projectRoot, "bun.lockb");

  if (!existsSync(nodeModules)) return "missing";

  const lockPath = existsSync(lockfile) ? lockfile : existsSync(lockfileLegacy) ? lockfileLegacy : null;
  if (!lockPath) return false;

  try {
    const lockTime = statSync(lockPath).mtimeMs;
    const nodeTime = statSync(nodeModules).mtimeMs;
    const pkgPath = join(projectRoot, "package.json");
    const packageTime = existsSync(pkgPath) ? statSync(pkgPath).mtimeMs : 0;
    if (lockTime > nodeTime || packageTime > nodeTime) return "outdated";
  } catch {
    return false;
  }

  return false;
}

function openUrl(url: string) {
  try {
    if (IS_WIN) {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", shell: true }).unref();
    } else if (IS_MAC) {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

async function isUrlReady(url: string, timeoutMs = 2000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", signal: controller.signal });
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForUrlReady(urls: string[], maxWaitMs = 30000, pollIntervalMs = 1000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    for (const url of urls) {
      if (await isUrlReady(url)) return true;
    }
    await sleep(pollIntervalMs);
  }
  return false;
}

function getProjectTempDir(projectRoot: string) {
  return join(projectRoot, ".1dx");
}

function getExitFlagPath(projectRoot: string) {
  return join(getProjectTempDir(projectRoot), "exit.flag");
}

function getProjectRuntimeId(projectRoot: string) {
  let hash = 0;
  for (let i = 0; i < projectRoot.length; i++) {
    hash = ((hash << 5) - hash + projectRoot.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function getExitPipeName(projectRoot: string) {
  return `1dx-exit-${getProjectRuntimeId(projectRoot)}`;
}

let exitPipeServer: net.Server | null = null;
const exitPipeClients = new Set<net.Socket>();

function setupExitPipe(projectRoot: string) {
  if (!IS_WIN) return;
  const pipePath = `\\\\.\\pipe\\${getExitPipeName(projectRoot)}`;
  exitPipeServer = net.createServer((socket) => {
    socket.unref();
    exitPipeClients.add(socket);
    socket.on("close", () => exitPipeClients.delete(socket));
    socket.on("error", () => exitPipeClients.delete(socket));
  });
  exitPipeServer.on("error", () => {});
  exitPipeServer.unref();
  exitPipeServer.listen(pipePath);
}

function signalExitPipe() {
  for (const client of exitPipeClients) {
    try { client.destroy(); } catch {}
  }
  exitPipeClients.clear();
  try { exitPipeServer?.close(); } catch {}
  exitPipeServer = null;
}

function ensureRuntimeDirs(projectRoot: string) {
  mkdirSync(getProjectTempDir(projectRoot), { recursive: true });
}

function hasWindowsTerminal() {
  if (!IS_WIN) return false;
  try {
    execSync("where wt", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

const USE_WINDOWS_TERMINAL = hasWindowsTerminal();

// wt in WindowsApps is an App Execution Alias; Bun 1.4 spawn(..., shell: false) cannot launch it directly.
function spawnWt(args: string[], options?: { cwd?: string }) {
  spawn("cmd", ["/c", "wt", ...args], {
    detached: true,
    stdio: "ignore",
    shell: false,
    cwd: options?.cwd,
  }).unref();
}

function focusWtTab(index: number) {
  if (!IS_WIN || !USE_WINDOWS_TERMINAL) return;
  spawnWt(["-w", "0", "ft", "-t", String(index)]);
}

function findLinuxTerminal() {
  const preferred = detectCurrentTerminal();
  const candidates = preferred
    ? [preferred, ...LINUX_TERMINALS.filter((name) => name !== preferred)]
    : LINUX_TERMINALS;

  for (const terminal of candidates) {
    try {
      execSync(`which ${terminal}`, { stdio: "pipe" });
      return terminal;
    } catch {
      // ignore
    }
  }
  return null;
}

function flushLinuxTerminalQueue(projectRoot: string): string | null {
  let tabs = terminalQueue.splice(0).map((tab) => ({
    title: tab.title ?? tab.safeTitle,
    tempFile: tab.tempFile,
  }));
  if (tabs.length === 0) return null;

  let terminal = findLinuxTerminal();
  if (terminal === "kwi" && detectCurrentTerminal() === "kwi") {
    const opened = openKwiTabs(tabs, projectRoot);
    if (opened === tabs.length) return `Opened ${opened} tab(s) in this kwi`;
    // Services must still start. Launch the tabs kwi did not take elsewhere.
    tabs = tabs.slice(opened);
    terminal = LINUX_TERMINALS.find((name) => name !== "kwi" && Bun.which(name)) ?? null;
  }
  if (!terminal) {
    for (const tab of tabs) {
      spawn("bash", [tab.tempFile], { detached: true, stdio: "ignore", cwd: projectRoot }).unref();
    }
    return null;
  }

  if (terminal === "konsole") {
    const target = resolveKonsoleDbusTarget();
    if (target) {
      const layoutFile = join(tmpdir(), `1dx-konsole-layout-${process.pid}.json`);
      const result = tryAttachKonsoleTabs(tabs, projectRoot, layoutFile, writeFileSync, {
        restoreFocus: true,
        target,
      });
      if (result.ok) return `Attached ${tabs.length} tab(s) to this Konsole`;
      // Services must still start. Fall through to a new window if attach fails.
    }
  }

  if (terminalSupportsBatchTabs(terminal)) {
    const tabsFile = join(getProjectTempDir(projectRoot), ".temp-linux-tabs");
    writeFileSync(tabsFile, buildKonsoleTabsFile(tabs, projectRoot));
    const launch = linuxBatchLaunchArgs(terminal, tabs, tabsFile);
    spawn(launch.command, launch.args, {
      detached: true,
      stdio: "ignore",
      cwd: projectRoot,
    }).unref();
    return `Opened a new ${terminal} window with ${tabs.length} tab(s)`;
  }

  for (const tab of tabs) {
    const launch = linuxLaunchArgs(terminal, tab.title, tab.tempFile);
    spawn(launch.command, launch.args, {
      detached: true,
      stdio: "ignore",
      cwd: projectRoot,
    }).unref();
  }
  return null;
}

// cmd.exe treats & | < > ^ as command operators even inside an `echo` argument.
// Service titles and manual commands are echoed verbatim into the generated
// .bat, so an unescaped `&&` (e.g. "cd web && npm run dev") would be EXECUTED
// instead of printed -- and if that resolves to another `1dx start` it
// recursively respawns the entire stack. Escape so echo/title print literally.
function escapeBatchEcho(text: string) {
  return text.replace(/[\^&<>|]/g, (char) => `^${char}`);
}

// In bash the header lines are wrapped in double quotes; escape the characters
// that remain special inside a double-quoted string.
function escapeBashDquote(text: string) {
  return text.replace(/[\\"`$]/g, (char) => `\\${char}`);
}

export function createTerminalScript(
  projectRoot: string,
  id: string,
  title: string,
  command: string,
  manualCommand?: string,
  closeOnFinish = false,
) {
  ensureRuntimeDirs(projectRoot);
  const displayCommand = manualCommand || command;
  const exitFlag = getExitFlagPath(projectRoot);
  const tempDir = getProjectTempDir(projectRoot);

  if (IS_WIN) {
    const isInteractive = command === "cmd" || command === "powershell";
    const safeTitle = escapeBatchEcho(title);
    const safeManual = escapeBatchEcho(displayCommand);
    const executionBlock = isInteractive
      ? `cls\necho.\necho ============================================================\necho   ${safeTitle}\necho ============================================================\necho Manual command: ${safeManual}\necho.\ncmd /k`
      : closeOnFinish
        ? `echo.\necho ============================================================\necho   ${safeTitle}\necho ============================================================\necho Manual command: ${safeManual}\necho.\n${command}\nexit /b %errorlevel%`
        : `echo.\necho ============================================================\necho   ${safeTitle}\necho ============================================================\necho Manual command: ${safeManual}\necho.\n${command}\necho.\nif exist "${exitFlag}" exit /b 0\necho Process exited. Waiting for monitor shutdown...\npowershell -NoProfile -Command "try{$c=[IO.Pipes.NamedPipeClientStream]::new('.','${getExitPipeName(projectRoot)}','In');$c.Connect(60000);$c.ReadByte()|Out-Null;$c.Close()}catch{}"\nexit /b 0`;
    const scriptContent = `@echo off\ntitle ${safeTitle}\ncd /d "${projectRoot}"\n${executionBlock}\n`;
    const tempFile = join(tempDir, `.temp-${id}.bat`);
    writeFileSync(tempFile, scriptContent);
    return tempFile;
  }

  const isInteractive = command === "bash";
  const safeTitle = escapeBashDquote(title);
  const safeManual = escapeBashDquote(displayCommand);
  const executionBlock = isInteractive
    ? `clear\necho ""\necho "============================================================"\necho "  ${safeTitle}"\necho "============================================================"\necho "Manual command: ${safeManual}"\necho ""\nexec bash`
    : closeOnFinish
      ? `echo ""\necho "============================================================"\necho "  ${safeTitle}"\necho "============================================================"\necho "Manual command: ${safeManual}"\necho ""\n${command}\nexit $?`
      : `echo ""\necho "============================================================"\necho "  ${safeTitle}"\necho "============================================================"\necho "Manual command: ${safeManual}"\necho ""\n${command}\necho ""\nif [ -f "${escapeBashDquote(exitFlag)}" ]; then exit 0; fi\necho "Process exited. Waiting for monitor shutdown..."\nwhile kill -0 ${process.pid} 2>/dev/null && [ ! -f "${escapeBashDquote(exitFlag)}" ]; do sleep 2; done`;
  const scriptContent = `#!/usr/bin/env bash\ncd "${escapeBashDquote(projectRoot)}" || exit 1\n${executionBlock}\n`;
  const tempFile = join(tempDir, `.temp-${id}.sh`);
  writeFileSync(tempFile, scriptContent);
  chmodSync(tempFile, 0o755);
  return tempFile;
}

const terminalQueue: SpawnedTab[] = [];

function spawnTerminal(
  projectRoot: string,
  id: string,
  title: string,
  command: string,
  manualCommand?: string,
  closeOnFinish = false,
) {
  const tempFile = createTerminalScript(projectRoot, id, title, command, manualCommand, closeOnFinish);
  if (shouldRunCloseOnFinishInline(IS_WIN, closeOnFinish)) {
    spawn("bash", [tempFile], { detached: true, stdio: "ignore", cwd: projectRoot }).unref();
    return;
  }
  const safeTitle = id.charAt(0).toUpperCase() + id.slice(1);
  const shouldPersistShell = command === "cmd" || command === "powershell" || command === "bash";

  if (IS_WIN) {
    if (USE_WINDOWS_TERMINAL) {
      terminalQueue.push({ safeTitle, tempFile, shouldPersistShell });
      return;
    }

    spawn("cmd", ["/c", "start", "/min", `"${title}"`, "cmd", shouldPersistShell ? "/k" : "/c", tempFile], {
      detached: true,
      stdio: "ignore",
      shell: true,
      cwd: projectRoot,
    });
    return;
  }

  if (IS_MAC || IS_LINUX) {
    terminalQueue.push({ safeTitle, tempFile, shouldPersistShell, title });
    return;
  }

  spawn("bash", [tempFile], { detached: true, stdio: "ignore", cwd: projectRoot }).unref();
}

function flushTerminalQueue(projectRoot: string, options?: { restoreFocus?: boolean }): string | null {
  if (terminalQueue.length === 0) return null;

  if (IS_WIN && USE_WINDOWS_TERMINAL) {
    const args = ["-w", "0"];
    terminalQueue.forEach((term, index) => {
      if (index > 0) args.push(";");
      args.push("nt", "--title", term.safeTitle, "-d", projectRoot, "cmd", term.shouldPersistShell ? "/k" : "/c", term.tempFile);
    });
    spawnWt(args, { cwd: projectRoot });
    terminalQueue.length = 0;

    if (options?.restoreFocus) {
      setTimeout(() => focusWtTab(0), 500);
    }
    return null;
  }

  if (IS_MAC) {
    const tabCommands = terminalQueue.map((term, index) => {
      const escaped = term.tempFile.replace(/'/g, "'\\''");
      if (index === 0) return `do script "bash '${escaped}'" in window 1`;
      return `
        tell application "System Events" to keystroke "t" using command down
        delay 0.3
        do script "bash '${escaped}'" in selected tab of window 1`;
    }).join("\n        ");

    const appleScript = `
      tell application "Terminal"
        activate
        set currentTab to selected tab of window 1
        ${tabCommands}
        set selected tab of window 1 to currentTab
      end tell`;

    try {
      execSync(`osascript -e '${appleScript.replace(/'/g, "'\\''")}'`, { stdio: "pipe" });
    } catch {
      for (const term of terminalQueue) {
        spawn("open", ["-a", "Terminal", term.tempFile], { detached: true, stdio: "ignore" }).unref();
      }
    }
    terminalQueue.length = 0;
    return null;
  }

  if (IS_LINUX) {
    return flushLinuxTerminalQueue(projectRoot);
  }

  terminalQueue.length = 0;
  return null;
}

function isPortInUse(port: number) {
  // Probe by CONNECTING, not by trying to listen. A listen-based check gives
  // false negatives on Windows: listen(port) with no host binds `::` with
  // IPV6_V6ONLY on, so it never collides with a service bound to IPv4
  // 127.0.0.1 (uvicorn --host 127.0.0.1, Vite on localhost, ...). That made
  // such services read as STOPPED while running -- which in turn made startup
  // and "start dead services" spawn duplicate tabs forever. Connecting to both
  // loopback addresses detects a listener regardless of its address family.
  return new Promise<boolean>((resolve) => {
    const hosts = ["127.0.0.1", "::1"];
    let remaining = hosts.length;
    let settled = false;
    const finish = (inUse: boolean) => {
      if (settled) return;
      if (inUse) {
        settled = true;
        resolve(true);
        return;
      }
      remaining -= 1;
      if (remaining === 0) {
        settled = true;
        resolve(false);
      }
    };
    for (const host of hosts) {
      const socket = net.connect({ host, port });
      socket.setTimeout(1000);
      socket.once("connect", () => {
        socket.destroy();
        finish(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        finish(false);
      });
      socket.once("error", () => {
        socket.destroy();
        finish(false);
      });
    }
  });
}

function getProcessOnPort(port: number) {
  try {
    if (IS_WIN) {
      // Parse netstat ourselves instead of `findstr :<port>`. findstr does a
      // substring match, so a query for :6553 also matches a listener on
      // :65535 (and the port can appear in the foreign-address column too) --
      // which could return, and later kill, the wrong PID. Here we match the
      // LISTENING row whose LOCAL address ends in exactly :<port>.
      const output = execSync("netstat -ano -p TCP", {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const wanted = String(port);
      for (const line of output.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        // columns: Proto  LocalAddress  ForeignAddress  State  PID
        if (parts.length < 5 || parts[3] !== "LISTENING") continue;
        const local = parts[1];
        if (local.slice(local.lastIndexOf(":") + 1) === wanted) {
          return parts[4] || null;
        }
      }
      return null;
    }

    const output = execSync(`lsof -i :${port} -t -sTCP:LISTEN`, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return output.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

// Cached Win32_Process snapshot for Windows command-line matching. Refreshed
// at most once per poll tick so N process-health checks don't spawn N
// PowerShell processes (powershell cold-start is ~200-500ms).
type WinProcessRow = { pid: string; image: string; cmd: string };
let winProcessSnapshot: { at: number; rows: WinProcessRow[] } | null = null;

function getWindowsProcessSnapshot(): WinProcessRow[] {
  const now = Date.now();
  if (winProcessSnapshot && now - winProcessSnapshot.at < 900) {
    return winProcessSnapshot.rows;
  }

  // PID\0ImageName\0CommandLine per line — null-separated fields avoid CSV
  // quoting headaches with arbitrary command lines.
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process | ForEach-Object {
  $img = if ($_.Name) { $_.Name } else { '' }
  $cmd = if ($_.CommandLine) { $_.CommandLine } else { '' }
  Write-Output (($_.ProcessId.ToString()) + [char]0 + $img + [char]0 + $cmd)
}
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const output = execSync(`powershell -NoProfile -EncodedCommand ${encoded}`, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 8000,
  });

  const self = String(process.pid);
  const rows: WinProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\0");
    if (parts.length < 2) continue;
    const pid = parts[0] || "";
    if (!pid || pid === self) continue;
    rows.push({ pid, image: parts[1] || "", cmd: parts[2] || "" });
  }

  winProcessSnapshot = { at: now, rows };
  return rows;
}

function getProcessByName(name: string) {
  try {
    if (IS_WIN) {
      // Prefer image-name match (fast path for real .exe names), then fall
      // back to CommandLine substring match — mirrors Unix `pgrep -f`.
      // Tools launched via bunx/npx run as bun.exe/bunx.exe/node.exe with the
      // package name only in CommandLine (e.g. `bunx.exe --bun typesafe-i18n`),
      // so image-name alone always reported them as STOPPED while running.
      const needle = name.toLowerCase();
      const rows = getWindowsProcessSnapshot();
      for (const row of rows) {
        if (row.image.toLowerCase().startsWith(needle)) {
          return { running: true, pid: row.pid };
        }
      }
      for (const row of rows) {
        if (row.cmd.toLowerCase().includes(needle)) {
          return { running: true, pid: row.pid };
        }
      }
      return { running: false, pid: null };
    }

    const output = execSync(`pgrep -f "${name}"`, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pid = output.trim().split("\n")[0];
    return pid ? { running: true, pid } : { running: false, pid: null };
  } catch {
    return { running: false, pid: null };
  }
}

function killPid(pid: string | number) {
  try {
    if (IS_WIN) {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: "pipe" });
    } else {
      execSync(`kill -9 ${pid}`, { stdio: "pipe" });
    }
    return true;
  } catch {
    return false;
  }
}

async function killPort(port: number) {
  if (!(await isPortInUse(port))) return false;
  // Prefer kill-port-process: a maintained cross-platform killer that resolves
  // IPv4/IPv6 listeners and the owning process the same way on every OS. Fall
  // back to 1dx's native taskkill/kill path if it throws (or isn't usable).
  try {
    await killPortProcess(port, { signal: "SIGKILL", silent: true });
  } catch {
    const pid = getProcessOnPort(port);
    if (pid) killPid(pid);
  }
  await sleep(800);
  return !(await isPortInUse(port));
}

function resolveKillPorts(action: OneDxAction, managed: OneDxService[]): number[] {
  if (typeof action.port === "number") return [action.port];
  if (action.serviceId) {
    const svc = managed.find((service) => service.id === action.serviceId);
    if (svc?.health?.type === "port") return [svc.health.port];
    return [...new Set(svc?.cleanup?.ports ?? [])];
  }
  return [
    ...new Set(
      managed.flatMap((service) => [
        ...(service.health?.type === "port" ? [service.health.port] : []),
        ...(service.cleanup?.ports ?? []),
      ]),
    ),
  ];
}

function areStatusesEqual(left: Record<string, ServiceStatus>, right: Record<string, ServiceStatus>) {
  const ids = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const id of ids) {
    if (left[id]?.running !== right[id]?.running || left[id]?.pid !== right[id]?.pid) {
      return false;
    }
  }
  return true;
}

async function getServiceStatus(service: OneDxService): Promise<ServiceStatus> {
  if (service.health?.type === "ambient" && service.health.check === "docker") {
    return { running: isDockerRunning(), pid: null };
  }

  if (service.health?.type === "port") {
    const running = await isPortInUse(service.health.port);
    return {
      running,
      pid: running ? getProcessOnPort(service.health.port) : null,
    };
  }

  if (service.health?.type === "process") {
    return getProcessByName(service.health.name);
  }

  return { running: false, pid: null };
}

function getSupabaseMigrationOrderingGuard(output: string) {
  const guardLine = "Found local migration files to be inserted before the last migration on remote database.";
  if (!output.includes(guardLine) || !output.includes("--include-all")) return null;

  const migrations = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("supabase\\migrations\\") || line.startsWith("supabase/migrations/"));

  return { migrations };
}

function getManagedServices(services: OneDxService[]) {
  return services.filter((service) => !service.ambient);
}

function collectCleanupTargets(services: OneDxService[]) {
  const managed = getManagedServices(services);
  return {
    services: managed,
    ports: [...new Set(managed.flatMap((s) => s.cleanup?.ports || []))],
    processNames: [...new Set(managed.flatMap((s) => s.cleanup?.processNames || []))],
    commandNeedles: [...new Set(managed.flatMap((s) => s.cleanup?.commandLineContains || []))],
  };
}

function stopServicesWindows(projectRoot: string, targets: ReturnType<typeof collectCleanupTargets>, includeManagedTerminalShells: boolean) {
  const { ports, processNames, commandNeedles } = targets;
  const pids = new Set<string>();

  for (const port of ports) {
    const pid = getProcessOnPort(port);
    if (pid) pids.add(pid);
  }
  for (const name of processNames) {
    const proc = getProcessByName(name);
    if (proc.pid) pids.add(proc.pid);
  }

  if (pids.size > 0) {
    const pidArgs = [...pids].flatMap((pid) => ["/PID", pid]);
    try { execSync(`taskkill /F /T ${pidArgs.join(" ")}`, { stdio: "ignore" }); } catch {}
  }

  const needsCim = commandNeedles.length > 0 || includeManagedTerminalShells;
  if (!needsCim) return;

  const tempDir = getProjectTempDir(projectRoot);
  const escapeSingle = (v: string) => v.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$self = ${process.pid}
$targetPids = New-Object 'System.Collections.Generic.HashSet[int]'
$procs = Get-CimInstance Win32_Process
foreach ($p in $procs) {
  if (-not $p.CommandLine) { continue }
  ${commandNeedles.map((n) => `if ($p.CommandLine -like '*${escapeSingle(n)}*') { [void]$targetPids.Add([int]$p.ProcessId) }`).join("\n  ")}
  ${includeManagedTerminalShells ? `if ($p.ProcessId -ne $self -and $p.CommandLine -like '*${escapeSingle(tempDir)}*' -and $p.CommandLine -like '*.temp-*') { [void]$targetPids.Add([int]$p.ProcessId) }` : ""}
}
[void]$targetPids.Remove($self)
if ($targetPids.Count -gt 0) {
  $a = @('/F','/T'); foreach ($id in $targetPids) { $a += '/PID'; $a += "$id" }
  & taskkill @a 2>&1 | Out-Null
}`;

  const encoded = Buffer.from(script, "utf16le").toString("base64");
  spawnSync("powershell", ["-NoProfile", "-EncodedCommand", encoded], { stdio: "ignore", timeout: 15000 });
}

function stopServicesUnix(projectRoot: string, targets: ReturnType<typeof collectCleanupTargets>, includeManagedTerminalShells: boolean) {
  const { ports, processNames, commandNeedles } = targets;
  const pids = new Set<string>();

  for (const port of ports) {
    const pid = getProcessOnPort(port);
    if (pid) pids.add(pid);
  }
  for (const name of processNames) {
    const proc = getProcessByName(name);
    if (proc.pid) pids.add(proc.pid);
  }
  for (const pid of pids) {
    killPid(pid);
  }

  const allNeedles = [...commandNeedles];
  if (includeManagedTerminalShells) allNeedles.push(getProjectTempDir(projectRoot));
  for (const needle of allNeedles) {
    try { execSync(`pkill -f "${needle.replace(/"/g, '\\"')}"`, { stdio: "ignore" }); } catch {}
  }
}

function stopServices(projectRoot: string, services: OneDxService[], options?: { includeManagedTerminalShells?: boolean }) {
  const targets = collectCleanupTargets(services);
  if (targets.services.length === 0 && !options?.includeManagedTerminalShells) return;

  const includeShells = options?.includeManagedTerminalShells ?? false;
  if (IS_WIN) {
    stopServicesWindows(projectRoot, targets, includeShells);
  } else {
    stopServicesUnix(projectRoot, targets, includeShells);
  }
}

function cleanupRuntime(projectRoot: string, config: OneDxConfig) {
  ensureRuntimeDirs(projectRoot);
  try { writeFileSync(getExitFlagPath(projectRoot), "1"); } catch {}

  signalExitPipe();
  stopServices(projectRoot, config.services);

  try { unlinkSync(getExitFlagPath(projectRoot)); } catch {}
  try { rmSync(getProjectTempDir(projectRoot), { recursive: true, force: true }); } catch {}
}

function resolveStartupCommand(service: OneDxService, running: boolean) {
  if (!service.start) {
    return null;
  }

  // Some services, like Supabase edge functions, still need a terminal even when
  // their main health check is already passing. In that case we switch to the
  // lighter manual command instead of rerunning the full bootstrap command.
  if (running && service.startPolicy === "always-on-startup" && service.start.manualCommand) {
    return {
      command: service.start.manualCommand,
      manualCommand: service.start.manualCommand,
    };
  }

  return {
    command: resolveServiceStartCommand(service.start, IS_WIN),
    manualCommand: service.start.manualCommand,
  };
}

const INLINE_START_TIMEOUT_MS = 10 * 60 * 1000;

async function runInlineStartCommand(
  projectRoot: string,
  service: OneDxService,
  command: string,
  manualCommand: string | undefined,
  onLog: (color: string, text: string) => void,
): Promise<boolean> {
  const tempFile = createTerminalScript(
    projectRoot,
    service.id,
    service.title,
    command,
    manualCommand,
    true,
  );
  const color = service.color || "white";
  const child = spawn("bash", [tempFile], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const append = (buf: Buffer) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      const trimmed = line.replace(/\r/g, "").trimEnd();
      if (trimmed) onLog(color, `  ${trimmed}`);
    }
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  let spawnError: Error | null = null;
  child.once("error", (error) => { spawnError = error; });

  const healthPort = service.health?.type === "port" ? service.health.port : null;
  const deadline = Date.now() + INLINE_START_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (spawnError) {
      onLog("red", `${service.title} failed: ${spawnError.message}`);
      return false;
    }
    if (healthPort && await isPortInUse(healthPort)) {
      onLog("green", `${service.title} is up on :${healthPort}`);
      child.unref();
      return true;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      if (child.exitCode === 0) {
        onLog("green", `${service.title} finished`);
        return true;
      }
      onLog("red", `${service.title} exited with ${child.signalCode ?? `code ${child.exitCode}`}`);
      return false;
    }
    await sleep(1000);
  }

  onLog("red", `${service.title} timed out after ${INLINE_START_TIMEOUT_MS / 1000}s`);
  return false;
}

function Startup({ projectRoot, config, onComplete }: { projectRoot: string; config: OneDxConfig; onComplete: () => void }) {
  const [, setStep] = useState(0);
  const [logs, setLogs] = useState<Array<{ color: string; text: string }>>([]);
  const [showSpinner, setShowSpinner] = useState(false);
  const [spinnerMessage, setSpinnerMessage] = useState("");
  const [failed, setFailed] = useState(false);
  // Run the startup sequence EXACTLY once. `onComplete` is a fresh closure on
  // every App render, so an Ink re-render (e.g. the terminal resize that fires
  // when we spawn tabs / restore focus) would otherwise re-fire this effect and
  // re-spawn every still-"dead" service -- the runaway "keeps opening more
  // tabs" bug. The ref makes it idempotent regardless of why the effect re-runs.
  const startedRef = useRef(false);

  const addLog = (color: string, text: string) => setLogs((current) => [...current, { color, text }]);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    (async () => {
      ensureRuntimeDirs(projectRoot);
      try {
        unlinkSync(getExitFlagPath(projectRoot));
      } catch {
        // ignore
      }

      addLog("cyan", `Starting ${config.project.name} development environment...\n`);

      addLog("yellow", "Checking Bun...");
      if (!isBunInstalled()) {
        addLog("red", "Bun is not installed\n");
        addLog("white", "Install Bun:");
        addLog("cyan", `  ${getBunInstallCommand()}`);
        if (isNpmAvailable()) addLog("cyan", "  npm install -g bun");
        addLog("white", "");
        addLog("yellow", "Attempting to install Bun automatically...");
        if (!installBun()) {
          addLog("red", "Auto-install failed. Please install Bun manually.");
          setFailed(true);
          return;
        }
        addLog("green", "Bun installed successfully");
      }
      addLog("green", "Bun is available");

      if (config.startup?.autoInstallDependencies) {
        addLog("yellow", "Checking local packages...");
        const depsStatus = areDepsOutdated(projectRoot);
        if (depsStatus === "missing" || depsStatus === "outdated") {
          const installCommand = config.project.dependencyInstallCommand || ["bun", "install"];
          addLog("yellow", depsStatus === "missing" ? "node_modules not found, installing dependencies..." : "Lockfile or package.json is newer than node_modules, updating...");
          setShowSpinner(true);
          setSpinnerMessage(`Running ${installCommand.join(" ")}...`);
          const [command, ...args] = installCommand;
          const result = spawnSync(command, args, {
            cwd: projectRoot,
            encoding: "utf8",
            shell: true,
            stdio: ["inherit", "pipe", "pipe"],
          });
          setShowSpinner(false);
          if (result.status !== 0) {
            const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
            addLog("red", `${installCommand.join(" ")} failed`);
            if (output) addLog("red", `  ${output.split("\n")[0]}`);
            setFailed(true);
            return;
          }
          addLog("green", "Dependencies are ready");
        } else {
          addLog("green", "Dependencies are up to date");
        }
      }

      const needsDocker = config.services.some((service) => service.health?.type === "ambient" && service.health.check === "docker");
      if (needsDocker) {
        addLog("yellow", "Checking Docker...");
        if (!isDockerInstalled()) {
          addLog("red", "Docker is not installed or not on PATH");
          addLog("cyan", `  ${getDockerDownloadUrl()}`);
          setFailed(true);
          return;
        }
        addLog("green", "Docker CLI found");
        if (!isDockerRunning()) {
          addLog("yellow", "Docker engine not running, attempting to start Docker Desktop...");
          if (!startDockerDesktop()) {
            addLog("red", "Failed to start Docker Desktop");
            setFailed(true);
            return;
          }
          setShowSpinner(true);
          setSpinnerMessage("Waiting for Docker engine to start...");
          let waited = 0;
          let ready = false;
          while (waited < 60000) {
            await sleep(2000);
            waited += 2000;
            setSpinnerMessage(`Waiting for Docker engine to start... (${Math.floor(waited / 1000)}s / 60s)`);
            if (isDockerRunning(true)) {
              ready = true;
              break;
            }
          }
          setShowSpinner(false);
          if (!ready) {
            addLog("red", "Docker engine did not become ready in time");
            setFailed(true);
            return;
          }
        }
        addLog("green", "Docker engine is running");
      }

      setStep(1);
      const statuses: Record<string, ServiceStatus> = {};
      for (const service of config.services) {
        statuses[service.id] = await getServiceStatus(service);
      }

      addLog("cyan", "\nSpawning terminals...\n");
      for (const service of config.services) {
        if (!service.start) continue;
        let running = statuses[service.id]?.running;

        // onPortInUse: "kill" -> reclaim the port from whatever holds it (a
        // stale dev server, another project on the same port) so this service
        // can bind, instead of being skipped as "already running".
        if (running && service.onPortInUse === "kill" && service.health?.type === "port") {
          addLog(service.color || "white", `Port ${service.health.port} busy -- freeing it for ${service.title}`);
          await killPort(service.health.port);
          running = false;
        }

        const shouldStart = service.startPolicy === "always-on-startup" || !running;
        if (!shouldStart) continue;

        const startupCommand = resolveStartupCommand(service, running);
        if (!startupCommand) continue;

        const closeOnFinish = service.closeTerminalOnFinish ?? false;
        if (shouldRunCloseOnFinishInline(IS_WIN, closeOnFinish)) {
          addLog(service.color || "white", `Starting ${service.title}...`);
          setShowSpinner(true);
          setSpinnerMessage(`Starting ${service.title}...`);
          const ok = await runInlineStartCommand(
            projectRoot,
            service,
            startupCommand.command,
            startupCommand.manualCommand,
            addLog,
          );
          setShowSpinner(false);
          if (!ok) {
            addLog("red", `${service.title} failed to start`);
          }
          continue;
        }

        spawnTerminal(
          projectRoot,
          service.id,
          service.title,
          startupCommand.command,
          startupCommand.manualCommand,
          closeOnFinish,
        );
        addLog(service.color || "white", `Queued: ${service.title}`);
      }

      const spawnResult = flushTerminalQueue(projectRoot, { restoreFocus: true });
      if (spawnResult) addLog(spawnResult.startsWith("Attached") ? "green" : "yellow", spawnResult);
      addLog("cyan", "Spawned all terminals");

      if (config.startup?.autoOpenFrontend && config.project.frontendUrl) {
        addLog("yellow", `Waiting for frontend to be ready at ${config.project.frontendUrl}...`);
        setShowSpinner(true);
        setSpinnerMessage("Waiting for frontend dev server...");
        const ready = await waitForUrlReady([
          config.project.frontendUrl,
          config.project.frontendUrl.replace("localhost", "127.0.0.1"),
        ], 30000, 1000);
        setShowSpinner(false);
        if (ready) {
          if (openUrl(config.project.frontendUrl)) {
            addLog("green", `Opened frontend in browser (${config.project.frontendUrl})`);
          } else {
            addLog("yellow", `Frontend ready. Open manually: ${config.project.frontendUrl}`);
          }
        } else {
          addLog("yellow", `Frontend did not become ready in time. Open manually when ready: ${config.project.frontendUrl}`);
        }
      }

      addLog("cyan", "\nEntering monitor mode...\n");
      setStep(2);
      await sleep(1500);
      onComplete();
    })();
  }, [config, onComplete, projectRoot]);

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color="cyan">{config.project.name} / 1dx {ONE_DX_VERSION}</Text>
      <Text dimColor>{"─".repeat(45)}</Text>
      {logs.length === 0 && <Spinner message="Initializing..." />}
      {logs.map((log, index) => (
        <Text key={`${index}-${log.text}`} color={log.color}>{log.text}</Text>
      ))}
      {showSpinner && <Spinner message={spinnerMessage} />}
      {failed && (
        <Box marginTop={1}>
          <Text color="red" bold>Startup aborted. Fix the issue above and try again.</Text>
        </Box>
      )}
    </Box>
  );
}

export function Monitor({ projectRoot, config, onExit }: { projectRoot: string; config: OneDxConfig; onExit: () => void }) {
  const { suspendTerminal } = useApp();
  const { rows } = useWindowSize();
  const [statuses, setStatuses] = useState<Record<string, ServiceStatus>>({});
  const [lastUpdate, setLastUpdate] = useState(new Date());
  const [message, setMessage] = useState<string | null>(null);
  const [waitingForKey, setWaitingForKey] = useState(false);
  const [recoveryPrompt, setRecoveryPrompt] = useState<{ migrations: string[]; retryAction: OneDxAction["recovery"]["retry"] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [stoppingServiceIds, setStoppingServiceIds] = useState<string[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [activeCommand, setActiveCommand] = useState<ActiveCommand | null>(null);
  const commandViewportRef = useRef<DOMElement>(null);
  const commandContentRef = useRef<DOMElement>(null);
  const commandViewport = useBoxMetrics(commandViewportRef);
  const commandContent = useBoxMetrics(commandContentRef);

  const busyRef = useRef(false);
  const refreshingRef = useRef(false);
  const activeCommandRef = useRef<ActiveCommand | null>(null);
  const statusesRef = useRef<Record<string, ServiceStatus>>({});
  const messageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [commandKey, setCommandKey] = useState(0);

  const managedServices = useMemo(
    () => getManagedServices(config.services),
    [config.services],
  );
  const deadServices = managedServices.filter((service) => !statuses[service.id]?.running);

  const menuItems = useMemo(() => {
    return config.actions.map((action) => {
      if (action.builtIn === "start-dead") {
        return {
          ...action,
          label: deadServices.length > 0 ? `Start dead services (${deadServices.map((service) => service.id).join(", ")})` : "All services running ✓",
          value: deadServices.length > 0 ? action.id : "noop",
        };
      }
      return { ...action, value: action.id };
    });
  }, [config.actions, deadServices]);

  useEffect(() => {
    if (selectedIndex >= menuItems.length) {
      setSelectedIndex(Math.max(0, menuItems.length - 1));
    }
  }, [menuItems.length, selectedIndex]);

  const refreshStatuses = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    try {
      const nextStatuses: Record<string, ServiceStatus> = {};
      for (const service of config.services) {
        nextStatuses[service.id] = await getServiceStatus(service);
      }
      if (!areStatusesEqual(statusesRef.current, nextStatuses)) {
        statusesRef.current = nextStatuses;
        setStatuses(nextStatuses);
      }
      setLastUpdate(new Date());
    } finally {
      refreshingRef.current = false;
    }
  }, [config.services]);

  useEffect(() => {
    refreshStatuses();
    const interval = setInterval(refreshStatuses, 1000);
    return () => clearInterval(interval);
  }, [refreshStatuses]);

  const dismissTransientMessage = useCallback((delayMs = 2000, releaseBusyImmediately = false) => {
    if (releaseBusyImmediately) {
      setBusy(false);
      busyRef.current = false;
    }

    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    messageTimerRef.current = setTimeout(() => {
      messageTimerRef.current = null;
      setMessage(null);
      setStoppingServiceIds([]);
      if (!releaseBusyImmediately) {
        setBusy(false);
        busyRef.current = false;
      }
    }, delayMs);
  }, []);

  const dismissWaitingState = useCallback(() => {
    if (messageTimerRef.current) {
      clearTimeout(messageTimerRef.current);
      messageTimerRef.current = null;
    }
    activeCommandRef.current = null;
    setActiveCommand(null);
    setRecoveryPrompt(null);
    setMessage(null);
    setWaitingForKey(false);
    setBusy(false);
    busyRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      if (messageTimerRef.current) {
        clearTimeout(messageTimerRef.current);
      }
    };
  }, []);

  const handleAction = useCallback(async (value: string) => {
    if (busyRef.current) return;
    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    setMessage(null);
    busyRef.current = true;
    setBusy(true);

    const action = menuItems.find((item) => item.value === value || item.id === value);
    if (!action || value === "noop") {
      setBusy(false);
      busyRef.current = false;
      return;
    }

    if (action.mode === "external" && action.command) {
      try {
        await suspendTerminal(() => {
          const result = spawnSync(action.command, action.args || [], { cwd: projectRoot, stdio: "inherit", shell: true });
          if (result.error) throw result.error;
          if (result.status !== 0) throw new Error(`exit code ${result.status ?? result.signal ?? "unknown"}`);
        });
        setMessage(`✓ ${action.label} completed`);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        setMessage(`✗ ${action.label} failed: ${text}`);
      }
      dismissTransientMessage(2000, true);
      return;
    }

    if (action.mode === "inline" && action.command) {
      const command = {
        command: action.command,
        args: action.args || [],
        label: action.label,
        action,
      };
      activeCommandRef.current = command;
      setActiveCommand(command);
      return;
    }

    switch (action.builtIn) {
      case "stop-services":
        setMessage("Stopping all services...");
        const servicesToStop = managedServices.filter((service) => statusesRef.current[service.id]?.running);
        setStoppingServiceIds(servicesToStop.map((service) => service.id));
        stopServices(projectRoot, servicesToStop);
        await refreshStatuses();
        setStoppingServiceIds([]);
        setMessage("✓ Stop commands sent");
        dismissTransientMessage(2000, true);
        return;
      case "start-dead":
        if (deadServices.length === 0) {
          setBusy(false);
          busyRef.current = false;
          return;
        }
        setMessage("Starting dead services...");
        for (const service of deadServices) {
          if (!service.start) continue;
          const closeOnFinish = service.closeTerminalOnFinish ?? false;
          const command = resolveServiceStartCommand(service.start, IS_WIN);
          if (shouldRunCloseOnFinishInline(IS_WIN, closeOnFinish)) {
            await runInlineStartCommand(
              projectRoot,
              service,
              command,
              service.start.manualCommand,
              (_color, text) => setMessage(text),
            );
            continue;
          }
          spawnTerminal(
            projectRoot,
            service.id,
            service.title,
            command,
            service.start.manualCommand,
            closeOnFinish,
          );
        }
        flushTerminalQueue(projectRoot);
        setMessage(`✓ Started: ${deadServices.map((service) => service.id).join(", ")}`);
        await refreshStatuses();
        dismissTransientMessage(2000, true);
        return;
      case "open-url":
        if (!action.url) {
          setMessage("No URL configured");
        } else if (openUrl(action.url)) {
          setMessage(`✓ Opened ${action.label} (${action.url})`);
        } else {
          setMessage(`Open manually: ${action.url}`);
        }
        dismissTransientMessage(2000, true);
        return;
      case "open-frontend":
        if (!config.project.frontendUrl) {
          setMessage("No frontend URL configured");
          dismissTransientMessage(2000, true);
          return;
        }
        const ready = await waitForUrlReady([
          config.project.frontendUrl,
          config.project.frontendUrl.replace("localhost", "127.0.0.1"),
        ], 5000, 500);
        if (!ready) {
          setMessage(`Frontend is still starting. Try again in a moment (${config.project.frontendUrl})`);
        } else if (openUrl(config.project.frontendUrl)) {
          setMessage(`✓ Opened frontend (${config.project.frontendUrl})`);
        } else {
          setMessage(`Open manually: ${config.project.frontendUrl}`);
        }
        dismissTransientMessage(2000, true);
        return;
      case "new-terminal":
        spawnTerminal(projectRoot, `custom-term-${Date.now()}`, `${config.project.name} Terminal`, IS_WIN ? "cmd" : "bash", "Interactive shell");
        flushTerminalQueue(projectRoot);
        setMessage("✓ Opened new terminal tab");
        dismissTransientMessage(2000, true);
        return;
      case "kill-port": {
        const ports = resolveKillPorts(action, managedServices);
        if (ports.length === 0) {
          setMessage("No port configured to free");
          dismissTransientMessage(2000, true);
          return;
        }
        setMessage(`Freeing port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}...`);
        let freed = 0;
        for (const targetPort of ports) {
          if (await killPort(targetPort)) freed += 1;
        }
        await refreshStatuses();
        setMessage(
          freed > 0
            ? `✓ Freed ${freed} port${freed > 1 ? "s" : ""} (${ports.join(", ")})`
            : `Nothing was listening on ${ports.join(", ")}`,
        );
        dismissTransientMessage(2000, true);
        return;
      }
      case "refresh":
        await refreshStatuses();
        setBusy(false);
        busyRef.current = false;
        return;
      case "exit":
        onExit();
        return;
      default:
        setBusy(false);
        busyRef.current = false;
    }
  }, [deadServices, dismissTransientMessage, suspendTerminal, managedServices, menuItems, onExit, projectRoot, refreshStatuses]);

  const retryRecovery = useCallback(() => {
    if (!recoveryPrompt) return;
    const retryAction: ActiveCommand = {
      command: recoveryPrompt.retryAction.command,
      args: recoveryPrompt.retryAction.args || [],
      label: recoveryPrompt.retryAction.label,
    };
    busyRef.current = true;
    setBusy(true);
    setRecoveryPrompt(null);
    setWaitingForKey(false);
    setMessage(null);
    activeCommandRef.current = retryAction;
    setCommandKey((value) => value + 1);
    setActiveCommand(retryAction);
  }, [recoveryPrompt]);

  const onCommandDone = useCallback((success: boolean, output: string) => {
    const currentAction = activeCommandRef.current?.action;
    if (success) {
      setRecoveryPrompt(null);
      if (currentAction?.onSuccess) {
        const nextCommand: ActiveCommand = {
          command: currentAction.onSuccess.command,
          args: currentAction.onSuccess.args || [],
          label: currentAction.onSuccess.label,
        };
        activeCommandRef.current = nextCommand;
        setCommandKey((value) => value + 1);
        setActiveCommand(nextCommand);
        return;
      }

      messageTimerRef.current = setTimeout(() => {
        activeCommandRef.current = null;
        setActiveCommand(null);
        setMessage(null);
        setBusy(false);
        busyRef.current = false;
      }, 500);
      return;
    }

    if (currentAction?.recovery?.kind === "supabaseMigrationOrderingGuard") {
      const prompt = getSupabaseMigrationOrderingGuard(output);
      if (prompt) {
        setRecoveryPrompt({ migrations: prompt.migrations, retryAction: currentAction.recovery.retry });
        setWaitingForKey(false);
        setMessage(null);
        return;
      }
    }

    setRecoveryPrompt(null);
    setMessage("Command failed - press any key to continue");
    setWaitingForKey(true);
  }, []);

  useInput(
    useCallback((input, key) => {
      if (recoveryPrompt) {
        const inputLower = input.toLowerCase();
        if (key.return || inputLower === "a") {
          retryRecovery();
          return;
        }
        if (key.escape || inputLower === "c" || inputLower === "q") {
          dismissWaitingState();
          return;
        }
        return;
      }

      if (waitingForKey) {
        dismissWaitingState();
        return;
      }

      if (busyRef.current) return;

      if (input) {
        const inputLower = input.toLowerCase();
        const matchedItem = menuItems.find((item) => item.shortcut === inputLower);
        if (matchedItem) {
          handleAction(matchedItem.value);
          return;
        }
      }

      if (key.home || key.end) {
        setSelectedIndex(key.home ? 0 : Math.max(0, menuItems.length - 1));
        return;
      }
      if (key.pageUp || key.pageDown) {
        const direction = key.pageUp ? -1 : 1;
        setSelectedIndex((index) => Math.max(0, Math.min(menuItems.length - 1, index + direction * Math.max(1, Math.floor(rows / 2)))));
        return;
      }
      if (key.upArrow) {
        setSelectedIndex((index) => (index > 0 ? index - 1 : index));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((index) => (index < menuItems.length - 1 ? index + 1 : index));
        return;
      }

      if (key.return) {
        const selected = menuItems[selectedIndex];
        if (selected) handleAction(selected.value);
      }
    }, [dismissWaitingState, handleAction, menuItems, recoveryPrompt, retryRecovery, rows, selectedIndex, waitingForKey]),
    { isActive: !busy || waitingForKey || recoveryPrompt !== null },
  );

  return (
    <Box flexDirection="column" paddingX={1} paddingTop={1} height={Math.max(1, rows - 1)} overflow="hidden">
      <Box marginBottom={1} flexShrink={0}>
        <Text bold color="cyan" wrap="truncate-end">{config.project.name} / 1dx {ONE_DX_VERSION}</Text>
      </Box>

      <Box flexDirection="column" marginBottom={1} maxHeight={Math.max(0, Math.floor(rows / 2) - 2)} overflow="hidden">
        <Text dimColor>{"─".repeat(55)}</Text>
        {config.services.map((service) => (
          <ServiceRow
            key={service.id}
            service={service}
            status={statuses[service.id] || { running: false, pid: null }}
            stopping={stoppingServiceIds.includes(service.id)}
          />
        ))}
        <Text dimColor>{"─".repeat(55)}</Text>
        <Text dimColor>Updated: {lastUpdate.toLocaleTimeString()}</Text>
      </Box>

      {activeCommand ? (
        <Box
          ref={commandViewportRef}
          flexDirection="column"
          flexGrow={1}
          minHeight={1}
          overflow="hidden"
          contentOffsetY={Math.max(0, commandContent.height - commandViewport.clientHeight)}
        >
          <Box ref={commandContentRef} flexDirection="column" flexShrink={0}>
            <CommandRunner
              key={commandKey}
              cwd={projectRoot}
              command={activeCommand.command}
              args={activeCommand.args}
              label={activeCommand.label}
              onDone={onCommandDone}
              maxLines={Math.max(5, rows - 18)}
            />
            {recoveryPrompt ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color="yellow">Command was blocked by out-of-order migration guard. Retry with the relaxed mode?</Text>
                {recoveryPrompt.migrations.map((migration) => (
                  <Text key={migration} dimColor>  {migration}</Text>
                ))}
                <Text dimColor>Enter or a = retry, Esc or c = cancel</Text>
              </Box>
            ) : waitingForKey && (
              <Box marginTop={1}>
                <Text color="yellow">{message}</Text>
              </Box>
            )}
          </Box>
        </Box>
      ) : message ? (
        <Box marginTop={1}>
          <Text color="yellow">{message}</Text>
        </Box>
      ) : (
        <ActionMenu items={menuItems} selectedIndex={selectedIndex} />
      )}
    </Box>
  );
}

function App({ projectRoot, config }: RuntimeOptions) {
  const { exit } = useApp();
  const [mode, setMode] = useState<"startup" | "monitor">("startup");
  const enterMonitor = useCallback(() => setMode("monitor"), []);

  // Keep raw-mode Ctrl+C available during startup and while actions are busy.
  // Ink exits through waitUntilExit(), which owns all runtime cleanup.
  useInput(() => {});

  if (mode === "startup") {
    return <Startup projectRoot={projectRoot} config={config} onComplete={enterMonitor} />;
  }
  return <Monitor projectRoot={projectRoot} config={config} onExit={exit} />;
}

export function startMonitor(projectRoot: string, config: OneDxConfig) {
  ensureRuntimeDirs(projectRoot);
  setupExitPipe(projectRoot);
  const app = render(<App projectRoot={projectRoot} config={config} />, {
    incrementalRendering: true,
  });
  const unmount = () => app.unmount();
  process.on("SIGINT", unmount);
  process.on("SIGTERM", unmount);

  return app.waitUntilExit().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    process.off("SIGINT", unmount);
    process.off("SIGTERM", unmount);
    cleanupRuntime(projectRoot, config);
    process.stdout.write(`${config.project.name} Dev Monitor stopped.\n`);
    process.exit(process.exitCode ?? 0);
  });
}
