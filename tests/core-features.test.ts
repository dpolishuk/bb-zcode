import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { threadDeltaNotificationParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { createBridge } from "../src/bridge.js";
import { record } from "../src/protocol.js";
import { ProtocolError, type ClientCallbacks } from "../src/client.js";

const options = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
  providerOptions: { executable: process.execPath, bbToolsEnabled: true },
  model: "test/model",
};
const closes: Array<() => Promise<void>> = [];
// How the fake CLI answers the bounded-snapshot key: CLI 0.18.4 rejects it on
// `session/resume` and `session/setMode` before any handler runs.
let boundedSnapshots: "accept" | "reject" = "accept";
afterEach(async () => {
  boundedSnapshots = "accept";
  await Promise.all(closes.splice(0).map((f) => f()));
});

function harness(
  earlyStart = true,
  startupCheck?: (callbacks: ClientCallbacks) => Promise<void>,
  accountExtra?: Partial<{
    planLabel: string | null;
    planProviderId: string | null;
    usageWindows: () => Promise<
      | Array<{ label: string; usedPercent: number; resetsAt: string | null }>
      | undefined
    >;
  }>,
  bridgeExtra: Parameters<typeof createBridge>[0] = {},
) {
  let callbacks: ClientCallbacks,
    seq = 0,
    turn = 0,
    id = 0;
  const messages: Record<string, unknown>[] = [],
    calls: { method: string; params: Record<string, unknown> }[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "bb-zcode-features-"));
  const snapshot = {
    session: { sessionId: "native-session" },
    settings: {
      model: {
        current: { providerId: "test", modelId: "model" },
        available: [
          {
            ref: { providerId: "test", modelId: "model" },
            label: "Model",
            contextWindow: 200000,
          },
        ],
      },
    },
    projection: { turnCount: 0, contextUsed: 1234, contextWindow: 200000 },
  };
  function event(
    type: string,
    payload: unknown = {},
    nativeTurnId = `native-turn-${turn}`,
  ) {
    callbacks.notification({
      method: "session/event",
      params: {
        sessionId: "native-session",
        type,
        payload,
        eventSeq: ++seq,
        turnId: nativeTurnId,
      },
    });
  }
  const bridge = createBridge({
    ...bridgeExtra,
    write: (m) => messages.push(m),
    accountFactory: () => ({
      async initialize() {},
      async authorize() {
        return { headersApplied: false };
      },
      async authorizeOfficialMcp() {
        return { ok: true, headers: { "X-Fixture": "synthetic" } };
      },
      close() {},
      ...accountExtra,
    }),
    clientFactory: (_launch, _cwd, cb) => {
      callbacks = cb;
      return {
        async request(method, raw) {
          const params = record(raw);
          calls.push({ method, params });
          if (
            params.messageLimit !== undefined &&
            boundedSnapshots === "reject"
          )
            throw new ProtocolError(
              'Invalid params — (root): Unrecognized key "messageLimit".',
              -32602,
            );
          if (method === "session/create") await startupCheck?.(callbacks);
          if (
            method === "session/create" ||
            method === "session/resume" ||
            method === "session/read"
          )
            return snapshot;
          if (method === "session/usage")
            return { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
          if (method === "session/messages")
            return {
              messages: [
                {
                  info: { role: "user", messageId: "m1" },
                  parts: [{ partId: "p1", text: "hello" }],
                },
                {
                  info: { role: "assistant", messageId: "m2" },
                  parts: [
                    { partId: "p2", text: "world" },
                    { partId: "p3", text: "!" },
                  ],
                },
              ],
            };
          if (method === "session/send" || method === "session/compact") {
            if (params.content === "reject")
              throw new Error("Native prompt rejected");
            turn++;
            if (earlyStart) event("turn.started", { inputId: params.inputId });
            return method === "session/compact"
              ? { compact: { state: "accepted" }, snapshot }
              : { accepted: true };
          }
          return {};
        },
        async close() {},
      };
    },
  });
  closes.push(bridge.close);
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Timed out waiting for feature probe");
  }
  async function rpc(method: string, params: unknown) {
    const rid = ++id;
    bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }),
    );
    await until(() => messages.some((m) => m.id === rid && !m.method));
    return messages.find((m) => m.id === rid && !m.method)!;
  }
  const deltas = () =>
    messages
      .filter((m) => m.method === "thread/delta")
      .flatMap((m) => record(m.params).deltas as Record<string, unknown>[]);
  const input = (text: string) => [{ type: "text", text, mentions: [] }];
  const base = {
    threadId: "thread",
    providerThreadId: "native-session",
    options,
  };
  async function start(extra: Record<string, unknown> = {}) {
    expect(
      (
        await rpc("thread/start", {
          threadId: "thread",
          cwd,
          options,
          instructionMode: "append",
          ...extra,
        })
      ).error,
    ).toBeUndefined();
  }
  async function send(text: string, suffix = "abcdefghij") {
    return rpc("turn/start", {
      ...base,
      input: input(text),
      clientRequestId: `creq_${suffix}`,
    });
  }
  async function steer(
    text: string,
    suffix: string,
    expectedTurnId = "native-turn-1",
  ) {
    return rpc("turn/steer", {
      ...base,
      input: input(text),
      clientRequestId: `creq_${suffix}`,
      expectedTurnId,
    });
  }
  return {
    rpc,
    bridge,
    calls,
    messages,
    cwd,
    start,
    send,
    steer,
    event,
    deltas,
    until,
    input,
    base,
    snapshot,
    state: (reason: string) =>
      callbacks.notification({
        method: "state.updated",
        params: { sessionId: "native-session", reason },
      }),
    reverse: (method: string, params: unknown) =>
      callbacks.request(method, params),
    crash: () => callbacks.exit(new Error("Synthetic native crash")),
  };
}

it("delivers queued follow-ups in FIFO order after the running turn completes", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  expect((await h.steer("second", "abcdefghjm")).error).toBeUndefined();
  expect((await h.steer("third", "abcdefghjn")).error).toBeUndefined();
  expect(
    h.calls
      .filter((c) => c.method === "session/send")
      .map((c) => c.params.content),
  ).toEqual(["first"]);
  h.event("turn.completed", {
    resultType: "success",
    response: "first result",
  });
  await h.until(
    () => h.calls.filter((c) => c.method === "session/send").length === 2,
  );
  h.event("turn.completed", {
    resultType: "success",
    response: "second result",
  });
  await h.until(
    () => h.calls.filter((c) => c.method === "session/send").length === 3,
  );
  h.event("turn.completed", {
    resultType: "success",
    response: "third result",
  });
  await h.until(
    () => h.deltas().filter((d) => d.kind === "turn.boundary").length === 3,
  );
  expect(
    h.calls
      .filter((c) => c.method === "session/send")
      .map((c) => c.params.content),
  ).toEqual(["first", "second", "third"]);
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "input.accepted")
      .map((d) => d.clientRequestId),
  ).toEqual(["creq_abcdefghij", "creq_abcdefghjm", "creq_abcdefghjn"]);
  for (const m of h.messages.filter((m) => m.method === "thread/delta"))
    expect(
      threadDeltaNotificationParamsSchema.safeParse(m.params).success,
    ).toBe(true);
});

