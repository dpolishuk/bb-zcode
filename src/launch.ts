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

function prereleaseOf(version: string): string[] {
  const dash = version.indexOf("-");
  return dash < 0 ? [] : version.slice(dash + 1).split(".");
}

/** Ascending semver-style order: a release outranks its own prereleases. */
function comparePrerelease(left: string[], right: string[]): number {
  if (!left.length || !right.length)
    return left.length ? -1 : right.length ? 1 : 0;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i];
    const r = right[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = /^\d+$/.test(l);
    const rn = /^\d+$/.test(r);
    if (ln && rn) return Number(l) - Number(r);
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

function newestFirst(a: string, b: string): number {
  const left = a.split("-")[0].split(".");
  const right = b.split("-")[0].split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const order = Number(right[i] ?? 0) - Number(left[i] ?? 0);
    if (order !== 0) return order;
  }
  return comparePrerelease(prereleaseOf(b), prereleaseOf(a));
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
 * Info.plist of the macOS app bundle that contains the selected executable,
 * including a relocated bundle such as ~/Applications/ZCode.app. Undefined
 * when the executable is not inside an app bundle.
 */
function bundlePlistPath(executable: string): string | undefined {
  // Only macOS bundles have this layout, so the path shape is the check.
  const normalized =
    process.platform === "win32"
      ? executable.replaceAll("\\", "/")
      : executable;
  const match = /^(.*\.app)\/Contents\//.exec(normalized);
  return match ? join(match[1], "Contents", "Info.plist") : undefined;
}

function readBundlePlist(executable: string): string | undefined {
  const plist = bundlePlistPath(executable);
  if (!plist) return undefined;
  try {
    return readFileSync(plist, "utf8");
  } catch {
    return undefined;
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
  const plist = readBundlePlist(executable);
  if (plist !== undefined) {
    const version = plist.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
    )?.[1];
    if (version) return version;
  }
  return runtimeVersions(env)[0];
}

/**
 * Whether the desktop version is stated by the host rather than guessed from
 * the runtime cache: ZCODE_APP_VERSION, or a readable plist in the macOS app
 * bundle that contains the selected executable.
 */
function desktopVersionIsKnown(
  env: NodeJS.ProcessEnv,
  executable: string,
): boolean {
  if (env.ZCODE_APP_VERSION?.trim()) return true;
  return readBundlePlist(executable) !== undefined;
}

function runtimeCatalog(env: NodeJS.ProcessEnv, executable: string) {
  const endpoint = endpointDir(env);
  if (!endpoint) return undefined;
  // A known desktop version only trusts its own cache; a catalog cached by an
  // older desktop must not replace the current app-bundled JSON. Only when the
  // version is unknown does the newest cached catalog stand in for it.
  const known = desktopVersionIsKnown(env, executable);
  const version = known ? desktopVersion(env, executable) : undefined;
  const candidates = known ? (version ? [version] : []) : runtimeVersions(env);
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
    if (!childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
      // An explicit catalog keeps its own installation's version: the cache
      // may belong to another install, so only fill the version here and let
      // the plist beside the explicit catalog supply it otherwise.
      const runtime = runtimeCatalog(childEnv, executable);
      const version = runtime?.version ?? desktopVersion(childEnv, executable);
      childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE =
        runtime?.path ?? (existsSync(config) ? config : undefined);
      if (version) childEnv.ZCODE_APP_VERSION ||= version;
    }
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
