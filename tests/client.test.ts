import { constants as bufferConstants } from "node:buffer";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { MAX_FRAME_ENV, ZCodeClient, maxFrameBytes } from "../src/client.js";

function client(mode: string, env: NodeJS.ProcessEnv = {}) {
  return new ZCodeClient(
    {
      command: process.execPath,
      args: [
        resolve("tests/fixtures/transport-peer.mjs"),
        mode,
        ...(mode === "large" ? ["48"] : []),
      ],
      env: { ...process.env, ...env },
    },
    process.cwd(),
    {
      notification() {},
      async request() {
        throw new Error("Unexpected reverse request");
      },
      exit() {},
    },
  );
}
it("preserves UTF-8 split across process output chunks", async () => {
  const peer = client("unicode");
  try {
    expect(await peer.request("echo", {})).toBe("Привет 🌍");
  } finally {
    await peer.close();
  }
});
it.each(["malformed", "die"])(
  "rejects pending requests when the peer is %s",
  async (mode) => {
    const peer = client(mode);
    try {
      await expect(peer.request("echo", {})).rejects.toThrow();
    } finally {
      await peer.close();
    }
  },
);
it("names the pending request when a frame exceeds the configured limit", async () => {
  const peer = client("oversized", { [MAX_FRAME_ENV]: "8" });
  try {
    await expect(peer.request("echo", {})).rejects.toThrow(
      "ZCode protocol frame exceeded the 8 MiB bridge limit (arrived while waiting for echo; at least 8.0 MiB received).",
    );
    await expect(peer.request("next", {})).rejects.toThrow("not running");
  } finally {
    await peer.close();
  }
});
it("accepts a valid frame far past the former 8 MiB limit", async () => {
  const peer = client("large");
  try {
    const reply = await peer.request("echo", {});
    expect(typeof reply).toBe("string");
    expect((reply as string).length).toBe(48 * 1024 * 1024);
    // The reader keeps serving after assembling a large frame.
    expect(await peer.request("echo", {})).toBe("Привет 🌍");
  } finally {
    await peer.close();
  }
}, 20_000);
it("reports malformed output and a failing notification handler distinctly", async () => {
  const malformed = client("malformed");
  try {
    await expect(malformed.request("echo", {})).rejects.toThrow(
      "ZCode sent a malformed protocol frame (invalid JSON).",
    );
  } finally {
    await malformed.close();
  }
  const notify = new ZCodeClient(
    {
      command: process.execPath,
      args: [resolve("tests/fixtures/transport-peer.mjs"), "notify"],
      env: process.env,
    },
    process.cwd(),
    {
      notification() {
        throw new Error("boom");
      },
      async request() {
        throw new Error("Unexpected reverse request");
      },
      exit() {},
    },
  );
  try {
    await expect(notify.request("echo", {})).rejects.toThrow(
      "The bridge failed to handle a ZCode session/event notification: boom.",
    );
  } finally {
    await notify.close();
  }
});
it("defaults the frame limit to 256 MiB and bounds the operator override", () => {
  // A frame is joined into one string, so the override can never exceed
  // what the runtime can hold as a string.
  const ceiling = Math.floor(bufferConstants.MAX_STRING_LENGTH / (1024 * 1024));
  expect(maxFrameBytes({})).toBe(256 * 1024 * 1024);
  expect(maxFrameBytes({ [MAX_FRAME_ENV]: ` ${ceiling} ` })).toBe(
    ceiling * 1024 * 1024,
  );
  expect(maxFrameBytes({ [MAX_FRAME_ENV]: "8" })).toBe(8 * 1024 * 1024);
  for (const value of ["0", "7", "8.5", "many", String(ceiling + 1)])
    expect(() => maxFrameBytes({ [MAX_FRAME_ENV]: value })).toThrow(
      `${MAX_FRAME_ENV} must be a whole number from 8 to ${ceiling}; got "${value}".`,
    );
});
it("bounds a stalled request and does not reuse a process with an unknown outcome", async () => {
  const peer = client("hang");
  try {
    await expect(peer.request("mutate", {}, 80)).rejects.toThrow("timed out");
    await expect(peer.request("next", {})).rejects.toThrow("not running");
  } finally {
    await peer.close();
  }
});
it("lets a read-only status poll time out without killing the session", async () => {
  const peer = client("hang-poll");
  try {
    await expect(peer.request("poll", {}, 80, true)).rejects.toThrow(
      "timed out",
    );
    // The shared session survives: the next request still gets answered,
    // and a late reply to the dropped poll is ignored.
    expect(await peer.request("after", {})).toBe("Привет 🌍");
  } finally {
    await peer.close();
  }
});
it("delivers an async reverse-request denial as a reply and keeps serving", async () => {
  // The peer answers only after its reverse request got the denial reply;
  // an asynchronously rejecting callback must produce that reply instead of
  // escaping the stdout handler.
  const peer = client("reverse");
  try {
    expect(await peer.request("echo", {}, 2000)).toBe("ok");
  } finally {
    await peer.close();
  }
});