it("routes workspace-scoped official MCP authentication outside session-bound interactions", async () => {
  const h = harness();
  await h.start();
  await expect(
    h.reverse("interaction/requestOfficialMcpAuthHeaders", {
      requestId: "r",
      pluginId: "p",
      mcpKey: "m",
      targetOrigin: "https://zcode.z.ai",
      workspace: { workspaceKey: h.cwd, workspacePath: h.cwd },
    }),
  ).resolves.toEqual({ ok: true, headers: { "X-Fixture": "synthetic" } });
});

it("injects configured MCP servers at the native session startup boundary", async () => {
  const h = harness();
  const mcpServers = [
    {
      name: "fixture",
      command: process.execPath,
      args: ["fixture.mjs"],
      env: [],
    },
  ];
  const reply = await h.rpc("thread/start", {
    threadId: "thread",
    cwd: h.cwd,
    instructionMode: "append",
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        mcpServers: JSON.stringify(mcpServers),
      },
    },
  });
  expect(reply.error).toBeUndefined();
  expect(
    h.calls.find((c) => c.method === "session/create")?.params.mcpServers,
  ).toEqual(mcpServers);
});

it("lets users enable native memory and enhanced search", async () => {
  const h = harness();
  await h.rpc("thread/start", {
    threadId: "thread",
    cwd: h.cwd,
    instructionMode: "append",
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        memoryEnabled: true,
        nativeSearchEnhancementsEnabled: true,
      },
    },
  });
  expect(
    await h.reverse("session/requestRuntimePreferences", {
      sessionId: "native-session",
    }),
  ).toMatchObject({
    memoryEnabled: true,
    nativeSearchEnhancementsEnabled: true,
  });
});

it("can steer a turn whose native start event arrives after its send acknowledgment", async () => {
  const h = harness(false);
  await h.start();
  await h.send("first");
  const opened = h.deltas().find((d) => d.kind === "turn.open");
  expect(opened).toMatchObject({ kind: "turn.open" });
  h.event("turn.started");
  expect(
    (await h.steer("second", "abcdefghjm", "creq_abcdefghij")).error,
  ).toBeUndefined();
});

it("settles native compaction from its state-update completion when no normal turn event arrives", async () => {
  const h = harness(false);
  await h.start();
  await h.send("/compact");
  h.state("session_compacted");
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect(h.deltas().filter((d) => d.kind === "turn.boundary")).toEqual([
    { kind: "turn.boundary", status: "completed" },
  ]);
});

it.each([
  "The API key status is not active. Request id: request-id",
  "ZCode Coding Plan: account request failed or returned an invalid response. Check ZCode sign-in and network access.",
])(
  "classifies transient native account failure for bb automatic retry: %s",
  async (message) => {
    const h = harness();
    await h.start();
    await h.send("first");
    h.event("turn.failed", { error: { message } });
    await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
    const deltas = h.deltas();
    const errorIndex = deltas.findIndex((d) => d.kind === "provider.error");
    const boundaryIndex = deltas.findIndex((d) => d.kind === "turn.boundary");
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(deltas[errorIndex]).toMatchObject({
      kind: "provider.error",
      message: `ZCode: ${message}`,
      errorInfo: {
        category: "internal",
        httpStatusCode: null,
        providerCode: null,
      },
    });
    expect(errorIndex).toBeLessThan(boundaryIndex);
  },
);

