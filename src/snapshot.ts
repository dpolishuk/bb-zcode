import { ProtocolError, type ZCodeConnection } from "./client.js";

// `session/resume`, `session/setMode` and `session/read` answer with the full
// session snapshot, whose `messages` carry the whole native history: a long
// thread makes every one of them an 8 MiB+ frame. The bridge reads only
// `session`, `settings` and `projection` from a snapshot, so it asks for a
// bounded one (`messageLimit: 1`, the smallest value the CLI honours).
//
// CLI 0.18.4 accepts the key on `session/read` only; on `session/resume` and
// `session/setMode` it rejects the request as invalid params before any
// handler runs. The bounded request is therefore tried first, per request
// kind, and a native rejection falls back to the plain request, whose outcome
// is authoritative. The fallback keeps stricter CLIs working and picks the
// bounded form up by itself once a CLI starts accepting the key.
type Kind = "session/resume" | "session/setMode" | "session/read";
const rejectedKinds = new WeakMap<ZCodeConnection, Set<Kind>>();

async function snapshotRequest(
  client: ZCodeConnection,
  kind: Kind,
  params: Record<string, unknown>,
  timeoutMs?: number,
  readOnly?: boolean,
): Promise<unknown> {
  // Resume and setMode keep their argument-free call shape.
  const send = (fields: Record<string, unknown>) =>
    timeoutMs === undefined && readOnly === undefined
      ? client.request(kind, fields)
      : client.request(kind, fields, timeoutMs, readOnly);
  if (!rejectedKinds.get(client)?.has(kind)) {
    try {
      return await send({ ...params, messageLimit: 1 });
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      const rejected = rejectedKinds.get(client) ?? new Set<Kind>();
      rejected.add(kind);
      rejectedKinds.set(client, rejected);
    }
  }
  return send(params);
}

/** `session/read`: the snapshot of a live session. */
export function readSessionSnapshot(
  client: ZCodeConnection,
  sessionId: string,
  timeoutMs?: number,
  readOnly?: boolean,
): Promise<unknown> {
  return snapshotRequest(
    client,
    "session/read",
    { sessionId },
    timeoutMs,
    readOnly,
  );
}

/** `session/setMode`: its reply is a snapshot the bridge does not read. */
export function setSessionMode(
  client: ZCodeConnection,
  sessionId: string,
  mode: string,
): Promise<unknown> {
  return snapshotRequest(client, "session/setMode", { sessionId, mode });
}

/** `session/resume`: the reply is the snapshot a resumed session starts from. */
export function resumeSession(
  client: ZCodeConnection,
  params: Record<string, unknown>,
): Promise<unknown> {
  return snapshotRequest(client, "session/resume", params);
}
