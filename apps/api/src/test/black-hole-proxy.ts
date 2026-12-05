import net from 'node:net';

/**
 * A TCP proxy in front of Postgres for the timeout tests. While open it forwards bytes both ways;
 * after `blackHole()` it keeps every socket open but drops every byte, like a host that stops
 * answering (packets dropped, no RST, no FIN). New connections are accepted and never answered.
 */
export interface BlackHoleProxy {
  /** `databaseUrl` with its host and port replaced by the proxy's. */
  url: string;
  blackHole(): void;
  /** Forward again. Sockets that lost bytes stay broken; new connections work. */
  restore(): void;
  close(): Promise<void>;
}

export async function startBlackHoleProxy(databaseUrl: string): Promise<BlackHoleProxy> {
  const target = new URL(databaseUrl);
  const upstreamHost = target.hostname === 'localhost' ? '127.0.0.1' : target.hostname;
  const upstreamPort = Number(target.port || 5432);

  let dropping = false;
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // A socket reset by the far end must not fail the test run.
    socket.on('error', () => {});
  };

  const server = net.createServer((client) => {
    track(client);
    const upstream = net.connect(upstreamPort, upstreamHost);
    track(upstream);
    // A connection opened during the black hole never forwards, even after restore().
    const deadOnArrival = dropping;
    let broken = deadOnArrival;

    client.on('data', (chunk) => {
      if (dropping) broken = true;
      if (!broken) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (dropping) broken = true;
      if (!broken) client.write(chunk);
    });
    // Closing one side closes the other only while forwarding: a black hole sends no FIN.
    client.on('close', () => {
      if (!dropping) upstream.destroy();
    });
    upstream.on('close', () => {
      if (!dropping) client.destroy();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;

  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String(port);

  return {
    url: url.toString(),
    blackHole() {
      dropping = true;
    },
    restore() {
      dropping = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