it("does not mark native configuration failures as automatically retryable", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  h.event("turn.failed", {
    error: { message: "Reasoning level is required for test/model" },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect(h.deltas().some((d) => d.kind === "provider.error")).toBe(false);
  expect(h.deltas().find((d) => d.kind === "turn.boundary")).toMatchObject({
    status: "failed",
  });
});

it("classifies a rate-limited turn and reports the blocked window for automatic retry", async () => {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const h = harness(true, undefined, {
    planProviderId: "test",
    async usageWindows() {
      return [
        { label: "5-hour window", usedPercent: 100, resetsAt },
        { label: "Weekly window", usedPercent: 25, resetsAt: null },
      ];
    },
  });
  await h.start();
  await h.send("first");
  h.event("turn.failed", {
    error: { message: "Provider rate limited the model request." },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const deltas = h.deltas();
  const errorIndex = deltas.findIndex((d) => d.kind === "provider.error");
  const limitsIndex = deltas.findIndex((d) => d.kind === "provider.rateLimits");
  const boundaryIndex = deltas.findIndex((d) => d.kind === "turn.boundary");
  expect(deltas[errorIndex]).toMatchObject({
    kind: "provider.error",
    message: "ZCode: Provider rate limited the model request.",
    errorInfo: {
      category: "rate-limit",
      httpStatusCode: null,
      providerCode: null,
    },
  });
  expect(deltas[limitsIndex]).toMatchObject({
    kind: "provider.rateLimits",
    rateLimits: {
      kind: "subscription-window",
      providerId: "zcode",
      status: "blocked",
      windows: [
        {
          label: "5-hour window",
          providerKey: null,
          resetsAtMs: Date.parse(resetsAt),
          status: "blocked",
        },
        {
          label: "Weekly window",
          providerKey: null,
          resetsAtMs: null,
          status: "allowed",
        },
      ],
    },
  });
  expect(errorIndex).toBeLessThan(boundaryIndex);
  expect(limitsIndex).toBeLessThan(boundaryIndex);
});

it("reports a rate-limited turn without windows when the quota read fails", async () => {
  const h = harness(true, undefined, {
    planProviderId: "test",
    async usageWindows() {
      return undefined;
    },
  });
  await h.start();
  await h.send("first");
  h.event("turn.failed", {
    error: { message: "Provider rate limited the model request." },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const deltas = h.deltas();
  expect(deltas.find((d) => d.kind === "provider.error")).toMatchObject({
    errorInfo: { category: "rate-limit" },
  });
  expect(deltas.some((d) => d.kind === "provider.rateLimits")).toBe(false);
});

it("does not classify non-quota failures as rate limits even at high quota", async () => {
  const h = harness(true, undefined, {
    planProviderId: "test",
    async usageWindows() {
      return [{ label: "5-hour window", usedPercent: 100, resetsAt: null }];
    },
  });
  await h.start();
  await h.send("first");
  h.event("turn.failed", {
    error: {
      message: "Model request exceeded the provider context window.",
    },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const deltas = h.deltas();
  expect(deltas.some((d) => d.kind === "provider.error")).toBe(false);
  expect(deltas.some((d) => d.kind === "provider.rateLimits")).toBe(false);
});

it("classifies a personal-provider rate limit without Coding Plan windows", async () => {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const h = harness(true, undefined, {
    planProviderId: "test",
    async usageWindows() {
      return [{ label: "5-hour window", usedPercent: 100, resetsAt }];
    },
  });
  h.snapshot.settings.model.available.push({
    ref: { providerId: "personal", modelId: "other" },
    label: "Personal model",
    contextWindow: 200000,
  });
  await h.start();
  await h.rpc("turn/start", {
    threadId: "thread",
    providerThreadId: "native-session",
    options: { ...options, model: "personal/other" },
    clientRequestId: "creq_abcdefghip",
    input: [{ type: "text", text: "first", mentions: [] }],
  });
  h.event("turn.failed", {
    error: { message: "Provider rate limited the model request." },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const deltas = h.deltas();
  // The classification still marks the turn retryable for bb's Provider
  // retry plugin, but the exhausted Coding Plan's windows must not adopt
  // an unrelated provider's failure.
  expect(deltas.find((d) => d.kind === "provider.error")).toMatchObject({
    errorInfo: { category: "rate-limit" },
  });
  expect(deltas.some((d) => d.kind === "provider.rateLimits")).toBe(false);
});

it("settles a rate-limited turn when the quota read never resolves", async () => {
  const h = harness(
    true,
    undefined,
    {
      planProviderId: "test",
      usageWindows: () => new Promise(() => {}),
    },
    { quotaDeadlineMs: 50 },
  );
  await h.start();
  await h.send("first");
  h.event("turn.failed", {
    error: { message: "Provider rate limited the model request." },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const deltas = h.deltas();
  expect(deltas.find((d) => d.kind === "provider.error")).toMatchObject({
    errorInfo: { category: "rate-limit" },
  });
  expect(deltas.some((d) => d.kind === "provider.rateLimits")).toBe(false);
  // The deadline released draining: a follow-up turn dispatches.
  await h.send("second", "abcdefghiq");
  await h.until(
    () => h.calls.filter((c) => c.method === "session/send").length >= 2,
  );
  h.event("turn.completed", { resultType: "success" });
  await h.until(
    () => h.deltas().filter((d) => d.kind === "turn.boundary").length >= 2,
  );
});

it("rejects appControl methods while the setting is off", async () => {
  const h = harness();
  await h.start();
  await expect(
    h.reverse("appControl/listSessions", {
      callerSessionId: "native-session",
      callId: "c1",
      input: {},
    }),
  ).rejects.toThrow(/disabled/);
});

it("lists and reads live sessions through the appControl tools", async () => {
  const h = harness();
  await h.start({
    options: {
      ...options,
      providerOptions: { ...options.providerOptions, appControlEnabled: true },
    },
  });
  const listed = record(
    await h.reverse("appControl/listSessions", {
      callerSessionId: "native-session",
      callId: "c1",
      input: {},
    }),
  );
  expect(listed.ok).toBe(true);
  expect(record(listed.result).sessions).toEqual([
    {
      session: {
        kind: "app",
        workspacePath: h.cwd,
        sessionId: "native-session",
      },
      title: "thread",
      status: "idle",
      availableActions: ["readSession"],
    },
  ]);
  const summary = record(
    await h.reverse("appControl/readSession", {
      callerSessionId: "native-session",
      callId: "c2",
      input: {
        session: {
          kind: "app",
          workspacePath: h.cwd,
          sessionId: "native-session",
        },
        view: "summary",
      },
    }),
  );
  expect(record(record(summary.result).summary)).toMatchObject({
    title: "thread",
    status: "idle",
  });
  const messages = record(
    await h.reverse("appControl/readSession", {
      callerSessionId: "native-session",
      callId: "c3",
      input: {
        session: {
          kind: "app",
          workspacePath: h.cwd,
          sessionId: "native-session",
        },
        view: "messages",
      },
    }),
  );
  expect(record(messages.result).messages).toEqual([
    { id: "m1", role: "user", text: "hello" },
    { id: "m2", role: "assistant", text: "world\n!" },
  ]);
});

it("rejects appControl mutations and foreign bindings", async () => {
  const h = harness();
  await h.start({
    options: {
      ...options,
      providerOptions: { ...options.providerOptions, appControlEnabled: true },
    },
  });
  const denied = record(
    await h.reverse("appControl/sendToSession", {
      callerSessionId: "native-session",
      callId: "c1",
      input: {
        session: {
          kind: "app",
          workspacePath: h.cwd,
          sessionId: "native-session",
        },
        prompt: "hi",
        requestId: "r1",
      },
    }),
  );
  expect(denied).toMatchObject({ ok: false, error: { code: "unavailable" } });
  const foreign = record(
    await h.reverse("appControl/listSessions", {
      callerSessionId: "sess_someone-else",
      callId: "c2",
      input: {},
    }),
  );
  expect(foreign).toMatchObject({ ok: false, error: { code: "unavailable" } });
});

it("returns typed stale-turn recovery after the target turn has completed", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  h.event("turn.completed", { resultType: "success" });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  const reply = await h.steer("wrong turn", "abcdefghjm", "other-turn");
  expect(record(record(reply.error).data).recovery).toMatchObject({
    kind: "staleTurn",
    retryable: false,
  });
  expect(h.calls.filter((c) => c.method === "session/send")).toHaveLength(1);
});

it("cancels queued follow-ups when the session is interrupted", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  expect((await h.steer("must not run", "abcdefghjm")).error).toBeUndefined();
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "interrupt",
    activeTurnId: "native-turn-1",
  });
  h.event("turn.completed", {
    resultType: "success",
    response: "late completion",
  });
  await new Promise((r) => setTimeout(r, 15));
  expect(h.calls.filter((c) => c.method === "session/send")).toHaveLength(1);
  expect(h.deltas().filter((d) => d.kind === "turn.boundary")).toEqual([
    { kind: "turn.boundary", status: "interrupted" },
  ]);
});

it("does not accept a queued prompt rejected by native ZCode", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  expect((await h.steer("reject", "abcdefghjm")).error).toBeUndefined();
  h.event("turn.completed", { resultType: "success" });
  await h.until(() => h.messages.some((m) => m.method === "error"));
  expect(h.deltas().filter((d) => d.kind === "input.accepted")).toHaveLength(1);
  expect(h.deltas().filter((d) => d.kind === "turn.open")).toHaveLength(1);
});

it("forwards image and file attachment metadata without flattening them into text", async () => {
  const h = harness();
  await h.start();
  const image = join(h.cwd, "picture.png"),
    file = join(h.cwd, "notes.txt");
  writeFileSync(image, Buffer.from("iVBORw0KGgo=", "base64"));
  writeFileSync(file, "attached note");
  const reply = await h.rpc("turn/start", {
    ...h.base,
    clientRequestId: "creq_abcdefghij",
    input: [
      ...h.input("inspect"),
      { type: "localImage", path: image },
      { type: "localFile", path: file, mimeType: "text/plain", name: "Notes" },
    ],
  });
  expect(reply.error).toBeUndefined();
  expect(
    h.calls.find((c) => c.method === "session/send")?.params,
  ).toMatchObject({
    content: "inspect",
    attachments: [
      { kind: "image", localPath: image, filename: "picture.png" },
      {
        kind: "file",
        localPath: file,
        filename: "Notes",
        mimeType: "text/plain",
      },
    ],
  });
});

it("accepts an image-only data-URL prompt", async () => {
  const h = harness();
  await h.start();
  const reply = await h.rpc("turn/start", {
    ...h.base,
    clientRequestId: "creq_abcdefghij",
    input: [{ type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }],
  });
  expect(reply.error).toBeUndefined();
  expect(
    h.calls.find((c) => c.method === "session/send")?.params,
  ).toMatchObject({
    content: "",
    attachments: [
      { kind: "image", mimeType: "image/png", dataBase64: "iVBORw0KGgo=" },
    ],
  });
});

it("routes the builtin compact command to native compaction and settles it", async () => {
  const h = harness();
  await h.start();
  const reply = await h.send("/compact");
  expect(reply.error).toBeUndefined();
  expect(h.calls.some((c) => c.method === "session/compact")).toBe(true);
  expect(h.calls.some((c) => c.method === "session/send")).toBe(false);
  h.event("turn.completed", {
    resultType: "success",
    response: "Context compacted",
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect(h.deltas().filter((d) => d.kind === "turn.boundary")).toHaveLength(1);
});

it("reports native usage and context without adding reasoning tokens twice", async () => {
  const h = harness();
  await h.start();
  await h.send("hello");
  h.event("turn.completed", {
    resultType: "success",
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      reasoningTokens: 5,
      cacheReadTokens: 30,
      cacheCreationTokens: 10,
    },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "usage"));
  expect(h.deltas().find((d) => d.kind === "usage")).toMatchObject({
    last: {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      reasoningOutputTokens: 5,
      cacheReadInputTokens: 30,
      cacheWriteInputTokens: 10,
    },
  });
  expect(h.deltas().find((d) => d.kind === "contextWindow")).toMatchObject({
    used: 1234,
    size: 200000,
  });
});

it("sizes the context meter from model metadata even when the projection keeps its smaller default", async () => {
  const h = harness();
  // GLM-5.3 advertises a 1M window while the native projection stays at
  // its pre-bind 200K default.
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  await h.start();
  expect(h.deltas().find((d) => d.kind === "contextWindow")).toMatchObject({
    used: 1234,
    size: 1000000,
  });
  await h.send("hello");
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  });
  await h.until(
    () => h.deltas().filter((d) => d.kind === "contextWindow").length >= 2,
  );
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1),
  ).toMatchObject({ used: 1234, size: 1000000 });
  expect(h.deltas().find((d) => d.kind === "usage")).toMatchObject({
    modelContextWindow: 1000000,
  });
});

it("advertises each model's context window in model/list descriptions", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const reply = await h.rpc("model/list", {
    cwd: h.cwd,
    providerOptions: options.providerOptions,
  });
  expect(reply.error).toBeUndefined();
  const models = record(reply.result).models;
  expect(Array.isArray(models)).toBe(true);
  expect(
    (models as Record<string, unknown>[]).map((m) => m.description),
  ).toEqual([
    "1M token context window",
    "256K token context budget: caps the window reported to bb, while the model keeps its 1M native window.",
  ]);
});

it("lists a context-budget variant next to each model with a larger native window", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const reply = await h.rpc("model/list", {
    cwd: h.cwd,
    providerOptions: options.providerOptions,
  });
  const models = record(reply.result).models as Record<string, unknown>[];
  expect(models.map((m) => m.displayName)).toEqual([
    "Model (1M)",
    "Model (256K)",
  ]);
  expect(models[0]).toMatchObject({ id: "test/model", isDefault: true });
  expect(models[1]).toMatchObject({
    id: "test/model-256k",
    isDefault: false,
  });
});

it("hides context-budget variants from model/list when disabled", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const reply = await h.rpc("model/list", {
    cwd: h.cwd,
    providerOptions: {
      ...options.providerOptions,
      contextBudgetVariantsEnabled: false,
    },
  });
  expect(reply.error).toBeUndefined();
  const models = record(reply.result).models as Record<string, unknown>[];
  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({ id: "test/model", displayName: "Model" });
});

