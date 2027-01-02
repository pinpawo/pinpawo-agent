/**
 * Protocol-neutral loopback HTTP/WebSocket framing plus a Chat Host adapter.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { WebSocketServer } from 'ws';
import { ensureWireAuthToken } from './auth';
import {
  createHostWireHandlers,
  type ServerTransportHandlers,
} from './messageDispatcher';
import { attachWireWebSocketTransport } from '../serverWsTransport';
import type { ServerWireHandlers } from './framing';

export type ServerTransport = {
  port: number;
  close: () => void;
  closed: Promise<void>;
};

export type ServerTransportOptions = {
  authToken?: string;
  handleHttpRequest?: (req: IncomingMessage, res: ServerResponse) => void;
  closeHandlers?: () => void | Promise<void>;
};

export async function startWireTransport<TMessage extends object>(
  port: number,
  peerHandlers: ServerWireHandlers<TMessage>,
  options: ServerTransportOptions = {},
): Promise<ServerTransport> {
  const authToken = options.authToken ?? ensureWireAuthToken();
  const server = createServer(options.handleHttpRequest ?? ((_req, res) => {
    res.writeHead(404);
    res.end();
  }));
  let webSocketServer: WebSocketServer | null = null;

  try {
    await listen(server, port);
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('local server did not expose a TCP address');
    }
    webSocketServer = attachWireWebSocketTransport(server, peerHandlers, {
      authToken,
      port: address.port,
    });
    console.log(`[wire] listening on ws://127.0.0.1:${address.port}`);
    console.log('[wire] local HTTP/WS auth enabled');

    let requestClose!: () => void;
    let closeRequested = false;
    const closeSignal = new Promise<void>((resolve) => {
      requestClose = resolve;
    });
    const closed = closeSignal.then(async () => {
      const results = await Promise.allSettled([
        closeWebSocketServer(webSocketServer!),
        closeHttpServer(server),
      ]);
      try {
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') {
          throw failure.reason;
        }
      } finally {
        await options.closeHandlers?.();
      }
    });

    return {
      port: address.port,
      close: () => {
        if (closeRequested) return;
        closeRequested = true;
        requestClose();
      },
      closed,
    };
  } catch (error) {
    if (webSocketServer) {
      await closeWebSocketServer(webSocketServer).catch(() => undefined);
    }
    await closeHttpServer(server).catch(() => undefined);
    await options.closeHandlers?.();
    throw error;
  }
}

/** Chat/Agent Session adapter retained for the Host. */
export function startHostTransport(
  port: number,
  peerHandlers: ServerTransportHandlers,
  options: ServerTransportOptions = {},
): Promise<ServerTransport> {
  return startWireTransport(
    port,
    createHostWireHandlers(peerHandlers),
    options,
  );
}

async function listen(server: Server, port: number) {
  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error) => {
      server.off('listening', handleListening);
      reject(error);
    };
    const handleListening = () => {
      server.off('error', handleError);
      resolve();
    };
    server.once('error', handleError);
    server.once('listening', handleListening);
    server.listen(port, '127.0.0.1');
  });
}

async function closeWebSocketServer(server: WebSocketServer) {
  for (const client of server.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function closeHttpServer(server: Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (
        error
        && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
      ) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
