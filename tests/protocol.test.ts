import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import {
  baseModelId,
  modelContextWindow,
  modelForTurn,
  selectedModel,
  type Snapshot,
} from "../src/protocol.js";
import { resolveLaunch } from "../src/launch.js";

const snapshot: Snapshot = {
  session: { sessionId: "session" },
  settings: {
    model: {
      current: { providerId: "api", modelId: "model" },
      available: [
        {
          ref: { providerId: "api", modelId: "model" },
          label: "Model",
          reasoning: {
            levels: [
              { value: "disabled", label: "Off" },
              { value: "high", label: "High" },
            ],
            defaultLevel: "disabled",
          },
        },
      ],
    },
  },
};
it("supplies the native reasoning default when bb sends a placeholder or unknown value", () => {
  expect(
    modelForTurn(snapshot, "api/model", "none")?.options?.reasoningLevel,
  ).toBe("disabled");
  expect(modelForTurn(snapshot, "zcode-default")?.options?.reasoningLevel).toBe(
    "disabled",
  );
  expect(
    modelForTurn(snapshot, "api/model", "high")?.options?.reasoningLevel,
  ).toBe("high");
});
it("preserves slashes in native model ids and rejects ambiguous ids", () => {
  expect(selectedModel("api/org/model")).toEqual({
    providerId: "api",
    modelId: "org/model",
  });
  expect(() => selectedModel("unqualified")).toThrow("providerId/modelId");
});

it("preserves saved native model options when changing reasoning", () => {
  const current = {
    ...snapshot,
    settings: {
      model: {
        ...snapshot.settings.model,
        current: {
          providerId: "api",
          modelId: "model",
          options: { reasoningLevel: "disabled", maxOutputTokens: 8000 },
        },
      },
    },
  };
  expect(modelForTurn(current, "api/model", "high")?.options).toEqual({
    maxOutputTokens: 8000,
    reasoningLevel: "high",
  });
});

it("runs context-budget variants on the base model with the variant's reasoning", () => {
  const wide: Snapshot = {
    ...snapshot,
    settings: {
      model: {
        current: { providerId: "api", modelId: "model" },
        available: [
          {
            ref: { providerId: "api", modelId: "model" },
            label: "Model",
            contextWindow: 1000000,
            reasoning: snapshot.settings.model.available[0].reasoning,
          },
        ],
      },
    },
  };
  expect(modelForTurn(wide, "api/model-256k", "high")).toEqual({
    providerId: "api",
    modelId: "model",
    options: { reasoningLevel: "high" },
  });
  expect(
    modelContextWindow(wide, { providerId: "api", modelId: "model-256k" }),
  ).toBe(256000);
  expect(modelContextWindow(wide)).toBe(1000000);
  // A budget can only shrink the advertised window, never enlarge it.
  const narrow: Snapshot = {
    ...wide,
    settings: {
      model: {
        current: { providerId: "api", modelId: "model" },
        available: [
          {
            ref: { providerId: "api", modelId: "model" },
            label: "Model",
            contextWindow: 200000,
          },
        ],
      },
    },
  };
  expect(
    modelContextWindow(narrow, { providerId: "api", modelId: "model-256k" }),
  ).toBe(200000);
  expect(baseModelId(wide, { providerId: "api", modelId: "model-256k" })).toBe(
    "model",
  );
  expect(baseModelId(wide, { providerId: "api", modelId: "model" })).toBe(
    "model",
  );
});
it.each(["model-256k", "org/model-256k", "model-bb-context-256k"])(
  "preserves the canonical native model ID %s",
  (modelId) => {
    const native: Snapshot = {
      session: { sessionId: "native" },
      settings: {
        model: {
          current: { providerId: "api", modelId },
          available: [
            {
              ref: { providerId: "api", modelId },
              label: "Native model",
              contextWindow: 262144,
            },
          ],
        },
      },
    };
    expect(modelForTurn(native, `api/${modelId}`)?.modelId).toBe(modelId);
    expect(modelForTurn(native, "zcode-default")?.modelId).toBe(modelId);
    expect(modelContextWindow(native)).toBe(262144);
  },
);