it("keeps the context-budget picker preference out of the native runtime preferences", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const providerOptions = {
    ...options.providerOptions,
    contextBudgetVariantsEnabled: false,
  };
  await h.start({ options: { ...options, providerOptions } });
  const preferences = record(
    await h.reverse("session/requestRuntimePreferences", {
      sessionId: "native-session",
    }),
  );
  expect(preferences).not.toHaveProperty("contextBudgetVariantsEnabled");
  expect(preferences).toMatchObject({ memoryEnabled: false });
  const reply = await h.rpc("model/list", { cwd: h.cwd, providerOptions });
  const models = record(reply.result).models as Record<string, unknown>[];
  expect(models.map((model) => model.id)).toEqual(["test/model"]);
});

it("keeps resolving a saved context-budget variant when listing is disabled", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  await h.start({
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        contextBudgetVariantsEnabled: false,
      },
      model: "test/model-256k",
    },
  });
  expect(h.deltas().find((d) => d.kind === "contextWindow")).toMatchObject({
    size: 256000,
  });
});

it("runs budget variants on the base native model and caps context reporting", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  await h.start({ options: { ...options, model: "test/model-256k" } });
  expect(h.deltas().find((d) => d.kind === "contextWindow")).toMatchObject({
    used: 1234,
    size: 256000,
  });
  const turnReply = await h.rpc("turn/start", {
    ...h.base,
    options: { ...options, model: "test/model-256k" },
    input: h.input("hello"),
    clientRequestId: "creq_abcdefghik",
  });
  expect(turnReply.error).toBeUndefined();
  await h.until(() => h.calls.some((c) => c.method === "session/send"));
  expect(
    h.calls.find((c) => c.method === "session/send")?.params.modelSelection,
  ).toEqual({ providerId: "test", modelId: "model" });
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  });
  await h.until(
    () => h.deltas().filter((d) => d.kind === "contextWindow").length >= 2,
  );
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1),
  ).toMatchObject({ used: 1234, size: 256000 });
  expect(h.deltas().find((d) => d.kind === "usage")).toMatchObject({
    modelContextWindow: 256000,
  });
});

