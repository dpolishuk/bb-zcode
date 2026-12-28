import { execFile } from "node:child_process";
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { ZCodeConnection } from "./client.js";
import { workspaceRef, type LaunchSpec } from "./launch.js";
import { record, text } from "./protocol.js";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/**
 * Stable account identifier inside the saved oauth:<family>:user_info.
 * The profile JSON can change (display name, property order) while the
 * account stays the same, so prefer its id. Unparseable or id-less values
 * fall back to the saved text.
 */
function stableAccountIdentity(identity: string): string {
  try {
    const parsed: unknown = JSON.parse(identity);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const profile = parsed as Record<string, unknown>;
      for (const key of ["id", "user_id", "userId", "uid"]) {
        const value = profile[key];
        if (typeof value === "string" && value.trim()) return value.trim();
        if (typeof value === "number" && Number.isFinite(value))
          return String(value);
      }
    }
  } catch {
    /* not JSON: use the saved text */
  }
  return identity.trim();
}

/** Stable user id claim inside a JWT payload, if the token carries one. */
function jwtAccountIdentity(jwt: string): string | undefined {
  const payload = jwt.split(".")[1];
  if (!payload) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    const claims = parsed as Record<string, unknown>;
    for (const key of ["sub", "user_id", "userId", "uid", "id"]) {
      const value = claims[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value))
        return String(value);
    }
  } catch {
    /* not a JWT payload */
  }
  return undefined;
}

const origins = { zai: "https://api.z.ai", bigmodel: "https://bigmodel.cn" };
const accessSchema = z.object({
  type: z.literal("zhipu-account"),
  mode: z.literal("individual-coding-plan"),
  accountType: z.enum(["zai", "bigmodel"]),
});
const providerSchema = z.object({
  providerId: z.string().min(1),
  config: z.object({
    access: accessSchema,
    builtinModelIds: z.array(z.string().min(1)),
  }),
});
const tokenSchema = z.object({
  enable: z.boolean().optional(),
  accessToken: z.string().trim().min(1),
  tokenType: z.literal("Bearer"),
  expiresIn: z.number().finite().positive(),
  expiresAt: z.number().finite().positive(),
});
type Provider = z.infer<typeof providerSchema>;
type Login = {
  family: "zai" | "bigmodel";
  token: string;
  fingerprint: string;
  zcodeJwt?: string;
  /** Saved oauth:<family>:user_info, the stable account identity. */
  identity: string;
};
type Material = { token: string; apiKeyId: string; expires: number };

// Only our own errors may leave this module. API bodies and credential parser
// failures can contain secrets and must never become bb diagnostics.
class AccountError extends Error {}
const failure = (message: string) =>
  new AccountError(`ZCode Coding Plan: ${message}`);
