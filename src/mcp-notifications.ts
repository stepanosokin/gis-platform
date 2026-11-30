import type { AuthInfo, ServerEvent } from '@modelcontextprotocol/server';
import { confirmedRuntimeSettings, toolRegistryFingerprint, type RuntimeSettings } from './mcp-runtime.js';

export interface ToolAudience {
  settings: RuntimeSettings;
  authInfo?: AuthInfo;
  authorization: string | null;
}

export function toolChanges(authorize: (settings: RuntimeSettings, authorization: string, signal: AbortSignal) => Promise<AuthInfo>) {
  type Listener = { revision?: string; origin: string; authorization: string | null; fingerprint: string;
    emit: (event: ServerEvent) => void };
  const listeners = new Set<Listener>();
  let polling = false;

  async function poll() {
    if (polling || listeners.size === 0) return;
    polling = true;
    try {
      const settings = await confirmedRuntimeSettings();
      if (!settings) return;
      const permissions = new Map<string, Promise<AuthInfo>>();
      await Promise.all([...listeners].map(async (listener) => {
        if (listener.revision === settings.revision || listener.origin !== settings.origin) return;
        try {
          let identity: AuthInfo | undefined;
          if (listener.authorization) {
            const key = listener.authorization;
            if (!permissions.has(key)) permissions.set(key, authorize(settings, key, AbortSignal.timeout(3000)));
            identity = await permissions.get(key);
          }
          const fingerprint = toolRegistryFingerprint(settings, identity);
          if (!listeners.has(listener)) return;
          listener.revision = settings.revision;
          if (listener.fingerprint === fingerprint) return;
          listener.fingerprint = fingerprint;
          listener.emit({ kind: 'tools_list_changed' });
        } catch {
          // Access can be restarting. No event is sent without validating the subscriber's token.
        }
      }));
    } catch {
      // A deployment may replace the runtime files while a snapshot is being read.
    } finally {
      polling = false;
    }
  }

  setInterval(() => { void poll(); }, 300).unref();

  return {
    subscribe(audience: ToolAudience, emit: (event: ServerEvent) => void) {
      const { settings, authorization, authInfo } = audience;
      const listener = { revision: settings.revision, origin: settings.origin, authorization,
        fingerprint: toolRegistryFingerprint(settings, authInfo), emit };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function limitToolStreams(limit: number) {
  let count = 0;
  return async (signal: AbortSignal, send: () => Response | Promise<Response>) => {
    if (count >= limit) return new Response(null, { status: 429 });
    count++;
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      count--;
      signal.removeEventListener('abort', release);
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      const response = await send();
      if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
        release();
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) { release(); controller.close(); }
            else controller.enqueue(chunk.value);
          } catch (error) {
            release();
            controller.error(error);
          }
        },
        cancel(reason) { release(); return reader.cancel(reason); },
      });
      if (signal.aborted) {
        release();
        await reader.cancel().catch(() => {});
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      release();
      throw error;
    }
  };
}

export function legacyToolChangeStream(subscribe: (emit: (event: ServerEvent) => void) => () => void, signal: AbortSignal) {
  const encoder = new TextEncoder();
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (message: string) => { controller.enqueue(encoder.encode(message)); };
      send(': subscribed\n\n');
      const unsubscribe = subscribe(() => send('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'));
      const heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) send(': keep-alive\n\n');
      }, 15_000);
      const abort = () => { close(); controller.close(); };
      close = () => { clearInterval(heartbeat); unsubscribe(); signal.removeEventListener('abort', abort); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    cancel() { close(); },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
}