it("does not deliver duplicate client request IDs again after dequeuing", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  expect((await h.steer("second", "abcdefghjm")).error).toBeUndefined();
  h.event("turn.completed", { resultType: "success" });
  await h.until(
    () => h.calls.filter((c) => c.method === "session/send").length === 2,
  );
  expect(
    (await h.steer("second", "abcdefghjm", "native-turn-2")).error,
  ).toBeUndefined();
  h.event("turn.completed", { resultType: "success" });
  await new Promise((r) => setTimeout(r, 15));
  expect(h.calls.filter((c) => c.method === "session/send")).toHaveLength(2);
});

it("uses native cacheWriteTokens rather than treating cache writes as unreported", async () => {
  const h = harness();
  await h.start();
  await h.send("hello");
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 7 },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "usage"));
  expect(h.deltas().find((d) => d.kind === "usage")).toMatchObject({
    last: { cachedInputTokens: 7, cacheWriteInputTokens: 7 },
  });
});

/** Snapshot requests from the resume on, as `[method, messageLimit]`. */
function snapshotCalls(h: ReturnType<typeof harness>) {
  const from = h.calls.findIndex((c) => c.method === "session/resume");
  return h.calls
    .slice(from)
    .filter((c) =>
      ["session/resume", "session/setMode", "session/read"].includes(c.method),
    )
    .map((c) => [c.method, c.params.messageLimit]);
}

it("requests bounded session snapshots on resume and at turn settlement", async () => {
  const h = harness();
  await h.start();
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "release",
    activeTurnId: null,
  });
  await h.rpc("thread/resume", {
    ...h.base,
    cwd: h.cwd,
    instructionMode: "append",
  });
  await h.send("continued");
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  // Snapshot replies carry the whole native history; the bridge reads only
  // settings and projection from them and never asks for the messages.
  expect(snapshotCalls(h)).toEqual([
    ["session/resume", 1],
    ["session/setMode", 1],
    ["session/read", 1],
  ]);
});

it("falls back to full snapshots once per connection when the CLI rejects the bounded key", async () => {
  boundedSnapshots = "reject";
  const h = harness();
  await h.start();
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "release",
    activeTurnId: null,
  });
  await h.rpc("thread/resume", {
    ...h.base,
    cwd: h.cwd,
    instructionMode: "append",
  });
  await h.send("continued");
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  });
  await h.until(() => snapshotCalls(h).length === 6);
  h.event("tool.updated", { toolCallId: "call-1", toolName: "Bash" });
  await h.until(
    () => snapshotCalls(h).filter((c) => c[0] === "session/read").length === 3,
  );
  expect(snapshotCalls(h)).toEqual([
    ["session/resume", 1],
    ["session/resume", undefined],
    ["session/setMode", 1],
    ["session/setMode", undefined],
    ["session/read", 1],
    ["session/read", undefined],
    // Each kind is probed once: a later refresh goes straight to the plain
    // form.
    ["session/read", undefined],
  ]);
});

it("restores cumulative native token totals when a saved session resumes", async () => {
  const h = harness();
  await h.start();
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "release",
    activeTurnId: null,
  });
  await h.rpc("thread/resume", {
    ...h.base,
    cwd: h.cwd,
    instructionMode: "append",
  });
  await h.send("continued");
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "usage"));
  expect(h.deltas().find((d) => d.kind === "usage")).toMatchObject({
    total: { inputTokens: 14, outputTokens: 3, totalTokens: 17 },
  });
});

it("never drains queued work after a child exits during terminal usage refresh", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  await h.steer("must not run", "abcdefghjm");
  h.event("turn.completed", { resultType: "success" });
  h.crash();
  await new Promise((r) => setTimeout(r, 15));
  expect(h.calls.filter((c) => c.method === "session/send")).toHaveLength(1);
  expect(h.deltas().filter((d) => d.kind === "turn.boundary")).toEqual([
    { kind: "turn.boundary", status: "failed" },
  ]);
  await h.until(() => h.messages.some((m) => m.method === "provider/recovery"));
});

it("asks bb to restart and resume when a crash interrupts the active turn", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  h.crash();
  await h.until(() => h.messages.some((m) => m.method === "provider/recovery"));
  const endedAt = h.messages.findIndex((m) =>
    (m.params as { deltas?: { kind: string }[] } | undefined)?.deltas?.some(
      (d) => d.kind === "session.ended",
    ),
  );
  const recoveryAt = h.messages.findIndex(
    (m) => m.method === "provider/recovery",
  );
  expect(endedAt).toBeGreaterThanOrEqual(0);
  expect(recoveryAt).toBeGreaterThan(endedAt);
  expect(
    h.messages.find((m) => m.method === "provider/recovery")!.params,
  ).toMatchObject({
    threadId: "thread",
    kind: "restartRecommended",
    retryable: true,
  });
});

it("does not request a bridge restart when nothing is restorable", async () => {
  const h = harness();
  await h.start();
  h.crash();
  await h.until(() => h.deltas().some((d) => d.kind === "session.ended"));
  await new Promise((r) => setTimeout(r, 15));
  expect(h.messages.some((m) => m.method === "provider/recovery")).toBe(false);
});

it("attaches a restart recovery hint to turns submitted without a session", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  h.event("turn.completed", { resultType: "success" });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  h.crash();
  // A settled restorable session must still trigger the restart request
  // before the racing submit sees the typed no-session error.
  await h.until(() => h.messages.some((m) => m.method === "provider/recovery"));
  await h.until(() => h.deltas().some((d) => d.kind === "session.ended"));
  const reply = await h.send("after crash", "abcdefghik");
  expect(record(reply.error).code).toBe(-32602);
  expect(record(reply.error).message).toBe(
    "No ZCode session; start or resume the thread first.",
  );
  expect(record(record(reply.error).data).recovery).toMatchObject({
    kind: "restartRecommended",
    retryable: true,
  });
});