async function readObject(path: string, optional = false) {
  try {
    return record(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (optional && record(error).code === "ENOENT") return {};
    throw failure(
      "cannot read the desktop configuration. Open ZCode and sign in again.",
    );
  }
}

// The desktop stores the key that encrypts credentials.json in the OS keyring,
// keyed by the credentials path: Keychain on macOS, Secret Service on Linux.
const keyringService = "ZCode Credential Encryption";

/** Keyring lookup that returns the encryption key for a credentials file. */
export function credentialStoreCommand(
  os: NodeJS.Platform,
  account: string,
): { command: string; args: string[] } | undefined {
  if (os === "darwin")
    return {
      command: "security",
      args: [
        "find-generic-password",
        "-s",
        keyringService,
        "-a",
        account,
        "-w",
      ],
    };
  if (os === "linux")
    return {
      command: "secret-tool",
      args: ["lookup", "service", keyringService, "username", account],
    };
  return undefined;
}

/**
 * A headless host has no session bus in its environment; fall back to the
 * per-user bus socket so `secret-tool` can reach the unlocked login keyring.
 */
function keyringEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (platform() !== "linux" || env.DBUS_SESSION_BUS_ADDRESS) return env;
  const bus = join(
    env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`,
    "bus",
  );
  if (existsSync(bus)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
  return env;
}

async function readOsCredentialSecret(credentialsPath: string) {
  const entry = credentialStoreCommand(
    platform(),
    hash(resolve(credentialsPath)),
  );
  if (!entry)
    throw failure(
      `OS-backed desktop sign-in is not supported on ${platform()}.`,
    );
  try {
    const { stdout } = await promisify(execFile)(entry.command, entry.args, {
      timeout: 10_000,
      maxBuffer: 4096,
      env: keyringEnv(),
    });
    return stdout.trim();
  } catch (error) {
    if (entry.command === "secret-tool" && record(error).code === "ENOENT")
      throw failure(
        "cannot read the desktop sign-in: install secret-tool (libsecret-tools) so bb can open the Linux keyring.",
      );
    throw failure(
      "cannot read desktop sign-in from the OS credential store. Unlock it and reconnect Coding Plan in ZCode.",
    );
  }
}

/** First 24 hex digits of a v2 key's SHA-256, as embedded in `enc:v2:` values. */
const keyFingerprint = (key: Buffer) =>
  createHash("sha256").update(key).digest("hex").slice(0, 24);

/** Decrypts a v1/v2 payload: `<iv>.<tag>.<data>` in base64url (AES-256-GCM). */
function openCredential(key: Buffer, payload: string): string {
  const [iv, tag, ciphertext] = payload
    .split(".")
    .map((part) => Buffer.from(part, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw new Error();
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

/**
 * The 32-byte key of an `enc:v2:env:` value. ZCode derives it from a managed
 * secret instead of an OS credential store: `ZCODE_CREDENTIAL_SECRET`, else
 * `ZCODE_CREDENTIAL_SECRET_FILE`, else a user-only `credential-secret` beside
 * credentials.json - where a desktop lands when it has no keyring to bind to.
 * The value embeds the key fingerprint, so the first source that reproduces
 * it is the one ZCode used.
 */
async function readManagedCredentialKey(
  credentialsPath: string,
  fingerprint: string,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  const managed = join(dirname(credentialsPath), "credential-secret");
  const sources: Array<() => Promise<string | undefined>> = [
    async () => env.ZCODE_CREDENTIAL_SECRET,
    async () => {
      const file = env.ZCODE_CREDENTIAL_SECRET_FILE;
      if (!file) return undefined;
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) return undefined;
      // Same user-only rule as the default credential-secret file.
      if (platform() !== "win32" && (info.mode & 0o77) !== 0)
        throw failure(
          "cannot read the desktop sign-in: ZCode's credential-secret file must be readable by this user only.",
        );
      return readFile(file, "utf8");
    },
    async () => {
      const info = await stat(managed).catch(() => undefined);
      if (!info?.isFile()) return undefined;
      // ZCode refuses a managed secret that other users could read.
      if (platform() !== "win32" && (info.mode & 0o77) !== 0)
        throw failure(
          "cannot read the desktop sign-in: ZCode's credential-secret file must be readable by this user only.",
        );
      return readFile(managed, "utf8");
    },
  ];
  for (const source of sources) {
    let secret: string | undefined;
    try {
      secret = await source();
    } catch (error) {
      if (error instanceof AccountError) throw error;
      continue;
    }
    if (secret === undefined) continue;
    // The bounds ZCode accepts for a managed secret.
    const size = Buffer.byteLength(secret, "utf8");
    if (size < 32 || size > 4096) continue;
    const key = createHash("sha256").update(secret).digest();
    if (keyFingerprint(key) === fingerprint) return key;
  }
  throw failure(
    "cannot decrypt desktop sign-in. Reconnect Coding Plan in ZCode.",
  );
}

export interface AccountHost {
  initialize(client: ZCodeConnection): Promise<void>;
  authorize(raw: unknown, sessionId: string): Promise<unknown>;
  authorizeOfficialMcp?(raw: unknown, cwd: string): Promise<unknown>;
  close(): void;
  /** Label of the active subscription, when an account host verified one. */
  readonly planLabel?: string | null;
  /**
   * Native provider id of the Coding Plan models, when a plan is active.
   * Quota windows belong to this provider only; null when no plan is bound.
   */
  readonly planProviderId?: string | null;
  /** Quota windows for usage display, when the account can report them. */
  usageWindows?(): Promise<UsageWindow[] | undefined>;
}

/** One bb usage window derived from a native quota limit. */
export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}

// Upstream dashboard matching rules (docs/coding-plan-quota-remaining-api.md):
// unit 3/number 5 is the 5-hour window and unit 6 the weekly window, reported
// as TOKENS_LIMIT by token-metered plans and as CREDIT_LIMIT by credit-metered
// plans such as GLM Coding Pro; TIME_LIMIT/unit 5/number 1 is the MCP time
// window. The order fixes the panel display order independently of the
// response array.
const quotaWindowRules: readonly {
  label: string;
  types: readonly string[];
  unit: number;
  number: number | null;
}[] = [
  {
    label: "5-hour window",
    types: ["TOKENS_LIMIT", "CREDIT_LIMIT"],
    unit: 3,
    number: 5,
  },
  {
    label: "Weekly window",
    types: ["TOKENS_LIMIT", "CREDIT_LIMIT"],
    unit: 6,
    number: null,
  },
  { label: "MCP quota", types: ["TIME_LIMIT"], unit: 5, number: 1 },
];

const quotaNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Maps native quota-remaining limits onto bb usage windows. The native
 * `percentage` is already used-percent; limits a rule cannot match with a
 * finite 0..100 percentage are skipped rather than guessed.
 */
export function quotaWindows(limits: unknown, now: number): UsageWindow[] {
  const rows = (Array.isArray(limits) ? limits : []).map(record);
  return quotaWindowRules
    .map((rule) => {
      const limit = rows.find(
        (row) =>
          rule.types.includes(text(row.type)) &&
          row.unit === rule.unit &&
          (rule.number === null || row.number === rule.number) &&
          (quotaNumber(row.percentage) ?? -1) >= 0 &&
          (quotaNumber(row.percentage) ?? 101) <= 100,
      );
      const usedPercent = quotaNumber(limit?.percentage);
      if (!limit || usedPercent === undefined) return undefined;
      const nextReset = quotaNumber(limit.nextResetTime);
      return {
        label: rule.label,
        usedPercent,
        resetsAt:
          nextReset !== undefined && nextReset > now
            ? new Date(nextReset).toISOString()
            : null,
      };
    })
    .filter((window): window is UsageWindow => window !== undefined);
}

/** Implements ZCode's desktop-host contract for individual Coding Plan only. */
export class CodingPlanHost implements AccountHost {
  planLabel: string | null = null;
  /** Native provider id serving the entitled Coding Plan models, if bound. */
  planProviderId: string | null = null;
  private controller = new AbortController();
  private provider?: Provider;
  private login?: Login;
  private material?: Material;
  private pending?: Promise<Material>;
  private accountScope = hash(randomUUID());
  private version = "";
  private readonly root: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly readOsSecret: typeof readOsCredentialSecret;

  constructor(
    private launch: LaunchSpec,
    dependencies: {
      fetch?: typeof fetch;
      now?: () => number;
      readOsSecret?: typeof readOsCredentialSecret;
    } = {},
  ) {
    this.root = join(
      launch.env.ZCODE_DATA_BASE_DIR || launch.env.HOME || homedir(),
      ".zcode",
      "v2",
    );
    this.fetcher = dependencies.fetch ?? fetch;
    this.now = dependencies.now ?? Date.now;
    this.readOsSecret = dependencies.readOsSecret ?? readOsCredentialSecret;
  }

  private async readLogin(): Promise<Login | undefined> {
    const credentialsPath = join(this.root, "credentials.json");
    const store = await readObject(credentialsPath, true);
    const get = async (key: string) => {
      const value = text(store[key]);
      if (value.startsWith("enc:v2:os:")) {
        try {
          const [fingerprint, payload] = value.slice(10).split(":");
          const secret = Buffer.from(
            await this.readOsSecret(credentialsPath),
            "base64url",
          );
          if (secret.length !== 32 || keyFingerprint(secret) !== fingerprint)
            throw new Error();
          return openCredential(secret, payload);
        } catch (error) {
          if (error instanceof AccountError) throw error;
          throw failure(
            "cannot decrypt desktop sign-in. Reconnect Coding Plan in ZCode.",
          );
        }
      }
      if (value.startsWith("enc:v2:env:")) {
        try {
          const [fingerprint, payload] = value
            .slice("enc:v2:env:".length)
            .split(":");
          return openCredential(
            await readManagedCredentialKey(
              credentialsPath,
              fingerprint,
              this.launch.env,
            ),
            payload,
          );
        } catch (error) {
          if (error instanceof AccountError) throw error;
          throw failure(
            "cannot decrypt desktop sign-in. Reconnect Coding Plan in ZCode.",
          );
        }
      }
      if (!value.startsWith("enc:v1:")) return value;
      try {
        let username = "unknown";
        try {
          username = userInfo().username;
        } catch {
          /* native fallback */
        }
        const secret =
          this.launch.env.ZCODE_CREDENTIAL_SECRET ||
          `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
        const parts = value.slice(7).split(".");
        if (parts.length !== 3) throw new Error();
        const [iv, tag, ciphertext] = parts.map((p) =>
          Buffer.from(p, "base64url"),
        );
        if (iv.length !== 12 || tag.length !== 16) throw new Error();
        const decipher = createDecipheriv(
          "aes-256-gcm",
          createHash("sha256").update(secret).digest(),
          iv,
        );
        decipher.setAuthTag(tag);
        return Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        throw failure(
          "cannot decrypt desktop sign-in. Use the same OS user and credential secret as ZCode.",
        );
      }
    };
    const family = (await get("oauth:active_provider")).trim();
    if (family !== "zai" && family !== "bigmodel") return;
    const settings = await readObject(join(this.root, "setting.json"), true);
    const kind = record(
      record(settings.providerFamilyConnectionSelections)[family],
    ).kind;
    if (kind && kind !== "individual-coding-plan") return;
    const token = (await get(`oauth:${family}:access_token`))
      .trim()
      .replace(/^Bearer\s+/i, "");
    if (!token) return;
    // Include the saved identity as well as the login generation in the binding.
    const identity = await get(`oauth:${family}:user_info`);
    const zcodeJwt = (await get("zcodejwttoken"))
      .trim()
      .replace(/^Bearer\s+/i, "");
    return {
      family,
      token,
      fingerprint: hash(JSON.stringify([family, token, identity, zcodeJwt])),
      zcodeJwt: zcodeJwt || undefined,
      identity,
    };
  }

  private async assertCurrent() {
    if (this.controller.signal.aborted) throw failure("session closed.");
    const current = await this.readLogin();
    if (!current || current.fingerprint !== this.login?.fingerprint) {
      this.close();
      throw failure("desktop sign-in changed. Start a new bb session.");
    }
    if (this.controller.signal.aborted) throw failure("session closed.");
  }

  /**
   * Off-peak gateway credentials: the desktop JWT plus the selected
   * individual Coding Plan API key - exactly the upstream support matrix,
   * which readLogin already enforces.
   */
  async offPeakCredentials(): Promise<
    | {
        jwt: string;
        codingPlanApiKey: string;
        family: "zai" | "bigmodel";
        /** Non-secret account id derived from the signed-in account. */
        accountId?: string;
      }
    | undefined
  > {
    const login = (await this.readLogin()) ?? this.login;
    if (!login?.zcodeJwt || !login.token) return undefined;
    // Hash of the family and the stable account id only: stable across token
    // refreshes and profile edits, different for another account, and
    // reveals no secret.
    // A supported sign-in without saved user_info still binds: use the JWT's
    // stable user id, or the plan key when the JWT has no id claim. Only the
    // hash is stored, never the token or key.
    const identity = login.identity.trim()
      ? stableAccountIdentity(login.identity)
      : (jwtAccountIdentity(login.zcodeJwt) ?? login.token);
    const accountId = hash(
      JSON.stringify(["offpeak-account", login.family, identity]),
    );
    return {
      jwt: login.zcodeJwt,
      codingPlanApiKey: login.token,
      family: login.family,
      ...(accountId ? { accountId } : {}),
    };
  }

  /**
   * Quota windows for bb's usage panel: one bounded GET against the same
   * account service, authorized by the short-lived project token (the key
   * upstream's usage dashboard uses). Degrades to undefined so the panel
   * keeps the plan label without invented bars.
   */
  async usageWindows(): Promise<UsageWindow[] | undefined> {
    if (!this.login) return undefined;
    try {
      const material = await this.getMaterial();
      const data = record(
        await this.request(
          "/api/monitor/usage/quota/limit",
          material.token,
          undefined,
          true,
        ),
      );
      return quotaWindows(data.limits, this.now());
    } catch {
      return undefined;
    }
  }

  private async request(
    path: string,
    authorization: string,
    body?: unknown,
    optionalCode = false,
  ): Promise<unknown> {
    await this.assertCurrent();
    try {
      const response = await this.fetcher(
        `${origins[this.login!.family]}${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.any([
            this.controller.signal,
            AbortSignal.timeout(15_000),
          ]),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw failure(
          `account service returned HTTP ${response.status}. Reconnect Coding Plan in ZCode and retry.`,
        );
      }
      // Bound even chunked responses; never include their contents in errors.
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 1024 * 1024) throw new Error();
          chunks.push(value);
        }
      } finally {
        await reader.cancel();
      }
      const envelope = record(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );
      if (
        envelope.success === false ||
        (!(optionalCode && envelope.code === undefined) &&
          ![0, 200, "0", "200"].includes(envelope.code as number))
      )
        throw new Error();
      await this.assertCurrent();
      return envelope.data;
    } catch (error) {
      if (error instanceof AccountError) throw error;
      throw failure(
        "account request failed or returned an invalid response. Check ZCode sign-in and network access.",
      );
    }
  }

  private async obtainMaterial(): Promise<Material> {
    const login = this.login!;
    const auth = login.family === "zai" ? `Bearer ${login.token}` : login.token;
    const customer = record(
      await this.request("/api/biz/customer/getCustomerInfo", auth),
    );
    const organizations = (
      Array.isArray(customer.organizations) ? customer.organizations : []
    )
      .map(record)
      .map((org) => ({
        organizationId: org.organizationId,
        organizationName: org.organizationName,
        projects: (Array.isArray(org.projects) ? org.projects : [])
          .map(record)
          .filter(
            (p) => text(p.projectId) && String(p.projectType ?? "") !== "2",
          ),
      }))
      .filter((org) => text(org.organizationId) && org.projects.length);
    const organization =
      organizations.find((org) =>
        text(org.organizationName).includes("默认机构"),
      ) ?? organizations[0];
    const project =
      organization?.projects.find((p) =>
        text(p.projectName).includes("默认项目"),
      ) ?? organization?.projects[0];
    if (!organization || !project)
      throw failure("no personal Coding Plan project is available.");
    const path = `/api/biz/v1/organization/${encodeURIComponent(text(organization.organizationId))}/projects/${encodeURIComponent(text(project.projectId))}/api_keys`;
    const keys = await this.request(path, auth);
    const key = (Array.isArray(keys) ? keys : [])
      .map(record)
      .find((k) => k.name === "zcode-api-key");
    const apiKeyId = text(key?.apiKey).trim();
    if (!apiKeyId)
      throw failure(
        "open Coding Plan in ZCode Desktop once to prepare its project key, then retry.",
      );
    const started = this.now();
    const data = record(
      await this.request(
        `${path}/${encodeURIComponent(apiKeyId)}/access_tokens`,
        `Bearer ${login.token}`,
        {
          clientType: "zcode",
          clientVersion: this.version,
        },
      ),
    );
    const parsed = tokenSchema.safeParse(data);
    if (!parsed.success || parsed.data.enable === false)
      throw failure(
        "short-lived project tokens are unavailable. Update ZCode and reconnect Coding Plan.",
      );
    const token = parsed.data.accessToken;
    const expires = Math.min(
      started + parsed.data.expiresIn * 1000,
      parsed.data.expiresAt * 1000,
    );
    if (!Number.isFinite(expires) || expires <= this.now() + 5000)
      throw failure(
        "short-lived project tokens are unavailable. Update ZCode and reconnect Coding Plan.",
      );
    const subscriptions = await this.request(
      "/api/biz/subscription/list",
      token,
      undefined,
      true,
    );
    const active = Array.isArray(subscriptions)
      ? subscriptions
          .map(record)
          .find(
            (s) =>
              [s.productId, s.productName].some((name) =>
                text(name).toLowerCase().includes("coding"),
              ) &&
              s.status === "VALID" &&
              s.inCurrentPeriod === true,
          )
      : undefined;
    if (!active)
      throw failure(
        "an active individual Coding Plan subscription could not be verified.",
      );
    this.planLabel =
      text(active.productName) || text(active.productId) || "Coding Plan";
    this.planProviderId = this.provider?.providerId ?? null;
    await this.assertCurrent();
    return {
      token,
      apiKeyId,
      expires: Math.min(expires - 5000, this.now() + 5 * 60_000),
    };
  }

  private async getMaterial(rejected?: string) {
    await this.assertCurrent();
    if (rejected && this.material && hash(this.material.token) === rejected)
      this.material = undefined;
    if (this.material && this.material.expires > this.now() + 30_000)
      return this.material;
    if (!this.pending) {
      this.pending = this.obtainMaterial()
        .then((material) => (this.material = material))
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  async initialize(client: ZCodeConnection) {
    // A bundled catalog is needed to bind the overlay to exactly the same revision.
    const file = this.launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    if (!file) return;
    this.login = await this.readLogin();
    if (!this.login) return;
    const builtin = await readObject(file);
    const rules = record(
      record(builtin.config).providerConfigRules,
    ).providerRules;
    this.provider = (Array.isArray(rules) ? rules : [])
      .map((rule) => providerSchema.safeParse(rule))
      .find(
        (parsed) =>
          parsed.success &&
          parsed.data.config.access.accountType === this.login!.family,
      )?.data;
    if (!this.provider) return;
    this.version = this.launch.env.ZCODE_APP_VERSION || "";
    if (!this.version) {
      try {
        const plist = await readFile(
          resolve(dirname(file), "../../../Info.plist"),
          "utf8",
        );
        this.version =
          plist.match(
            /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
          )?.[1] ?? "";
      } catch {
        /* custom bundles may supply ZCODE_APP_VERSION */
      }
    }
    if (!this.version)
      throw failure(
        "cannot determine the desktop version. Set ZCODE_APP_VERSION for a custom bundle.",
      );
    await this.getMaterial();
    const providerId = this.provider.providerId;
    await client.request("provider/updateAccountConfig", {
      revision: `bb-coding-plan:${randomUUID()}`,
      basedOnZCodeBuiltinRevision: `zcode-builtin:${builtin.revision}:${hash(resolve(file))}`,
      providers: {
        [providerId]: {
          access: { type: "zhipu-account", entitled: true },
          builtinModelIds: this.provider.config.builtinModelIds,
        },
      },
      states: {
        [providerId]: {
          availability: "available",
          entitled: true,
          current: true,
        },
      },
    });
  }

  async authorize(raw: unknown, sessionId: string) {
    try {
      const p = record(raw);
      const model = record(p.modelSelection);
      const access = accessSchema.safeParse(p.accountAccess);
      if (
        !this.provider ||
        !access.success ||
        p.sessionId !== sessionId ||
        p.providerId !== this.provider.providerId ||
        model.providerId !== p.providerId ||
        access.data.accountType !== this.login?.family ||
        !this.provider.config.builtinModelIds.includes(text(model.modelId)) ||
        (p.expectedAccountScope !== undefined &&
          p.expectedAccountScope !== this.accountScope) ||
        (p.rejectedProjectTokenFingerprint !== undefined &&
          (p.expectedAccountScope !== this.accountScope ||
            !/^[a-f0-9]{64}$/.test(text(p.rejectedProjectTokenFingerprint))))
      )
        throw failure(
          "unsupported or mismatched account request. Only the current individual Coding Plan is supported.",
        );
      const material = await this.getMaterial(
        text(p.rejectedProjectTokenFingerprint),
      );
      await this.assertCurrent();
      return {
        headersApplied: true,
        requestAuth: {
          apiKey: material.token,
          apiKeyId: material.apiKeyId,
          accountScope: this.accountScope,
        },
      };
    } catch (error) {
      return {
        headersApplied: false,
        errorMessage:
          error instanceof AccountError
            ? error.message
            : "ZCode Coding Plan authentication failed.",
      };
    }
  }

  async authorizeOfficialMcp(raw: unknown, cwd: string) {
    const p = record(raw);
    // Validate the destination before loading any identity material. This is
    // ZCode's official MCP origin, distinct from its model/account API origins.
    try {
      const origin = new URL(text(p.targetOrigin));
      if (
        origin.protocol !== "https:" ||
        origin.username ||
        origin.password ||
        origin.origin !== "https://zcode.z.ai" ||
        origin.pathname !== "/" ||
        origin.search ||
        origin.hash
      )
        return { ok: false, reason: "official_mcp_origin_untrusted" };
    } catch {
      return { ok: false, reason: "official_mcp_origin_untrusted" };
    }
    const workspace = record(p.workspace),
      expected = workspaceRef(cwd);
    if (
      !text(p.requestId) ||
      !text(p.pluginId) ||
      !text(p.mcpKey) ||
      workspace.workspaceKey !== expected.workspaceKey ||
      workspace.workspacePath !== expected.workspacePath
    )
      return { ok: false, reason: "official_auth_unavailable" };
    if (!this.provider)
      return { ok: false, reason: "official_auth_plan_required" };
    try {
      await this.getMaterial();
      await this.assertCurrent();
      if (!this.login?.zcodeJwt)
        return { ok: false, reason: "official_auth_unavailable" };
      return {
        ok: true,
        headers: {
          Authorization: `Bearer ${this.login.zcodeJwt}`,
          "X-Bigmodel-Authorization": `Bearer ${this.login.token}`,
          "Bigmodel-Target-Type": "PERSONAL",
        },
      };
    } catch {
      return { ok: false, reason: "official_auth_unavailable" };
    }
  }

  close() {
    this.controller.abort();
    this.material = undefined;
    this.login = undefined;
  }
}
