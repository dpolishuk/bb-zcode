import { expect, it } from "vitest";
import { ProtocolError, type ZCodeConnection } from "../src/client.js";
import {
  readSessionSnapshot,
  resumeSession,
  setSessionMode,
} from "../src/snapshot.js";

type Call = {
  method: string;
  params: Record<string, unknown>;
  args: unknown[];
};

/** A connection that scripts how a CLI answers `messageLimit`. */
function peer(onBounded: (call: Call) => unknown): {
  wire: ZCodeConnection;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    wire: {
      async request(method, params, ...args) {
        const call = {
          method,
          params: params as Record<string, unknown>,
          args,
        };
        calls.push(call);
        if (call.params.messageLimit !== undefined) return onBounded(call);
        return { source: "plain", method };
      },
      async close() {},
    },
  };
}

it("asks for a bounded snapshot and keeps doing so when the CLI accepts it", async () => {
  const { wire, calls } = peer((call) => ({ source: "bounded", call }));
  expect(await readSessionSnapshot(wire, "native", 2000, true)).toMatchObject({
    source: "bounded",
  });
  expect(await setSessionMode(wire, "native", "yolo")).toMatchObject({
    source: "bounded",
  });
  expect(
    await resumeSession(wire, { sessionId: "native", workspace: {} }),
  ).toMatchObject({ source: "bounded" });
  expect(
    calls.map((c) => [c.method, c.params.messageLimit, ...c.args]),
  ).toEqual([
    ["session/read", 1, 2000, true],
    ["session/setMode", 1],
    ["session/resume", 1],
  ]);
  // Original params survive next to the negotiated key.
  expect(calls[1]!.params).toEqual({
    sessionId: "native",
    mode: "yolo",
    messageLimit: 1,
  });
  expect(calls[2]!.params).toEqual({
    sessionId: "native",
    workspace: {},
    messageLimit: 1,
  });
});

it("negotiates each request kind independently, like CLI 0.18.4", async () => {
  // 0.18.4 accepts `messageLimit` on session/read and rejects it on resume
  // and setMode; a rejection of one kind must not disable the others.
  const { wire, calls } = peer((call) => {
    if (call.method === "session/read") return { source: "bounded" };
    throw new ProtocolError(
      'Invalid params — (root): Unrecognized key "messageLimit".',
      -32602,
    );
  });
  await resumeSession(wire, { sessionId: "native" });
  await setSessionMode(wire, "native", "yolo");
  expect(await readSessionSnapshot(wire, "native", 2000, true)).toEqual({
    source: "bounded",
  });
  expect(
    calls.map((c) => [c.method, c.params.messageLimit, ...c.args]),
  ).toEqual([
    ["session/resume", 1],
    ["session/resume", undefined],
    ["session/setMode", 1],
    ["session/setMode", undefined],
    ["session/read", 1, 2000, true],
  ]);
});

it("falls back to the plain request per kind and remembers the rejection", async () => {
  const { wire, calls } = peer(() => {
    // Validation fails before any handler runs, so nothing was resumed.
    throw new ProtocolError(
      'Invalid params — (root): Unrecognized key "messageLimit".',
      -32602,
    );
  });
  expect(await readSessionSnapshot(wire, "native", 2000, true)).toEqual({
    source: "plain",
    method: "session/read",
  });
  // The fallback keeps the read-only, bounded-timeout polling contract.
  expect(calls.map((c) => [c.params.messageLimit, ...c.args])).toEqual([
    [1, 2000, true],
    [undefined, 2000, true],
  ]);
  await readSessionSnapshot(wire, "native");
  await resumeSession(wire, { sessionId: "native" });
  await resumeSession(wire, { sessionId: "native" });
  await setSessionMode(wire, "native", "yolo");
  await setSessionMode(wire, "native", "yolo");
  // Each kind is probed once per connection; later calls go straight to the
  // plain form.
  expect(calls.slice(2).map((c) => [c.method, c.params.messageLimit])).toEqual([
    ["session/read", undefined],
    ["session/resume", 1],
    ["session/resume", undefined],
    ["session/resume", undefined],
    ["session/setMode", 1],
    ["session/setMode", undefined],
    ["session/setMode", undefined],
  ]);
});

it("surfaces the plain request's error when both forms are refused", async () => {
  const calls: Record<string, unknown>[] = [];
  const wire: ZCodeConnection = {
    async request(_method, params) {
      calls.push(params as Record<string, unknown>);
      throw new ProtocolError(
        (params as Record<string, unknown>).messageLimit
          ? "Invalid params."
          : "Session not found.",
        -32602,
      );
    },
    async close() {},
  };
  // The bounded attempt is only an optimization: whatever the plain request
  // decides is the outcome the caller sees.
  await expect(resumeSession(wire, { sessionId: "missing" })).rejects.toThrow(
    "Session not found.",
  );
  expect(calls).toEqual([
    { sessionId: "missing", messageLimit: 1 },
    { sessionId: "missing" },
  ]);
});

it("does not retry a failure that is not a native rejection", async () => {
  const calls: string[] = [];
  const wire: ZCodeConnection = {
    async request(method) {
      calls.push(method);
      throw new Error("ZCode timed out: session/resume");
    },
    async close() {},
  };
  await expect(resumeSession(wire, { sessionId: "native" })).rejects.toThrow(
    "ZCode timed out: session/resume",
  );
  expect(calls).toEqual(["session/resume"]);
});