it("does not replay an accepted turn/start client request", async () => {
  const h = harness();
  await h.start();
  await h.send("first");
  h.event("turn.completed", { resultType: "success" });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect((await h.send("replayed")).error).toBeUndefined();
  expect(h.calls.filter((c) => c.method === "session/send")).toHaveLength(1);
});

it("configures bb skills and exposes original paths on fresh and resumed execution", async () => {
  const h = harness();
  const path = join(h.cwd, "bb-skills");
  mkdirSync(join(path, "review"), { recursive: true });
  writeFileSync(
    join(path, "review", "SKILL.md"),
    "# Review\nRead references/check.md",
  );
  const roots = [
    {
      id: "plugin",
      path,
      skills: [{ name: "review", description: "Review code" }],
    },
  ];
  const init = await h.rpc("initialize", {
    protocolVersion: 1,
    client: { name: "test", version: "1" },
  });
  expect(record(record(init.result).capabilities).skills).toEqual({
    configure: true,
  });
  expect((await h.rpc("skills/configure", { roots })).error).toBeUndefined();
  await h.start();
  await h.send("hello");
  expect(
    h.calls.find((c) => c.method === "session/send")?.params.content,
  ).toContain(join(path, "review", "SKILL.md"));
  h.event("turn.completed", { resultType: "success" });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "release",
    activeTurnId: null,
  });
  expect(
    (
      await h.rpc("thread/resume", {
        ...h.base,
        cwd: h.cwd,
        instructionMode: "append",
      })
    ).error,
  ).toBeUndefined();
  await h.send("resumed", "abcdefghjk");
  expect(
    h.calls.filter((c) => c.method === "session/send").at(-1)?.params.content,
  ).toContain(join(path, "review", "SKILL.md"));
});

it("rejects relative roots and traversal skill names", async () => {
  const h = harness();
  for (const root of [
    { id: "x", path: "relative", skills: [] },
    { id: "x", path: h.cwd, skills: [{ name: "../escape", description: "x" }] },
  ])
    expect(
      (await h.rpc("skills/configure", { roots: [root] })).error,
    ).toBeDefined();
});

const bbTool = {
  name: "fixture.echo",
  description: "Echo text from bb",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  presentation: {
    label: { pending: "Echoing", completed: "Echo" },
    icon: { glyph: "Terminal" },
  },
};
async function injectedEndpoint(h: ReturnType<typeof harness>) {
  const servers = h.calls.find((c) => c.method === "session/create")?.params
    .mcpServers as Array<Record<string, unknown>> | undefined;
  const server = servers?.find((s) => s.name === "bb-bridge");
  expect(server, "bb tools must reach native startup").toBeDefined();
  const headers = Object.fromEntries(
    (server!.headers as Array<{ name: string; value: string }>).map((h) => [
      h.name,
      h.value,
    ]),
  );
  return { url: String(server!.url), headers };
}
async function mcp(
  endpoint: { url: string; headers: Record<string, string> },
  method: string,
  params: unknown = {},
) {
  return fetch(endpoint.url, {
    method: "POST",
    headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

it("forwards injected tool calls to bb and retains text, images and presentation", async () => {
  const h = harness();
  await h.start({ dynamicTools: [bbTool] });
  await h.send("call the tool");
  const endpoint = await injectedEndpoint(h);
  const listing = await (await mcp(endpoint, "tools/list")).json();
  const tool = listing.result.tools[0];
  expect(tool.inputSchema).toEqual(bbTool.inputSchema);
  const pending = mcp(endpoint, "tools/call", {
    name: tool.name,
    arguments: { text: "hello" },
  });
  await h.until(() => h.messages.some((m) => m.method === "item/tool/call"));
  const request = h.messages.find((m) => m.method === "item/tool/call")!;
  expect(record(request.params)).toMatchObject({
    threadId: "thread",
    providerThreadId: "native-session",
    tool: "fixture.echo",
    arguments: { text: "hello" },
  });
  h.bridge.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        success: true,
        contentItems: [
          { type: "inputText", text: "hello" },
          { type: "inputImage", imageUrl: "data:image/png;base64,aGVsbG8=" },
        ],
      },
    }),
  );
  expect((await (await pending).json()).result).toMatchObject({
    isError: false,
    content: [
      { type: "text", text: "hello" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
  });
  expect(h.deltas().filter((d) => record(d.item).server === "bb")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "item.open",
        presentation: bbTool.presentation,
      }),
      expect.objectContaining({
        kind: "item.close",
        status: "completed",
        presentation: bbTool.presentation,
      }),
    ]),
  );
});

it("denies unauthenticated MCP access and cancels pending bb calls on stop", async () => {
  const h = harness();
  await h.start({ dynamicTools: [bbTool] });
  await h.send("call tool");
  const endpoint = await injectedEndpoint(h);
  expect((await mcp({ ...endpoint, headers: {} }, "tools/list")).status).toBe(
    401,
  );
  const list = await (await mcp(endpoint, "tools/list")).json();
  const pending = mcp(endpoint, "tools/call", {
    name: list.result.tools[0].name,
    arguments: {},
  });
  await h.until(() => h.messages.some((m) => m.method === "item/tool/call"));
  await h.rpc("thread/stop", {
    ...h.base,
    intent: "interrupt",
    activeTurnId: null,
  });
  expect((await (await pending).json()).result.isError).toBe(true);
  await expect(mcp(endpoint, "tools/list")).rejects.toThrow();
});

it("does not publish denied or duplicate bb tools", async () => {
  const h = harness();
  const duplicate = await h.rpc("thread/start", {
    threadId: "dupe",
    cwd: h.cwd,
    options,
    instructionMode: "append",
    dynamicTools: [bbTool, bbTool],
  });
  expect(duplicate.error).toBeDefined();
  await h.start({ dynamicTools: [bbTool], disallowedTools: [bbTool.name] });
  expect(
    h.calls.filter((c) => c.method === "session/create").at(-1)?.params
      .mcpServers,
  ).toBeUndefined();
});

