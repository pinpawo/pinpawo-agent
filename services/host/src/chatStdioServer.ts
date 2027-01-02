/** Chat handler composition for the shared host stdio adapter. */
import { createChatHostHandlers } from './serverHandlers';
import {
  attachHostStdioTransport,
  type ServerStdioTransportOptions,
} from './wire/stdioTransport';
import { createChatHostDepsStore, type ServerDeps } from './serverTypes';

export function startLocalStdioServer(
  deps: ServerDeps,
  options: ServerStdioTransportOptions = {},
) {
  const handlers = createChatHostHandlers(createChatHostDepsStore(deps));
  const transport = attachHostStdioTransport(handlers.peerHandlers, options);
  let closing: Promise<void> | undefined;
  const closeHandlers = () => closing ??= handlers.close();
  return {
    ...transport,
    // Shutdown aborts work resumed after review. EOF only disconnects the peer.
    close: () => {
      void closeHandlers();
      transport.close();
    },
    closed: transport.closed.finally(closeHandlers),
  };
}
