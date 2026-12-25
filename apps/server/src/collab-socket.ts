/**
 * Limits on a live-editing WebSocket before anyone has signed in on it.
 *
 * `/collab` is open to the internet and Hocuspocus does the sign-in INSIDE the socket: until
 * then it queues whatever arrives. Left alone, a stranger can hold sockets open and fill the
 * process's memory, and one malformed frame raises an unhandled "error" event that ends the
 * process. So: every socket has an error handler, and a socket on which no document has been
 * opened is limited in bytes, in number per client address, and in how long it may sit quiet.
 * Once a document is open on it, none of these limits apply.
 */
export const COLLAB_LIMITS = {
  /** The largest single message (a whole large note's history fits many times over). */
  maxMessageBytes: 32 * 1024 * 1024,
  /** What one socket may send before a document is open on it (offline edits come early). */
  preAuthBytes: 16 * 1024 * 1024,
  /** The same, for all such sockets together. */
  preAuthBytesTotal: 128 * 1024 * 1024,
  preAuthSocketsPerClient: 64,
  /** A socket with no open document that sends nothing for this long is closed; the client reconnects. */
  preAuthIdleMs: 2 * 60_000,
};

export interface GuardedSocket {
  on(event: string, listener: (...args: any[]) => void): unknown;
  terminate(): void;
}

let pendingBytes = 0;
const pendingSockets = new Map<string, number>();

/** Null when the socket was refused (already terminated); else `accept` per message: false = dropped, socket closed. */
export function guardCollabSocket(
  ws: GuardedSocket,
  opts: { client: string; established: () => boolean; limits?: typeof COLLAB_LIMITS },
): { accept(bytes: number): boolean } | null {
  const limits = opts.limits ?? COLLAB_LIMITS;
  // First: without a listener, a protocol error on this socket ends the whole process.
  ws.on("error", () => ws.terminate());
  const held = pendingSockets.get(opts.client) ?? 0;
  if (held >= limits.preAuthSocketsPerClient) {
    ws.terminate();
    return null;
  }
  pendingSockets.set(opts.client, held + 1);

  let bytes = 0;
  let pending = true;
  let lastMessageAt = Date.now();
  const release = (): void => {
    pendingBytes -= bytes;
    bytes = 0;
    if (!pending) return;
    pending = false;
    const left = (pendingSockets.get(opts.client) ?? 1) - 1;
    if (left > 0) pendingSockets.set(opts.client, left);
    else pendingSockets.delete(opts.client);
  };
  const idle = setInterval(() => {
    if (opts.established()) release();
    else if (Date.now() - lastMessageAt >= limits.preAuthIdleMs) ws.terminate();
  }, limits.preAuthIdleMs);
  idle.unref?.();
  ws.on("close", () => {
    clearInterval(idle);
    release();
  });

  return {
    accept(size) {
      lastMessageAt = Date.now();
      if (opts.established()) {
        release();
        return true;
      }
      bytes += size;
      pendingBytes += size;
      if (bytes <= limits.preAuthBytes && pendingBytes <= limits.preAuthBytesTotal) return true;
      ws.terminate();
      return false;
    },
  };
}