it("serves validated custom subagent configuration with session scoping", async () => {
  const h = harness();
  const subagents = {
    kind: "ready",
    profiles: [
      {
        name: "reviewer",
        description: "Review",
        source: "user",
        systemPrompt: "Review carefully",
        tools: ["Read"],
        maxTurns: 3,
      },
    ],
    builtInModelSelectionOverrides: {},
    pluginAgentModelSelectionOverrides: {},
  };
  await h.start({
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        subagents: JSON.stringify(subagents),
      },
    },
  });
  expect(
    await h.reverse("session/requestRuntimePreferences", {
      sessionId: "native-session",
      scope: "runtime-materialization",
    }),
  ).toMatchObject({ subagentRuntimeConfigEnabled: true });
  expect(
    await h.reverse("subagents/readRuntimeConfig", {
      sessionId: "native-session",
    }),
  ).toEqual(subagents);
  await expect(
    h.reverse("subagents/readRuntimeConfig", { sessionId: "other-session" }),
  ).rejects.toThrow("mismatch");
});

it("rejects invalid custom subagents before launching native sessions", async () => {
  const h = harness();
  const reply = await h.rpc("thread/start", {
    threadId: "invalid",
    cwd: h.cwd,
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        subagents: '{"kind":"ready","profiles":[{"source":"built-in"}]}',
      },
    },
    instructionMode: "append",
  });
  expect(reply.error).toBeDefined();
  expect(h.calls).toHaveLength(0);
});

it("refuses unknown tools and calls outside an active turn", async () => {
  const h = harness();
  await h.start({ dynamicTools: [bbTool] });
  const endpoint = await injectedEndpoint(h);
  const list = await (await mcp(endpoint, "tools/list")).json();
  expect(
    (await (await mcp(endpoint, "tools/call", { name: "unknown" })).json())
      .error.code,
  ).toBe(-32602);
  expect(
    (
      await (
        await mcp(endpoint, "tools/call", { name: list.result.tools[0].name })
      ).json()
    ).result.isError,
  ).toBe(true);
  expect(h.messages.some((m) => m.method === "item/tool/call")).toBe(false);
});

it("maps bb tool failures and suppresses duplicate native MCP rows", async () => {
  const h = harness();
  await h.start({ dynamicTools: [bbTool] });
  await h.send("call tool");
  const endpoint = await injectedEndpoint(h);
  const list = await (await mcp(endpoint, "tools/list")).json();
  const alias = list.result.tools[0].name;
  h.event("tool.updated", {
    kind: "scheduled",
    toolCallId: "native-mcp",
    toolName: `mcp__bb-bridge__${alias}`,
    input: {},
  });
  h.event("tool.updated", { kind: "started", toolCallId: "native-mcp" });
  const pending = mcp(endpoint, "tools/call", { name: alias, arguments: {} });
  await h.until(() => h.messages.some((m) => m.method === "item/tool/call"));
  const request = h.messages.find((m) => m.method === "item/tool/call")!;
  h.bridge.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        success: false,
        contentItems: [{ type: "inputText", text: "fixture failed" }],
      },
    }),
  );
  expect((await (await pending).json()).result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "fixture failed" }],
  });
  h.event("tool.updated", {
    kind: "result",
    toolCallId: "native-mcp",
    result: { success: true },
  });
  expect(h.deltas().filter((d) => d.kind === "item.open")).toHaveLength(1);
  expect(h.deltas().filter((d) => d.kind === "item.close")).toHaveLength(1);
  for (const message of h.messages.filter((m) => m.method === "thread/delta"))
    expect(
      threadDeltaNotificationParamsSchema.safeParse(message.params).success,
    ).toBe(true);
});

it("closes pending bb tool rows before a crashed session boundary", async () => {
  const h = harness();
  await h.start({ dynamicTools: [bbTool] });
  await h.send("call tool");
  const endpoint = await injectedEndpoint(h);
  const list = await (await mcp(endpoint, "tools/list")).json();
  const pending = mcp(endpoint, "tools/call", {
    name: list.result.tools[0].name,
    arguments: {},
  });
  await h.until(() => h.messages.some((m) => m.method === "item/tool/call"));
  h.crash();
  expect((await (await pending).json()).result.isError).toBe(true);
  const deltas = h.deltas();
  expect(deltas.findIndex((d) => d.kind === "item.close")).toBeLessThan(
    deltas.findIndex((d) => d.kind === "turn.boundary"),
  );
});

it("binds native subagent startup callbacks before the session snapshot arrives", async () => {
  const subagents = { kind: "built-in-fallback" };
  const h = harness(true, async (callbacks) => {
    expect(
      await callbacks.request("subagents/readRuntimeConfig", {
        sessionId: "native-session",
      }),
    ).toEqual(subagents);
    await expect(
      callbacks.request("subagents/readRuntimeConfig", {
        sessionId: "foreign-session",
      }),
    ).rejects.toThrow("mismatch");
  });
  await h.start({
    options: {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        subagents: JSON.stringify(subagents),
      },
    },
  });
});

it("preserves CLI MCP inheritance until the bb tool bridge is enabled", async () => {
  const h = harness();
  await h.start({
    dynamicTools: [bbTool],
    options: { ...options, providerOptions: { executable: process.execPath } },
  });
  expect(
    h.calls.find((c) => c.method === "session/create")?.params.mcpServers,
  ).toBeUndefined();
});

it.each([
  ["model-256k"],
  ["model-256k", "model-bb-context-256k", "model-bb-context-256k-2"],
])(
  "allocates a usable budget alias without colliding with native IDs %j",
  async (...nativeIds: string[]) => {
    const h = harness();
    h.snapshot.settings.model.available[0].contextWindow = 1000000;
    for (const modelId of nativeIds)
      h.snapshot.settings.model.available.push({
        ref: { providerId: "test", modelId },
        label: `Native ${modelId}`,
        contextWindow: 256000,
      });
    const listing = await h.rpc("model/list", {
      cwd: h.cwd,
      providerOptions: options.providerOptions,
    });
    expect(listing.error).toBeUndefined();
    const models = record(listing.result).models as Record<string, unknown>[];
    const ids = models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    const variant = models.find((m) => m.displayName === "Model (256K)")!;
    expect(variant).toBeDefined();
    expect(nativeIds.map((id) => `test/${id}`)).not.toContain(variant.id);
    await h.start({ options: { ...options, model: String(variant.model) } });
    expect(
      (
        await h.rpc("turn/start", {
          ...h.base,
          options: { ...options, model: String(variant.model) },
          input: h.input("hello"),
          clientRequestId: "creq_abcdefghik",
        })
      ).error,
    ).toBeUndefined();
    expect(
      h.calls.find((c) => c.method === "session/send")?.params.modelSelection,
    ).toEqual({ providerId: "test", modelId: "model" });
  },
);

