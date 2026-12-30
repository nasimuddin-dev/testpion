import type { Server } from '@modelcontextprotocol/server';

/**
 * What the tools of a server started and must not outlive its client (the Debugger's proxy with the computer's proxy
 * setting, a simulation's mocks): stopped when the connection closes, else the server's process never ends.
 */
export function stopsOnClose(): { onClose(stop: () => Promise<unknown>): void; watch(server: Server): Server } {
  const stops: Array<() => Promise<unknown>> = [];
  return {
    onClose: (stop) => void stops.push(stop),
    watch(server) {
      const before = server.onclose;
      server.onclose = () => {
        before?.();
        for (const stop of stops) void stop().catch(() => undefined);
      };
      return server;
    },
  };
}
