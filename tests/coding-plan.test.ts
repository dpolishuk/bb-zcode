import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodingPlanHost, credentialStoreCommand } from "../src/coding-plan.js";
import { record } from "../src/protocol.js";

const hosts: CodingPlanHost[] = [];
afterEach(() => hosts.splice(0).forEach((host) => host.close()));
function fixture(
  family: "zai" | "bigmodel" = "zai",
  encrypted: boolean | "os" | "env" = false,
) {
  const root = mkdtempSync(join(tmpdir(), "bb-zcode-account-"));
  const data = join(root, ".zcode", "v2");
  mkdirSync(data, { recursive: true });
  const providerId = `account:${family}-individual-coding-plan`;
  const access = {
    type: "zhipu-account",
    mode: "individual-coding-plan",
    accountType: family,
  };
  const builtin = join(root, "builtin.json");
  writeFileSync(
    builtin,
    JSON.stringify({
      revision: 31,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId, config: { access, builtinModelIds: ["glm"] } },
          ],
        },
      },
    }),
  );
  const credentials: Record<string, string> = {
    "oauth:active_provider": family,
    [`oauth:${family}:access_token`]: "private-login-canary",
    [`oauth:${family}:user_info`]: JSON.stringify({
      id: "private-user-canary",
    }),
  };
  const osKey = randomBytes(32);
  // The secret ZCode keeps beside credentials.json when it has no keyring.
  const managedSecret = randomBytes(48).toString("base64url");
  const managedKey = createHash("sha256").update(managedSecret).digest();
  const encrypt = (value: string) => {
    const iv = randomBytes(12);
    const key =
      encrypted === "os"
        ? osKey
        : encrypted === "env"
          ? managedKey
          : createHash("sha256").update("test-secret").digest();
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(value), cipher.final()]);
    const fingerprint = createHash("sha256")
      .update(key)
      .digest("hex")
      .slice(0, 24);
    const prefix =
      encrypted === "os"
        ? `enc:v2:os:${fingerprint}:`
        : encrypted === "env"
          ? `enc:v2:env:${fingerprint}:`
          : "enc:v1:";
    return `${prefix}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
  };
  const save = () =>
    writeFileSync(
      join(data, "credentials.json"),
      JSON.stringify(
        Object.fromEntries(
          Object.entries(credentials).map(([k, v]) => [
            k,
            encrypted ? encrypt(v) : v,
          ]),
        ),
      ),
    );
  save();
  writeFileSync(
    join(data, "setting.json"),
    JSON.stringify({
      providerFamilyConnectionSelections: {
        [family]: { kind: "individual-coding-plan" },
      },
    }),
  );
  const writeManagedSecret = (secret: string) =>
    writeFileSync(join(data, "credential-secret"), secret, { mode: 0o600 });
  if (encrypted === "env") writeManagedSecret(managedSecret);
  let now = 1_800_000_000_000;
  let tokenCount = 0;
  let intercept: ((path: string) => unknown) | undefined;
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const address = new URL(String(url));
      expect(address.origin).toBe(
        family === "zai" ? "https://api.z.ai" : "https://bigmodel.cn",
      );
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeDefined();
      const custom = intercept?.(address.pathname);
      if (custom instanceof Response) return custom;
      if (custom instanceof Error) throw custom;
      if (custom) return Response.json(custom);
      let result: unknown;
      if (address.pathname.endsWith("getCustomerInfo")) {
        expect(record(init?.headers).Authorization).toBe(
          family === "zai"
            ? "Bearer private-login-canary"
            : "private-login-canary",
        );
        result = {
          organizations: [
            {
              organizationId: "team-org",
              projects: [{ projectId: "team", projectType: 2 }],
            },
            {
              organizationId: "personal-org",
              projects: [{ projectId: "personal", projectType: 1 }],
            },
          ],
        };
      } else if (address.pathname.endsWith("api_keys")) {
        expect(init?.method).toBe("GET");
        expect(address.pathname).toContain("/personal-org/projects/personal/");
        result = [{ apiKey: "key-id", name: "zcode-api-key" }];
      } else if (address.pathname.endsWith("access_tokens")) {
        expect(init?.method).toBe("POST");
        expect(record(init?.headers).Authorization).toBe(
          "Bearer private-login-canary",
        );
        expect(JSON.parse(String(init?.body))).toEqual({
          clientType: "zcode",
          clientVersion: "3.15.1",
        });
        result = {
          accessToken: `private-project-canary-${++tokenCount}`,
          tokenType: "Bearer",
          expiresIn: 3600,
          expiresAt: now / 1000 + 3600,
        };
      } else if (address.pathname.endsWith("subscription/list")) {
        expect(record(init?.headers).Authorization).toBe(
          `private-project-canary-${tokenCount}`,
        );
        result = [
          {
            productName: "GLM Coding Plan",
            status: "VALID",
            inCurrentPeriod: true,
          },
        ];
      } else throw new Error("Unexpected endpoint");
      return Response.json({ code: 200, data: result });
    },
  );
  const readOsSecret = vi.fn(async () => osKey.toString("base64url"));
  const host = new CodingPlanHost(
    {
      command: "unused",
      args: [],
      env: {
        ZCODE_DATA_BASE_DIR: root,
        ZCODE_CREDENTIAL_SECRET: "test-secret",
        ZCODE_APP_VERSION: "3.15.1",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
      },
    },
    {
      fetch: fetcher as typeof fetch,
      now: () => now,
      readOsSecret,
    },
  );
  hosts.push(host);
  const client = { request: vi.fn(async () => ({})), close: async () => {} };
  const request = {
    sessionId: "session",
    providerId,
    accountAccess: access,
    modelSelection: { providerId, modelId: "glm" },
  };
  return {
    host,
    client,
    request,
    fetcher,
    data,
    credentials,
    readOsSecret,
    save,
    writeManagedSecret,
    managedSecret,
    root,
    providerId,
    builtin,
    intercept: (fn: typeof intercept) => {
      intercept = fn;
    },
    advance: () => {
      now += 3600_000;
    },
    now: () => now,
  };
}

it.each(["zai", "bigmodel"] as const)(
  "loads %s Coding Plan models with a secret-free overlay and scoped short-lived auth",
  async (family) => {
    const f = fixture(family, true);
    await f.host.initialize(f.client);
    expect(f.client.request).toHaveBeenCalledOnce();
    const [method, payload] = f.client.request.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ];
    expect(method).toBe("provider/updateAccountConfig");
    expect(payload.basedOnZCodeBuiltinRevision).toBe(
      `zcode-builtin:31:${createHash("sha256").update(f.builtin).digest("hex")}`,
    );
    expect(JSON.stringify(payload)).not.toContain("private-");
    expect(record(record(payload.providers)[f.providerId]).access).toEqual({
      type: "zhipu-account",
      entitled: true,
    });
    const result = record(await f.host.authorize(f.request, "session"));
    expect(result.headersApplied).toBe(true);
    expect(record(result.requestAuth).accountScope).toMatch(/^[a-f0-9]{64}$/);
    expect(record(result.requestAuth).apiKey).toBe("private-project-canary-1");
    expect(f.fetcher).toHaveBeenCalledTimes(4);
    f.advance();
    expect(
      record(record(await f.host.authorize(f.request, "session")).requestAuth)
        .apiKey,
    ).toBe("private-project-canary-2");
  },
);

it("loads ZCode 4.0 Coding Plan credentials backed by the OS keychain", async () => {
  const f = fixture("zai", "os");
  await f.host.initialize(f.client);
  expect(f.readOsSecret).toHaveBeenCalledWith(join(f.data, "credentials.json"));
  expect(f.host.planLabel).toBe("GLM Coding Plan");
  expect(f.host.planProviderId).toBe(f.providerId);
  expect(f.client.request).toHaveBeenCalledOnce();
});

it("loads Coding Plan credentials backed by ZCode's managed secret file", async () => {
  const f = fixture("zai", "env");
  await f.host.initialize(f.client);
  expect(f.readOsSecret).not.toHaveBeenCalled();
  expect(f.host.planLabel).toBe("GLM Coding Plan");
  expect(f.host.planProviderId).toBe(f.providerId);
});

it.each([
  ["a different secret", "cannot decrypt desktop sign-in"],
  ["a group-readable file", "readable by this user only"],
])(
  "rejects a managed secret that is %s without releasing credentials",
  async (damage, message) => {
    if (damage === "a group-readable file" && process.platform === "win32")
      return;
    const f = fixture("zai", "env");
    if (damage === "a different secret")
      f.writeManagedSecret(randomBytes(48).toString("base64url"));
    else chmodSync(join(f.data, "credential-secret"), 0o640);
    await expect(f.host.initialize(f.client)).rejects.toThrow(message);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.client.request).not.toHaveBeenCalled();
  },
);

it("keeps the off-peak account binding when only the saved profile changes", async () => {
  const f = fixture("zai");
  f.credentials.zcodejwttoken = "private-jwt-canary";
  const bind = async (profile: unknown) => {
    f.credentials["oauth:zai:user_info"] =
      typeof profile === "string" ? profile : JSON.stringify(profile);
    f.save();
    const host = new CodingPlanHost(
      {
        command: "unused",
        args: [],
        env: {
          ZCODE_DATA_BASE_DIR: f.root,
          ZCODE_CREDENTIAL_SECRET: "test-secret",
          ZCODE_APP_VERSION: "3.15.1",
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: f.builtin,
        },
      },
      {
        fetch: f.fetcher as typeof fetch,
        readOsSecret: f.readOsSecret,
        now: f.now,
      },
    );
    hosts.push(host);
    await host.initialize(f.client);
    return (await host.offPeakCredentials())?.accountId;
  };
  const original = await bind({ id: "private-user-canary", name: "Before" });
  expect(original).toBeTruthy();
  expect(await bind({ name: "After", id: "private-user-canary" })).toBe(
    original,
  );
  expect(await bind({ id: "another-user", name: "Before" })).not.toBe(original);
});

it("binds off-peak credentials when the sign-in saved no user_info", async () => {
  const f = fixture("zai");
  delete f.credentials["oauth:zai:user_info"];
  const jwt = (sub: string) =>
    "header." +
    Buffer.from(JSON.stringify({ sub })).toString("base64url") +
    ".sig";
  const bind = async (token: string, planKey = "private-login-canary") => {
    f.credentials.zcodejwttoken = token;
    f.credentials["oauth:zai:access_token"] = planKey;
    f.save();
    const host = new CodingPlanHost(
      {
        command: "unused",
        args: [],
        env: {
          ZCODE_DATA_BASE_DIR: f.root,
          ZCODE_CREDENTIAL_SECRET: "test-secret",
          ZCODE_APP_VERSION: "3.15.1",
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: f.builtin,
        },
      },
      {
        fetch: f.fetcher as typeof fetch,
        readOsSecret: f.readOsSecret,
        now: f.now,
      },
    );
    hosts.push(host);
    const credentials = await host.offPeakCredentials();
    expect(credentials?.accountId).toMatch(/^[0-9a-f]{64}$/);
    expect(credentials?.accountId).not.toContain(planKey);
    expect(credentials?.accountId).not.toBe(token);
    return credentials?.accountId;
  };
  const first = await bind(jwt("user-a"));
  expect(await bind(jwt("user-a"))).toBe(first);
  expect(await bind(jwt("user-b"))).not.toBe(first);
  const byKey = await bind("not-a-jwt", "plan-key-a");
  expect(await bind("not-a-jwt", "plan-key-a")).toBe(byKey);
  expect(await bind("not-a-jwt", "plan-key-b")).not.toBe(byKey);
  expect(byKey).not.toBe(first);
});

it.each([0o600, 0o644, 0o640])(
  "applies the user-only rule to a ZCODE_CREDENTIAL_SECRET_FILE with mode %s",
  async (mode) => {
    if (mode !== 0o600 && process.platform === "win32") return;
    const f = fixture("zai", "env");
    const file = join(f.root, "explicit-secret");
    writeFileSync(file, f.managedSecret, { mode: 0o600 });
    chmodSync(file, mode);
    const host = new CodingPlanHost(
      {
        command: "unused",
        args: [],
        env: {
          ZCODE_DATA_BASE_DIR: f.root,
          ZCODE_CREDENTIAL_SECRET_FILE: file,
          ZCODE_APP_VERSION: "3.15.1",
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: f.builtin,
        },
      },
      {
        fetch: f.fetcher as typeof fetch,
        readOsSecret: f.readOsSecret,
        now: f.now,
      },
    );
    hosts.push(host);
    if (mode === 0o600) {
      await host.initialize(f.client);
      expect(host.planLabel).toBe("GLM Coding Plan");
    } else {
      await expect(host.initialize(f.client)).rejects.toThrow(
        "readable by this user only",
      );
      expect(f.fetcher).not.toHaveBeenCalled();
    }
  },
);

it.each(["session", "provider", "model", "scope", "mode", "unscoped-retry"])(
  "denies mismatched %s without releasing credentials",
  async (mismatch) => {
    const f = fixture();
    await f.host.initialize(f.client);
    const request = structuredClone(f.request) as Record<string, unknown>;
    if (mismatch === "session") request.sessionId = "other";
    if (mismatch === "provider") request.providerId = "other";
    if (mismatch === "model") record(request.modelSelection).modelId = "other";
    if (mismatch === "scope") request.expectedAccountScope = "other";
    if (mismatch === "mode")
      record(request.accountAccess).mode = "team-coding-plan";
    if (mismatch === "unscoped-retry")
      request.rejectedProjectTokenFingerprint = "a".repeat(64);
    const result = await f.host.authorize(request, "session");
    expect(record(result).headersApplied).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(f.fetcher).toHaveBeenCalledTimes(4);
  },
);

it("refreshes a rejected token only within the same account scope", async () => {
  const f = fixture();
  await f.host.initialize(f.client);
  const auth = record(
    record(await f.host.authorize(f.request, "session")).requestAuth,
  );
  const result = record(
    await f.host.authorize(
      {
        ...f.request,
        expectedAccountScope: auth.accountScope,
        rejectedProjectTokenFingerprint: createHash("sha256")
          .update(String(auth.apiKey))
          .digest("hex"),
      },
      "session",
    ),
  );
  expect(record(result.requestAuth).apiKey).toBe("private-project-canary-2");
});

it.each(["zai", "bigmodel"] as const)(
  "supplies scoped official MCP identity headers for %s",
  async (family) => {
    const f = fixture(family, true);
    f.credentials.zcodejwttoken = "private-zcode-jwt-canary";
    f.save();
    await f.host.initialize(f.client);
    const response = await f.host.authorizeOfficialMcp(
      {
        requestId: "mcp-request",
        pluginId: "official-plugin",
        mcpKey: "search",
        targetOrigin: "https://zcode.z.ai",
        workspace: {
          workspaceKey: "bb:/workspace",
          workspacePath: "/workspace",
        },
      },
      "/workspace",
    );
    expect(response).toEqual({
      ok: true,
      headers: {
        Authorization: "Bearer private-zcode-jwt-canary",
        "X-Bigmodel-Authorization": "Bearer private-login-canary",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    });
  },
);

it.each([
  "https://evil.example",
  "https://zcode.z.ai.evil.example",
  "https://user:secret@zcode.z.ai",
  "http://zcode.z.ai",
])(
  "rejects official MCP origin %s before reading identity",
  async (targetOrigin) => {
    const f = fixture();
    await f.host.initialize(f.client);
    const result = await f.host.authorizeOfficialMcp(
      {
        requestId: "r",
        pluginId: "p",
        mcpKey: "m",
        targetOrigin,
        workspace: {
          workspaceKey: "bb:/workspace",
          workspacePath: "/workspace",
        },
      },
      "/workspace",
    );
    expect(result).toEqual({
      ok: false,
      reason: "official_mcp_origin_untrusted",
    });
    expect(JSON.stringify(result)).not.toContain("private-");
  },
);

it("does not give official MCP credentials to a different workspace or after logout", async () => {
  const f = fixture();
  f.credentials.zcodejwttoken = "private-zcode-jwt-canary";
  f.save();
  await f.host.initialize(f.client);
  const request = {
    requestId: "r",
    pluginId: "p",
    mcpKey: "m",
    targetOrigin: "https://zcode.z.ai",
    workspace: { workspaceKey: "/other", workspacePath: "/other" },
  };
  expect(await f.host.authorizeOfficialMcp(request, "/workspace")).toEqual({
    ok: false,
    reason: "official_auth_unavailable",
  });
  f.credentials["oauth:zai:access_token"] = "";
  f.save();
  const result = await f.host.authorizeOfficialMcp(
    {
      ...request,
      workspace: { workspaceKey: "bb:/workspace", workspacePath: "/workspace" },
    },
    "/workspace",
  );
  expect(result).toEqual({ ok: false, reason: "official_auth_unavailable" });
  expect(JSON.stringify(result)).not.toContain("private-");
});

it.each(["logout", "switch", "close"])(
  "invalidates credentials after %s",
  async (action) => {
    const f = fixture();
    await f.host.initialize(f.client);
    if (action === "close") f.host.close();
    else {
      f.credentials["oauth:zai:access_token"] =
        action === "logout" ? "" : "changed";
      f.save();
    }
    const result = await f.host.authorize(f.request, "session");
    expect(record(result).headersApplied).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-");
  },
);

it.each([
  "missing-key",
  "disabled-token",
  "expired-token",
  "no-subscription",
  "network",
  "redirect",
  "oversized",
  "logout-during-request",
])("fails closed on %s with safe diagnostics", async (scenario) => {
  const f = fixture();
  f.intercept((path) => {
    if (scenario === "network") return new Error("private-response-canary");
    if (scenario === "redirect")
      return new Response("private-response-canary", {
        status: 302,
        headers: { Location: "https://untrusted.invalid" },
      });
    if (scenario === "oversized")
      return new Response("private-response-canary".repeat(100_000));
    if (scenario === "missing-key" && path.endsWith("api_keys"))
      return { code: 200, data: [] };
    if (scenario === "disabled-token" && path.endsWith("access_tokens"))
      return { code: 200, data: { enable: false } };
    if (scenario === "expired-token" && path.endsWith("access_tokens"))
      return {
        code: 200,
        data: {
          accessToken: "private-response-canary",
          tokenType: "Bearer",
          expiresIn: -1,
          expiresAt: 1,
        },
      };
    if (scenario === "no-subscription" && path.endsWith("subscription/list"))
      return {
        code: 200,
        data: [
          {
            productName: "Coding Plan",
            status: "EXPIRED",
            inCurrentPeriod: false,
          },
        ],
      };
    if (scenario === "logout-during-request") {
      f.credentials["oauth:zai:access_token"] = "";
      f.save();
    }
  });
  await expect(f.host.initialize(f.client)).rejects.toThrow(
    /^ZCode Coding Plan:/,
  );
  expect(f.client.request).not.toHaveBeenCalled();
  const result = await f.host.authorize(f.request, "session");
  expect(record(result).headersApplied).toBe(false);
  expect(JSON.stringify(result)).not.toContain("private-");
});

it("leaves personal providers alone when no desktop account is signed in", async () => {
  const f = fixture();
  f.credentials["oauth:zai:access_token"] = "";
  f.save();
  await f.host.initialize(f.client);
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(f.client.request).not.toHaveBeenCalled();
});

it("aborts in-flight account HTTP requests when the session closes", async () => {
  const f = fixture();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  f.fetcher.mockImplementationOnce(
    async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new Error("private-abort-canary")),
          { once: true },
        );
        ready();
      }),
  );
  const result = expect(f.host.initialize(f.client)).rejects.toThrow(
    /^ZCode Coding Plan:/,
  );
  await started;
  f.host.close();
  await result;
  expect(f.client.request).not.toHaveBeenCalled();
});

it("coalesces simultaneous token refreshes", async () => {
  const f = fixture();
  await f.host.initialize(f.client);
  f.advance();
  const results = await Promise.all([
    f.host.authorize(f.request, "session"),
    f.host.authorize(f.request, "session"),
  ]);
  expect(results.map((r) => record(record(r).requestAuth).apiKey)).toEqual([
    "private-project-canary-2",
    "private-project-canary-2",
  ]);
  expect(f.fetcher).toHaveBeenCalledTimes(8);
});

it.each([
  ["zai", "TOKENS_LIMIT"],
  ["bigmodel", "TOKENS_LIMIT"],
  ["zai", "CREDIT_LIMIT"],
] as const)(
  "maps %s %s quota windows with the short-lived project token",
  async (family, type) => {
    const f = fixture(family);
    f.intercept((path) => {
      if (!path.endsWith("quota/limit")) return undefined;
      return {
        code: 0,
        data: {
          level: "pro",
          limits: [
            {
              type,
              unit: 3,
              number: 5,
              percentage: 41.5,
              nextResetTime: 1_800_000_000_000 + 3_600_000,
            },
            {
              type,
              unit: 6,
              percentage: 12,
              nextResetTime: 1_800_000_000_000 + 86_400_000,
            },
            { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 7 },
            { type, unit: 9, percentage: 50 },
            { type, unit: 6, percentage: 120 },
            { type, unit: 3, number: 5, percentage: 99 },
          ],
        },
      };
    });
    await f.host.initialize(f.client);
    expect(await f.host.usageWindows()).toEqual([
      {
        label: "5-hour window",
        usedPercent: 41.5,
        resetsAt: new Date(1_800_000_000_000 + 3_600_000).toISOString(),
      },
      {
        label: "Weekly window",
        usedPercent: 12,
        resetsAt: new Date(1_800_000_000_000 + 86_400_000).toISOString(),
      },
      { label: "MCP quota", usedPercent: 7, resetsAt: null },
    ]);
    const quotaCall = f.fetcher.mock.calls.find(([url]) =>
      String(url).endsWith("quota/limit"),
    );
    expect(record(record(quotaCall?.[1]).headers).Authorization).toBe(
      "private-project-canary-1",
    );
  },
);

it.each(["http-500", "no-plan", "not-signed-in"])(
  "degrades quota windows to undefined on %s",
  async (scenario) => {
    const f = fixture();
    if (scenario === "http-500")
      f.intercept((path) =>
        path.endsWith("quota/limit")
          ? new Response("unavailable", { status: 500 })
          : undefined,
      );
    if (scenario === "no-plan")
      f.intercept((path) =>
        path.endsWith("quota/limit")
          ? { code: 302, msg: "不存在coding plan" }
          : undefined,
      );
    if (scenario === "not-signed-in") {
      f.credentials["oauth:zai:access_token"] = "";
      f.save();
    }
    await f.host.initialize(f.client);
    expect(await f.host.usageWindows()).toBeUndefined();
  },
);

it("reads the desktop encryption key from the OS keyring", () => {
  expect(credentialStoreCommand("darwin", "account")).toEqual({
    command: "security",
    args: [
      "find-generic-password",
      "-s",
      "ZCode Credential Encryption",
      "-a",
      "account",
      "-w",
    ],
  });
  expect(credentialStoreCommand("linux", "account")).toEqual({
    command: "secret-tool",
    args: [
      "lookup",
      "service",
      "ZCode Credential Encryption",
      "username",
      "account",
    ],
  });
  expect(credentialStoreCommand("freebsd", "account")).toBeUndefined();
});
