import { createInterface } from "node:readline";
const mode = process.argv[2];
const input = createInterface({ input: process.stdin });
// Reverse mode: immediately ask the host something; the host's own request
// is answered only after the reverse request received a reply (the denial).
let reverseAnswered = false;
let pendingHost = null;
let largeSent = false;
if (mode === "reverse")
  process.stdout.write(
    JSON.stringify({ id: "peer-1", method: "host/ping" }) + "\n",
  );
const flushReverse = () => {
  if (reverseAnswered && pendingHost) {
    const { id } = pendingHost;
    pendingHost = null;
    process.stdout.write(JSON.stringify({ id, result: "ok" }) + "\n");
  }
};
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (mode === "reverse") {
    if (request.id === "peer-1") reverseAnswered = true;
    else if (request.method) pendingHost = request;
    flushReverse();
    return;
  }
  if (mode === "hang") return;
  if (mode === "hang-poll" && request.method === "poll") return;
  if (mode === "malformed") {
    process.stdout.write("not-json\n");
    return;
  }
  if (mode === "oversized") {
    process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));
    return;
  }
  if (mode === "large" && !largeSent) {
    // One valid reply far past the former 8 MiB limit, streamed in pipe-sized
    // pieces so the reader assembles it from many chunks; later requests
    // get the ordinary echo so the test can check the reader keeps serving.
    largeSent = true;
    let left = Number(process.argv[3] ?? 48) * 1024 * 1024;
    const piece = "x".repeat(64 * 1024);
    process.stdout.write(`{"id":${JSON.stringify(request.id)},"result":"`);
    const pump = () => {
      while (left > 0) {
        const size = Math.min(left, piece.length);
        const accepted = process.stdout.write(piece.slice(0, size));
        left -= size;
        if (!accepted) {
          process.stdout.once("drain", pump);
          return;
        }
      }
      process.stdout.write('"}\n');
    };
    pump();
    return;
  }
  if (mode === "notify") {
    process.stdout.write(
      JSON.stringify({ method: "session/event", params: {} }) + "\n",
    );
    return;
  }
  if (mode === "die") {
    process.exit(2);
  }
  const bytes = Buffer.from(
    JSON.stringify({ id: request.id, result: "Привет 🌍" }) + "\n",
  );
  const split = bytes.indexOf(Buffer.from("🌍")) + 2;
  process.stdout.write(bytes.subarray(0, split));
  setTimeout(() => process.stdout.write(bytes.subarray(split)), 5);
});
input.on("close", () => {
  process.stdin.destroy();
});