it("resolves budget aliases within the selected provider", () => {
  const catalog: Snapshot = {
    session: { sessionId: "native" },
    settings: {
      model: {
        available: [
          {
            ref: { providerId: "one", modelId: "model" },
            label: "Wide",
            contextWindow: 1000000,
          },
          {
            ref: { providerId: "two", modelId: "model-256k" },
            label: "Native",
            contextWindow: 262144,
          },
        ],
      },
    },
  };
  expect(modelForTurn(catalog, "one/model-256k")?.modelId).toBe("model");
  expect(modelForTurn(catalog, "two/model-256k")?.modelId).toBe("model-256k");
});

it("falls back to the current model when a saved ID left the native catalog", () => {
  expect(
    modelForTurn(snapshot, "account:zai-individual-coding-plan/GLM-5.3"),
  ).toEqual({
    providerId: "api",
    modelId: "model",
    options: { reasoningLevel: "disabled" },
  });
  expect(modelForTurn(snapshot, "api/unknown-256k")?.modelId).toBe("model");
});

it("passes executable arguments as an argv array without a shell", () => {
  const launch = resolveLaunch(
    {
      executable: "/path with spaces/zcode.cjs",
      args: ["literal; $(value)"],
      nodeExecutable: "/node 24",
    },
    { ELECTRON_RUN_AS_NODE: "1" },
  );
  expect(launch.command).toBe("/node 24");
  expect(launch.args).toEqual([
    "/path with spaces/zcode.cjs",
    "literal; $(value)",
    "app-server",
    "--stdio",
    "--surface",
    "terminal",
  ]);
  expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});
it("only imports public SDK surfaces and declared dependencies", async () => {
  // Beyond the SDK's fixed allowlist: cron-parser computes automation
  // schedules in src/automations.ts, and app.tsx imports react hooks at
  // runtime - the bb app bundle build shims react from the shared plugin
  // runtime (globalThis.__bbPluginRuntime.react), never from node_modules.
  const scan = await experimental_scanPublicSdkOnly(process.cwd(), {
    allow: [/^cron-parser$/u, /^react$/u],
  });
  expect(scan.violations).toEqual([]);
  expect(scan.privateDependencies).toEqual([]);
});

it("uses ZCode's downloaded runtime catalog when it is newer than the bundled catalog", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-zcode-runtime-catalog-"));
  const platform = `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch
  }`;
  const directory = join(
    root,
    ".zcode",
    "v2",
    "runtime",
    "provider",
    platform,
    "4.0.0",
    "endpoint-78d7c3bef4024722642626fe3669a799",
  );
  mkdirSync(directory, { recursive: true });
  const catalog = join(directory, "zcode-builtin.json");
  writeFileSync(catalog, "{}");
  const launch = resolveLaunch(
    { executable: "/custom/zcode.cjs" },
    {
      HOME: root,
      ZCODE_APP_VERSION: "4.0.0",
      ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai",
    },
  );
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(catalog);
});

it("pins both provider paths so account overlays use the CLI's builtin revision", () => {
  const launch = resolveLaunch(
    { executable: "/custom/zcode.cjs" },
    {
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/builtin.json",
      ZCODE_DATA_BASE_DIR: "/isolated",
    },
  );
  expect(launch.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe(
    "/isolated/.zcode/v2/provider_config.json",
  );
});

it("takes the desktop version from ZCode's runtime cache when no version is set", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-zcode-runtime-version-"));
  const platform = `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch
  }`;
  const endpoint = "endpoint-78d7c3bef4024722642626fe3669a799";
  for (const version of ["4.0.0", "4.1.2"]) {
    const directory = join(
      root,
      ".zcode",
      "v2",
      "runtime",
      "provider",
      platform,
      version,
      endpoint,
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "zcode-builtin.json"), "{}");
  }
  const launch = resolveLaunch(
    { executable: "/opt/ZCode/resources/glm/zcode.cjs" },
    { HOME: root, ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai" },
  );
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.1.2");
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(
    join(
      root,
      ".zcode",
      "v2",
      "runtime",
      "provider",
      platform,
      "4.1.2",
      endpoint,
      "zcode-builtin.json",
    ),
  );
});

