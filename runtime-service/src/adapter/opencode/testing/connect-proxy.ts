// SPDX-License-Identifier: Apache-2.0
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * How the proxy answers one CONNECT. `pass` tunnels to the target; `stall` confirms the tunnel and then forwards
 * nothing, so the client's TLS handshake never completes (a stalled proxy or upstream path).
 */
export type TunnelFault = "pass" | "stall";

/**
 * Loopback HTTP CONNECT proxy that tunnels every request to `targetPort`, whatever host it names, and applies
 * the queued faults to the next tunnels in order. Fixture only.
 */
export async function faultProxy(targetPort: number) {
  const faults: TunnelFault[] = [];
  const tunnels: TunnelFault[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", onData);
      if (!head.subarray(0, end).toString("latin1").startsWith("CONNECT ")) {
        client.end("HTTP/1.1 405 Method Not Allowed\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const fault = faults.shift() ?? "pass";
      tunnels.push(fault);
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (fault === "stall") return;
      const upstream = connect(targetPort, "127.0.0.1");
      sockets.add(upstream);
      upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
      upstream.on("error", () => upstream.destroy());
      client.on("close", () => upstream.destroy());
      const early = head.subarray(end + 4);
      if (early.length) upstream.write(early);
      client.pipe(upstream);
      upstream.pipe(client);
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Faults for the next tunnels, in order; later tunnels pass. */
    inject(...next: TunnelFault[]) { faults.push(...next); },
    /** The fault applied to each tunnel opened so far. */
    tunnels,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
