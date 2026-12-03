import { createHash } from "node:crypto";
import {
  existsSync,
  accessSync,
  constants,
  readdirSync,
  readFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";

export const launchOptionsSchema = z.object({
  executable: z.string().default(""),
  args: z.array(z.string()).default([]),
  nodeExecutable: z.string().default("node"),
});
export type LaunchOptions = z.infer<typeof launchOptionsSchema>;
export interface LaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const suffix of process.platform === "win32"
      ? ["", ".exe", ".cmd"]
      : [""]) {
      const candidate = join(dir, name + suffix);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* next */
      }
    }
  }
}

function runtimePlatform(): string {
  return `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch
  }`;
}

function runtimeRoot(env: NodeJS.ProcessEnv): string {
  return join(
    env.ZCODE_DATA_BASE_DIR || env.HOME || homedir(),
    ".zcode",
    "v2",
    "runtime",
    "provider",
    runtimePlatform(),
  );
}

function endpointDir(env: NodeJS.ProcessEnv): string | undefined {
  let origin: string;
  try {
    origin = new URL(
      env.ZCODE_ENDPOINT_ORIGIN || env.ZCODE_BASE_URL || "https://zcode.z.ai",
    ).origin;
  } catch {
    return undefined;
  }
  return `endpoint-${createHash("sha256").update(origin).digest("hex").slice(0, 32)}`;
}

function newestFirst(a: string, b: string): number {
  const left = a.split(/[.-]/);
  const right = b.split(/[.-]/);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = Number(left[i] ?? 0);
    const r = Number(right[i] ?? 0);
    if (Number.isFinite(l) && Number.isFinite(r)) {
      if (l !== r) return r - l;
    } else {
      const order = String(right[i] ?? "").localeCompare(String(left[i] ?? ""));
      if (order !== 0) return order;
    }
  }
  return 0;
}

/** Desktop versions ZCode left in its runtime cache, newest first. */
function runtimeVersions(env: NodeJS.ProcessEnv): string[] {
  try {
    return readdirSync(runtimeRoot(env))
      .filter((entry) => /^\d+(\.\d+)*(-[0-9A-Za-z.]+)?$/.test(entry))
      .sort(newestFirst);
  } catch {
    return [];
  }
}

/**
 * The desktop reports its version to the account service. macOS keeps it in
 * the app bundle; elsewhere the runtime cache names the versions that ran, so
 * the newest cached one is the installed desktop.
 */
function desktopVersion(
  env: NodeJS.ProcessEnv,
  executable: string,
): string | undefined {
  const configured = env.ZCODE_APP_VERSION?.trim();
  if (configured) return configured;
  if (process.platform === "darwin" && executable === bundle) {
    try {
      return readFileSync(
        "/Applications/ZCode.app/Contents/Info.plist",
        "utf8",
      ).match(
        /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
      )?.[1];
    } catch {
      /* runtime cache below */
    }
  }
  return runtimeVersions(env)[0];
}

function runtimeCatalog(env: NodeJS.ProcessEnv, executable: string) {
  const endpoint = endpointDir(env);
  if (!endpoint) return undefined;
  const version = desktopVersion(env, executable);
  const candidates = [
    ...(version ? [version] : []),
    ...runtimeVersions(env).filter((entry) => entry !== version),
  ];
  for (const candidate of candidates) {
    const path = join(
      runtimeRoot(env),
      candidate,
      endpoint,
      "zcode-builtin.json",
    );
    if (existsSync(path)) return { path, version: candidate };
  }
  return undefined;
}

const bundle = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
const desktopCatalog =
  "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json";

export function resolveLaunch(
  raw: unknown = {},
  env: NodeJS.ProcessEnv = process.env,
): LaunchSpec {
  const options = launchOptionsSchema.parse(raw ?? {});
  const explicit = options.executable.trim() || env.BB_ZCODE_EXECUTABLE?.trim();
  const executable =
    explicit ||
    onPath("zcode", env) ||
    (process.platform === "darwin" && existsSync(bundle) ? bundle : undefined);
  if (!executable)
    throw new Error(
      "ZCode was not found. Install ZCode or set the plugin executable setting.",
    );
  const childEnv = { ...env };
  // Electron's Node mode must not leak into a separately launched CLI.
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const isScript = /\.[cm]?js$/i.test(executable);
  if (isScript) {
    const config = resolve(
      dirname(executable),
      "../config/provider/zcode-builtin.json",
    );
    const runtime = runtimeCatalog(childEnv, executable);
    const version = runtime?.version ?? desktopVersion(childEnv, executable);
    if (!childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
      childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE =
        runtime?.path ?? (existsSync(config) ? config : undefined);
    }
    if (version) childEnv.ZCODE_APP_VERSION ||= version;
  }
  if (
    process.platform === "darwin" &&
    !explicit &&
    !childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
    existsSync(desktopCatalog)
  )
    childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = desktopCatalog;
  // Both paths must be explicit: otherwise the CLI substitutes a cache path,
  // changing the builtin revision against which account overlays are checked.
  if (childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
    childEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ||= join(
      childEnv.ZCODE_DATA_BASE_DIR || childEnv.HOME || homedir(),
      ".zcode",
      "v2",
      "provider_config.json",
    );
  }
  return {
    command: isScript
      ? env.BB_ZCODE_NODE_EXECUTABLE || options.nodeExecutable
      : executable,
    args: [
      ...(isScript ? [executable] : []),
      ...options.args,
      "app-server",
      "--stdio",
      "--surface",
      "terminal",
    ],
    env: childEnv,
  };
}

export function workspaceRef(cwd: string) {
  const workspacePath = resolve(cwd || homedir());
  return { workspacePath, workspaceKey: `bb:${workspacePath}` };
}