it("uses the current native model when a saved selection disappeared in ZCode 4.0", async () => {
  const h = harness();
  const staleOptions = {
    ...options,
    model: "account:zai-individual-coding-plan/GLM-5.3",
  };
  await h.start({ options: staleOptions });
  expect(
    (
      await h.rpc("turn/start", {
        ...h.base,
        options: staleOptions,
        input: h.input("hello"),
        clientRequestId: "creq_abcdefghik",
      })
    ).error,
  ).toBeUndefined();
  expect(
    h.calls.find((c) => c.method === "session/send")?.params.modelSelection,
  ).toEqual({ providerId: "test", modelId: "model" });
});

it("connectivity checks preserve native suffix IDs and resolve only catalog aliases", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  h.snapshot.settings.model.available.push({
    ref: { providerId: "test", modelId: "model-256k" },
    label: "Real native model",
    contextWindow: 256000,
  });
  const listing = await h.rpc("model/list", {
    cwd: h.cwd,
    providerOptions: options.providerOptions,
  });
  const variant = (
    record(listing.result).models as Record<string, unknown>[]
  ).find((m) => m.displayName === "Model (256K)")!;
  await h.start();
  expect((await h.send("/zcode-check test/model-256k")).error).toBeUndefined();
  expect(
    (await h.send(`/zcode-check ${variant.model}`, "abcdefghjk")).error,
  ).toBeUndefined();
  expect(
    h.calls
      .filter((c) => c.method === "provider/testModelConnectivity")
      .map((c) => record(c.params.selection).modelId),
  ).toEqual(["model-256k", "model"]);
});

it("retains the selected context budget on native background follow-ups", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const variantOptions = { ...options, model: "test/model-256k" };
  await h.start({ options: variantOptions });
  expect(
    (
      await h.rpc("turn/start", {
        ...h.base,
        options: variantOptions,
        input: h.input("background"),
        clientRequestId: "creq_abcdefghik",
      })
    ).error,
  ).toBeUndefined();
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 100, outputTokens: 20 },
  });
  await h.until(
    () => h.deltas().filter((d) => d.kind === "turn.boundary").length === 1,
  );
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1)?.size,
  ).toBe(256000);
  h.event("turn.started", {}, "native-background-2");
  h.event(
    "turn.completed",
    { resultType: "success", usage: { inputTokens: 120, outputTokens: 20 } },
    "native-background-2",
  );
  await h.until(
    () => h.deltas().filter((d) => d.kind === "turn.boundary").length === 2,
  );
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1)?.size,
  ).toBe(256000);
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "usage")
      .at(-1)?.modelContextWindow,
  ).toBe(256000);
});

it.each([
  { model: "test/model", window: 1000000 },
  { model: "test/model-256k", window: 256000 },
])(
  "keeps discovered metadata for $model when session/read returns its projection default",
  async ({ model, window }) => {
    const h = harness();
    h.snapshot.settings.model.available[0].contextWindow = 1000000;
    const selectedOptions = { ...options, model };
    await h.start({ options: selectedOptions });
    expect(
      (
        await h.rpc("turn/start", {
          ...h.base,
          options: selectedOptions,
          input: h.input("hello"),
          clientRequestId: "creq_abcdefghik",
        })
      ).error,
    ).toBeUndefined();
    // ZCode 0.17.0 session/read substitutes its 200K projection default for
    // the 1M catalog metadata returned by session/create and session/resume.
    h.snapshot.settings.model.available[0].contextWindow = 200000;
    h.event("turn.completed", {
      resultType: "success",
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
    h.event("turn.started", {}, "native-background-refreshed");
    h.event(
      "turn.completed",
      { resultType: "success", usage: { inputTokens: 120, outputTokens: 20 } },
      "native-background-refreshed",
    );
    await h.until(
      () => h.deltas().filter((d) => d.kind === "turn.boundary").length === 2,
    );
    expect(
      h
        .deltas()
        .filter((d) => d.kind === "contextWindow")
        .map((d) => d.size),
    ).toEqual([window, window, window]);
    expect(
      h
        .deltas()
        .filter((d) => d.kind === "usage")
        .map((d) => d.modelContextWindow),
    ).toEqual([window, window]);
  },
);

it("retains a resumed budget before any new bb prompt is sent", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  expect(
    (
      await h.rpc("thread/resume", {
        ...h.base,
        cwd: h.cwd,
        options: { ...options, model: "test/model-256k" },
        instructionMode: "append",
      })
    ).error,
  ).toBeUndefined();
  h.event("turn.started", {}, "native-background-resumed");
  h.event(
    "turn.completed",
    { resultType: "success", usage: { inputTokens: 100, outputTokens: 20 } },
    "native-background-resumed",
  );
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1)?.size,
  ).toBe(256000);
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "usage")
      .at(-1)?.modelContextWindow,
  ).toBe(256000);
});

it("does not replace the last accepted context budget on a rejected prompt", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  const variantOptions = { ...options, model: "test/model-256k" };
  await h.start({ options: variantOptions });
  expect(
    (
      await h.rpc("turn/start", {
        ...h.base,
        options: variantOptions,
        input: h.input("hello"),
        clientRequestId: "creq_abcdefghik",
      })
    ).error,
  ).toBeUndefined();
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 100, outputTokens: 20 },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect((await h.send("reject", "abcdefghjk")).error).toBeDefined();
  h.event("turn.started", {}, "native-background-rejected");
  h.event(
    "turn.completed",
    { resultType: "success", usage: { inputTokens: 120, outputTokens: 20 } },
    "native-background-rejected",
  );
  await h.until(
    () => h.deltas().filter((d) => d.kind === "turn.boundary").length === 2,
  );
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1)?.size,
  ).toBe(256000);
});

it("replaces a reporting budget when a new base-model prompt is accepted", async () => {
  const h = harness();
  h.snapshot.settings.model.available[0].contextWindow = 1000000;
  await h.start({ options: { ...options, model: "test/model-256k" } });
  expect((await h.send("base model")).error).toBeUndefined();
  h.event("turn.completed", {
    resultType: "success",
    usage: { inputTokens: 100, outputTokens: 20 },
  });
  await h.until(() => h.deltas().some((d) => d.kind === "turn.boundary"));
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "contextWindow")
      .at(-1)?.size,
  ).toBe(1000000);
  expect(
    h
      .deltas()
      .filter((d) => d.kind === "usage")
      .at(-1)?.modelContextWindow,
  ).toBe(1000000);
});
