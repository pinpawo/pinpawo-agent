import { createServer } from 'node:http';
import { writeFile, rm } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createWireAuthToken, isAllowedWireOrigin, isAuthorizedWireRequest } from '../wire/auth';
import { serveArtifactHttp, type ArtifactReader } from './http';

/** Local artifact HTTP access, provisioned only for the TUI that launched this Host. */
export async function startEmbeddedArtifactAccess(
  descriptorPath: string,
  store: ArtifactReader,
) {
  if (!isAbsolute(descriptorPath)) throw new Error('Invalid artifact endpoint descriptor path.');
  const token = createWireAuthToken();
  const server = createServer((request, response) => {
    if (!isAllowedWireOrigin(request, request.socket.localPort ?? 0)
      || !isAuthorizedWireRequest(request, token)) {
      response.writeHead(401, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    if (request.url?.split('?')[0] !== '/agent-session/artifacts') {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    void serveArtifactHttp(request, response, store).catch(() => {
      if (response.headersSent) response.destroy();
      else { response.writeHead(500, { 'Cache-Control': 'no-store' }); response.end(); }
    });
  });
  let descriptorCreated = false;
  const close = async () => {
    if (server.listening) {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    if (descriptorCreated) {
      descriptorCreated = false;
      await rm(descriptorPath, { force: true }).catch(() => undefined);
    }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Artifact endpoint has no loopback port.');
    await writeFile(descriptorPath, JSON.stringify({ version: 1, port: address.port, token }),
      { flag: 'wx', mode: 0o600 });
    descriptorCreated = true;
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
