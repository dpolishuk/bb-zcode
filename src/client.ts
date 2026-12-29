import { StringDecoder } from "node:string_decoder";
import { constants as bufferConstants } from "node:buffer";
import type { ChildProcess } from "node:child_process";
import {
  experimental_spawnPortableProcess,
  experimental_killPortableProcess,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import type { LaunchSpec } from "./launch.js";

// Snapshot replies (`session/resume`, `session/setMode`, `session/read`)
// carry the whole native message history, so a frame grows with its thread
// and has no small safe bound: a one-day thread reached 8.5 MiB and every
// snapshot reply then killed its session under the former 8 MiB limit. The
// reader therefore buffers chunks without recopying them and stops only at
// a large explicit ceiling, below the platform's string limit.
const MIB = 1024 * 1024;
const DEFAULT_MAX_FRAME_MIB = 256;
// A frame is joined into one string before parsing, so it can never exceed
// what the runtime can hold as a string.
const MAX_STRING_MIB = Math.floor(bufferConstants.MAX_STRING_LENGTH / MIB);
export const MAX_FRAME_ENV = "BB_ZCODE_MAX_FRAME_MIB";

/** Frame ceiling in bytes: the default, or an operator override up to the string limit. */
export function maxFrameBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[MAX_FRAME_ENV]?.trim();
  if (!raw) return DEFAULT_MAX_FRAME_MIB * MIB;
  const mib = Number(raw);
  if (!Number.isInteger(mib) || mib < 8 || mib > MAX_STRING_MIB)
    throw new Error(
      `${MAX_FRAME_ENV} must be a whole number from 8 to ${MAX_STRING_MIB}; got "${raw}".`,
    );
  return mib * MIB;
}
const mibOf = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

const frameSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number(), message: z.string() })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type Frame = z.infer<typeof frameSchema>;
export class ProtocolError extends Error {
  constructor(
    message: string,
    readonly code = -32000,
  ) {
    super(message);
  }
}
export interface ZCodeConnection {
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    readOnly?: boolean,
  ): Promise<unknown>;
  close(): Promise<void>;
}
export interface ClientCallbacks {
  notification(frame: Frame): void;
  request(method: string, params: unknown): Promise<unknown>;
  exit(error: Error): void;
}

