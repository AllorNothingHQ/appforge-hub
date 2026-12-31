import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import getPort, { portNumbers } from "get-port";
import { AUTH_USERNAME } from "../auth/signin.js";
import { refreshSigninModule, resetSetupLog, serveSigninRequest } from "./signin-ipc.js";

const RUNTIME_TEMPLATE_DIR = process.env.APPFORGE_RUNTIME_TEMPLATE || path.resolve("./runtime-template");
const CRASH_DETECT_WINDOW_MS = 900;
const LOG_LINE_LIMIT = 300;
/** How long a stopped app may take to exit before it is killed the hard way. */
const STOP_GRACE_MS = 3000;

interface RunningApp {
  proc: ChildProcess;
  port: number;
  /** True if the process ended within its first CRASH_DETECT_WINDOW_MS. */
  crashed: Promise<boolean>;
}

interface RunResult {
  port: number;
  crashed: boolean;
  /** Tail of stderr, only set when crashed is true */
  error?: string;
}

const running = new Map<string, RunningApp>();
/** Apps whose process is about to be made. A second start joins the first one instead of making another process. */
const launching = new Map<string, Promise<RunningApp>>();
/** Apps that were told to stop and have not exited yet. */
const stopping = new Map<string, Promise<void>>();
const logs = new Map<string, string[]>();

function appendLog(projectId: string, line: string) {
  const buf = logs.get(projectId) || [];
  buf.push(line);
  if (buf.length > LOG_LINE_LIMIT) buf.splice(0, buf.length - LOG_LINE_LIMIT);
  logs.set(projectId, buf);
}

/** The session cookie name of a generated app. Only this cookie passes the preview proxy, in both directions. */
export function appCookieName(projectId: string): string {
  return `afapp_${projectId}`;
}

export function isRunning(projectId: string): boolean {
  return running.has(projectId);
}

export function getRunningPort(projectId: string): number | undefined {
  return running.get(projectId)?.port;
}

export function getLogs(projectId: string): string {
  return (logs.get(projectId) || []).join("\n");
}

/** Why generated apps cannot run here, or null. Without Node's permission model nothing would confine their code. */
export function sandboxProblem(): string | null {
  if (process.allowedNodeEnvironmentFlags.has("--permission")) return null;
  return `Generated apps cannot run: Node ${process.version} has no sandbox (--permission). Use Node 22.13 or later.`;
}

export async function startApp(projectId: string, projectDir: string): Promise<RunResult> {
  let app = running.get(projectId);
  if (!app) {
    let launch = launching.get(projectId);
    if (!launch) {
      launch = launchApp(projectId, projectDir).finally(() => launching.delete(projectId));
      launching.set(projectId, launch);
    }
    app = await launch;
  }
  if (await app.crashed) return { port: app.port, crashed: true, error: getLogs(projectId).slice(-4000) };
  return { port: app.port, crashed: false };
}

async function launchApp(projectId: string, projectDir: string): Promise<RunningApp> {
  const problem = sandboxProblem();
  if (problem) throw new Error(problem);
  const port = await getPort({ port: portNumbers(4100, 4999) });
  // Apps made since hub 0.2.0 carry a copy of the sign-in module; keep it the same as the hub's.
  refreshSigninModule(projectDir);
  resetSetupLog(projectId);
  const nodeModulesPath = path.join(RUNTIME_TEMPLATE_DIR, "node_modules");
  logs.set(projectId, []);

  // Generated code is written by an AI from a prompt, so it is treated as untrusted:
  //  * it gets a minimal environment, never the server's own (AI keys, secrets);
  //  * the permission model limits it to its own project folder and the shared
  //    modules, so it cannot read the admin database or other projects, and cannot start other processes.
  const permissionArgs = [
    "--permission",
    `--allow-fs-read=${projectDir}`,
    `--allow-fs-read=${RUNTIME_TEMPLATE_DIR}`,
    `--allow-fs-write=${projectDir}`,
    // Newer Node versions also gate network access; the app has to listen on its port.
    ...(process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : []),
  ];
  const proc = spawn(process.execPath, [...permissionArgs, "server.js"], {
    cwd: projectDir,
    env: {
      PATH: process.env.PATH ?? "",
      TZ: process.env.TZ ?? "UTC",
      NODE_ENV: "production",
      PORT: String(port),
      NODE_PATH: nodeModulesPath,
      DB_PATH: path.join(projectDir, "data.sqlite"),
      // Only apps made before hub 0.2.0 use this (their own copy of lib/auth.js signs JWTs with it).
      APP_JWT_SECRET: `project-${projectId}`,
      // Apps made since 0.2.0 (lib/auth.js "appforge-auth: 2") follow the AoN Sign-In Spec: the first account
      // is AUTH_USERNAME, the session cookie has a per-app name the preview proxy lets through, and password
      // hashing runs in the hub over the IPC channel (the permission model blocks the argon2 native addon).
      AUTH_USERNAME,
      APP_SESSION_COOKIE: appCookieName(projectId),
      APPFORGE_SIGNIN_IPC: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  proc.on("message", (msg) => serveSigninRequest(proc, projectId, msg));

  proc.stdout?.on("data", (d) => appendLog(projectId, d.toString()));
  proc.stderr?.on("data", (d) => appendLog(projectId, d.toString()));
  // Only forget this process: after a restart the old process exits later and must not drop the new one.
  proc.on("exit", () => {
    if (running.get(projectId)?.proc === proc) running.delete(projectId);
  });

  // Give the process a short window to crash on boot (missing module,
  // syntax error, thrown exception before listen()) so callers can react
  // instead of reporting a fake success.
  const crashed = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), CRASH_DETECT_WINDOW_MS);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

  const app: RunningApp = { proc, port, crashed };
  running.set(projectId, app);
  return app;
}

/**
 * Stops an app at once and resolves when its process has exited. Until then it still holds its files: on Windows
 * the project folder cannot be deleted. An app that ignores SIGTERM is killed after STOP_GRACE_MS.
 */
export function stopApp(projectId: string): Promise<void> {
  const app = running.get(projectId);
  if (!app) {
    // Its process is about to be made: wait for it, then stop it. A launch that failed has nothing to stop.
    const launch = launching.get(projectId);
    if (launch) return launch.then(() => stopApp(projectId), () => {});
    return stopping.get(projectId) ?? Promise.resolve();
  }
  running.delete(projectId);
  const { proc } = app;
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  const exited = new Promise<void>((resolve) => {
    const timer = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS);
    proc.once("exit", () => {
      clearTimeout(timer);
      if (stopping.get(projectId) === exited) stopping.delete(projectId);
      resolve();
    });
  });
  stopping.set(projectId, exited);
  proc.kill();
  return exited;
}

export function stopAll() {
  for (const id of running.keys()) void stopApp(id);
}