function runtimeCacheFixture(prefix: string, versions: string[]) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const platform = `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch
  }`;
  const endpoint = "endpoint-78d7c3bef4024722642626fe3669a799";
  const catalogFor = (version: string) =>
    join(
      root,
      ".zcode",
      "v2",
      "runtime",
      "provider",
      platform,
      version,
      endpoint,
      "zcode-builtin.json",
    );
  for (const version of versions) {
    const catalog = catalogFor(version);
    mkdirSync(join(catalog, ".."), { recursive: true });
    writeFileSync(catalog, "{}");
  }
  const bundled = join(
    root,
    "app",
    "resources",
    "config",
    "provider",
    "zcode-builtin.json",
  );
  mkdirSync(join(bundled, ".."), { recursive: true });
  writeFileSync(bundled, "{}");
  const executable = join(root, "app", "resources", "glm", "zcode.cjs");
  return { root, bundled, executable, catalogFor };
}

it("keeps the bundled catalog when the known desktop version has no runtime cache", () => {
  const f = runtimeCacheFixture("bb-zcode-known-version-", ["4.0.0"]);
  const launch = resolveLaunch(
    { executable: f.executable },
    {
      HOME: f.root,
      ZCODE_APP_VERSION: "4.1.2",
      ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai",
    },
  );
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(f.bundled);
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.1.2");
});

it("still uses the runtime cache of the known desktop version when it exists", () => {
  const f = runtimeCacheFixture("bb-zcode-known-cached-", ["4.0.0", "4.1.2"]);
  const launch = resolveLaunch(
    { executable: f.executable },
    {
      HOME: f.root,
      ZCODE_APP_VERSION: "4.1.2",
      ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai",
    },
  );
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(
    f.catalogFor("4.1.2"),
  );
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.1.2");
});

it("leaves the version unset for an explicit catalog even when a cache exists", () => {
  const f = runtimeCacheFixture("bb-zcode-explicit-catalog-", ["4.0.0"]);
  const explicit = join(f.root, "explicit", "zcode-builtin.json");
  mkdirSync(join(explicit, ".."), { recursive: true });
  writeFileSync(explicit, "{}");
  const launch = resolveLaunch(
    { executable: f.executable },
    {
      HOME: f.root,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: explicit,
      ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai",
    },
  );
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(explicit);
  // The plist beside the explicit catalog supplies the version instead.
  expect(launch.env.ZCODE_APP_VERSION).toBeUndefined();
});

it("reads a relocated macOS bundle's plist before older cached versions", () => {
  const f = runtimeCacheFixture("bb-zcode-relocated-bundle-", ["4.0.0"]);
  const contents = join(f.root, "Applications", "ZCode.app", "Contents");
  const executable = join(contents, "Resources", "glm", "zcode.cjs");
  const bundled = join(
    contents,
    "Resources",
    "config",
    "provider",
    "zcode-builtin.json",
  );
  mkdirSync(join(executable, ".."), { recursive: true });
  mkdirSync(join(bundled, ".."), { recursive: true });
  writeFileSync(executable, "");
  writeFileSync(bundled, "{}");
  writeFileSync(
    join(contents, "Info.plist"),
    "<plist><dict><key>CFBundleShortVersionString</key><string>4.1.2</string></dict></plist>",
  );
  const launch = resolveLaunch(
    { executable },
    { HOME: f.root, ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai" },
  );
  // The bundle's own version is known, so the older 4.0.0 cache must not
  // replace the catalog shipped beside the executable.
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.1.2");
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(bundled);
});

it("prefers a release cache over the matching prerelease cache", () => {
  const f = runtimeCacheFixture("bb-zcode-prerelease-", [
    "4.1.2-beta.1",
    "4.1.2",
    "4.1.2-beta.2",
    "4.0.0",
  ]);
  const launch = resolveLaunch(
    { executable: f.executable },
    { HOME: f.root, ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai" },
  );
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.1.2");
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(
    f.catalogFor("4.1.2"),
  );
});

it("orders prerelease caches of the same release newest first", () => {
  const f = runtimeCacheFixture("bb-zcode-prerelease-only-", [
    "4.2.0-beta.2",
    "4.2.0-beta.10",
    "4.1.2",
  ]);
  const launch = resolveLaunch(
    { executable: f.executable },
    { HOME: f.root, ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai" },
  );
  expect(launch.env.ZCODE_APP_VERSION).toBe("4.2.0-beta.10");
  expect(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(
    f.catalogFor("4.2.0-beta.10"),
  );
});
