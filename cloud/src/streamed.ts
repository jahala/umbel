// ---------------------------------------------------------------------------
// A route whose work can outlast the edge's patience
// ---------------------------------------------------------------------------
//
// The edge cancels a request whose answer has sent nothing for about 60 s
// (measured on workers.dev, 2026-12-03: outcome "canceled" at 60.0 s, with
// the status already sent), and a wait round or a cold start can take that
// long. So the answer starts at once, status 200, sends one space while the
// work runs, then its result as JSON, or {"error": ...}. JSON allows leading
// whitespace, so a client parses the body as it is.

export const HEARTBEAT_MS = 15_000;

export function streamed(work: () => Promise<unknown>, heartbeatMs = HEARTBEAT_MS): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const beat = setInterval(() => {
    writer.write(encoder.encode(' ')).catch(() => clearInterval(beat));
  }, heartbeatMs);
  const finish = async (): Promise<void> => {
    let body: unknown;
    try {
      body = await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`route failed: ${message}`);
      body = { error: message };
    } finally {
      clearInterval(beat);
    }
    try {
      await writer.write(encoder.encode(JSON.stringify(body)));
      await writer.close();
    } catch {
      // The client went away; the work is done either way.
    }
  };
  void finish();
  return new Response(readable, { headers: { 'content-type': 'application/json' } });
}