// ZCode frames deliberately have no `jsonrpc` field. bb's frames do.
export class ZCodeClient implements ZCodeConnection {
  private child: ChildProcess;
  private pending = new Map<
    string | number,
    {
      method: string;
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 0;
  // Decoded pieces of the frame still being received. They are joined once,
  // when its newline arrives: appending to one growing string would recopy
  // the whole frame for every 64 KiB chunk.
  private chunks: string[] = [];
  private bufferedBytes = 0;
  private decoder = new StringDecoder("utf8");
  private dead = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private readonly maxFrameBytes: number;

  constructor(
    launch: LaunchSpec,
    cwd: string,
    private callbacks: ClientCallbacks,
    _threadId: string | null = null,
  ) {
    this.maxFrameBytes = maxFrameBytes(launch.env);
    this.child = experimental_spawnPortableProcess({
      ...launch,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    // Reverse RPC replies can contain short-lived account credentials. Never
    // attach bb's raw child-I/O recorder to this transport.
    this.child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    this.child.stderr!.on("data", () => {
      /* drain diagnostics; never forward credentials or unbounded logs */
    });
    this.child.stdin!.on("error", () =>
      this.fail(new Error("ZCode stdin closed.")),
    );
    this.child.on("error", (error) =>
      this.fail(new Error(`Cannot launch ZCode: ${error.message}`)),
    );
    this.child.on("exit", (code, signal) =>
      this.fail(
        new Error(
          `ZCode exited (${signal ?? code ?? "unknown"}). Check the executable and provider configuration.`,
        ),
      ),
    );
  }

  private send(frame: Frame) {
    if (this.dead || !this.child.stdin?.writable)
      throw new Error("ZCode is not running.");
    this.child.stdin.write(JSON.stringify(frame) + "\n");
  }

  request(
    method: string,
    params: unknown,
    timeoutMs = 30_000,
    readOnly = false,
  ): Promise<unknown> {
    if (this.dead || this.closing)
      return Promise.reject(new Error("ZCode is not running."));
    const id = `bb-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`ZCode timed out: ${method}`);
        reject(error);
        // The outcome of a mutating request is unknown; do not reuse the
        // process. A read-only poll (journal/status reads) is idempotent and
        // a late reply is dropped, so its timeout must not kill the shared
        // session.
        if (!readOnly) {
          this.fail(error);
          void this.close();
        }
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private receive(chunk: Buffer) {
    if (this.dead) return;
    let text = this.decoder.write(chunk);
    for (;;) {
      const newline = text.indexOf("\n");
      if (newline < 0) break;
      if (!this.consume(text.slice(0, newline))) return;
      text = text.slice(newline + 1);
    }
    if (!text) return;
    this.bufferedBytes += Buffer.byteLength(text);
    if (this.bufferedBytes > this.maxFrameBytes)
      return this.protocolFailure(this.oversized());
    this.chunks.push(text);
  }

  /** Handles one complete frame; returns false once the connection is dead. */
  private consume(piece: string): boolean {
    const bytes = this.bufferedBytes + Buffer.byteLength(piece);
    const head = this.chunks;
    this.chunks = [];
    this.bufferedBytes = 0;
    // Checked before the join: a frame past the limit is never materialized.
    if (bytes > this.maxFrameBytes) {
      this.protocolFailure(this.oversized(bytes));
      return false;
    }
    const line = head.length === 0 ? piece : head.concat(piece).join("");
    const trimmed = line.trim();
    if (!trimmed) return !this.dead;
    let frame: Frame;
    try {
      frame = frameSchema.parse(JSON.parse(trimmed));
    } catch (error) {
      this.protocolFailure(
        new Error(
          error instanceof SyntaxError
            ? "ZCode sent a malformed protocol frame (invalid JSON)."
            : "ZCode sent an invalid protocol frame (unexpected shape).",
        ),
      );
      return false;
    }
    if (frame.method) {
      if (frame.id !== undefined) {
        void this.callbacks
          .request(frame.method, frame.params)
          .then(
            (result) => {
              if (!this.dead && !this.closing)
                this.send({ id: frame.id, result });
            },
            (error) => {
              if (!this.dead && !this.closing)
                this.send({
                  id: frame.id,
                  error: {
                    code: error instanceof ProtocolError ? error.code : -32603,
                    message:
                      error instanceof Error
                        ? error.message
                        : "Host request failed",
                  },
                });
            },
          )
          .catch(() =>
            this.fail(new Error("Cannot answer ZCode host request.")),
          );
      } else {
        try {
          this.callbacks.notification(frame);
        } catch (error) {
          this.protocolFailure(
            new Error(
              `The bridge failed to handle a ZCode ${frame.method} notification: ${error instanceof Error ? error.message : String(error)}.`,
            ),
          );
          return false;
        }
      }
    } else if (frame.id !== undefined) {
      const pending = this.pending.get(frame.id);
      if (!pending) return !this.dead;
      clearTimeout(pending.timer);
      this.pending.delete(frame.id);
      if (frame.error)
        pending.reject(
          new ProtocolError(frame.error.message, frame.error.code),
        );
      else pending.resolve(frame.result);
    } else {
      this.protocolFailure(
        new Error("ZCode sent a protocol frame without a method or an id."),
      );
      return false;
    }
    return !this.dead;
  }

  private oversized(seen = this.bufferedBytes): Error {
    const methods = [
      ...new Set([...this.pending.values()].map((p) => p.method)),
    ];
    const arrival =
      methods.length === 0
        ? "arrived as an unsolicited frame"
        : methods.length === 1
          ? `arrived while waiting for ${methods[0]}`
          : `arrived while waiting for ${methods.length} requests (${methods.slice(0, 3).join(", ")}${methods.length > 3 ? ", …" : ""})`;
    return new Error(
      `ZCode protocol frame exceeded the ${(this.maxFrameBytes / MIB).toFixed(0)} MiB bridge limit (${arrival}; at least ${mibOf(seen)} received). Raise ${MAX_FRAME_ENV} (up to ${MAX_STRING_MIB}) or continue in a new thread.`,
    );
  }

  private protocolFailure(error: Error) {
    this.fail(error);
    void this.close();
  }
  private fail(error: Error) {
    if (this.dead) return;
    this.dead = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closing) {
      this.callbacks.exit(error);
      void this.close();
    }
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.closeProcess());
  }
  private async closeProcess() {
    this.closing = true;
    this.fail(new Error("ZCode connection closed."));
    this.child.stdin?.end();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1800);
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    // Also clean up descendants which outlive the stdio server.
    try {
      if (process.platform !== "win32" && this.child.pid)
        process.kill(-this.child.pid, "SIGKILL");
      else experimental_killPortableProcess(this.child, "SIGKILL");
    } catch {
      /* already exited */
    }
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }
}
