import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArtifactUri } from '@pinpawo/agent-contracts';

export type ArtifactEndpoint = { port: number; token: string };

const MAX_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_PREFIX = 'pinpawo-tui-download-';

export function resolveArtifactDownloadUrl(endpoint: ArtifactEndpoint, uri: string): URL {
  parseArtifactUri(uri);
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    throw new Error('Invalid local Host attachment port.');
  }
  const url = new URL(`http://127.0.0.1:${endpoint.port}/agent-session/artifacts`);
  url.searchParams.set('uri', uri);
  return url;
}

function filename(uri: string) {
  let name = decodeURIComponent(parseArtifactUri(uri).split('/').at(-1)!);
  if (process.platform === 'win32') {
    name = name.replace(/[<>:"|?*]/gu, '_').replace(/[. ]+$/gu, '');
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) name = `_${name}`;
  }
  return name || 'attachment';
}

function declaredDigest(raw: string | null) {
  if (!raw) return;
  const base64 = /^sha-256=:([A-Za-z0-9+/]{43}=):$/u.exec(raw)?.[1];
  if (!base64) throw new Error('Host returned an invalid attachment checksum.');
  return base64;
}

/** Resolve a stable reference only at user request, then save bytes on the client. */
export async function downloadArtifact(
  endpoint: ArtifactEndpoint,
  uri: string,
  options: { fetch?: (input: URL, init?: RequestInit) => Promise<Response>; signal?: AbortSignal } = {},
): Promise<string> {
  const fetcher = options.fetch ?? fetch;
  const signal = options.signal ?? AbortSignal.timeout(65_000);
  let response = await fetcher(resolveArtifactDownloadUrl(endpoint, uri), {
    headers: { Authorization: `Bearer ${endpoint.token}` }, redirect: 'manual', signal,
  });
  let hostDigest: string | undefined;
  let redirected = false;
  let targetDir: string | undefined;
  try {
    if (response.status === 302) {
      redirected = true;
      hostDigest = declaredDigest(response.headers.get('x-pinpawo-artifact-digest'));
      const location = new URL(response.headers.get('location') ?? '');
      if (location.protocol !== 'https:' || location.username || location.password) {
        throw new Error('Host returned an invalid attachment redirect.');
      }
      await response.body?.cancel();
      // The signed object URL is the storage credential; never forward the Host bearer token.
      response = await fetcher(location, { redirect: 'error', signal });
    }
    if (response.status === 404) throw new Error('Attachment not found.');
    if (response.status === 401 || response.status === 403) throw new Error('Attachment access was refused.');
    if (response.status !== 200 || !response.body) throw new Error(`Attachment download failed (HTTP ${response.status}).`);
    const digest = hostDigest ?? (!redirected
      ? declaredDigest(response.headers.get('content-digest')) : undefined);
    const length = response.headers.get('content-length');
    const expectedLength = length === null ? undefined : Number(length);
    if (expectedLength !== undefined
      && (!Number.isSafeInteger(expectedLength) || expectedLength < 0 || expectedLength > MAX_BYTES)) {
      throw new Error('Attachment exceeds the download limit or has an invalid size.');
    }
    targetDir = await mkdtemp(join(tmpdir(), DOWNLOAD_PREFIX));
    const path = join(targetDir, filename(uri));
    const hash = createHash('sha256');
    let size = 0;
    const verifier = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_BYTES) { callback(new Error('Attachment exceeds the 100 MiB download limit.')); return; }
      hash.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(
      Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>),
      verifier, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal },
    );
    if ((expectedLength !== undefined && size !== expectedLength) || (digest && hash.digest('base64') !== digest)) {
      throw new Error('Attachment bytes did not match the published snapshot.');
    }
    return path;
  } catch (error) {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
    if (targetDir) await rm(targetDir, { recursive: true, force: true });
    throw error;
  }
}

/** Reveal only our own downloaded file; never execute the attachment. */
export async function revealDownloadedArtifact(path: string) {
  if (!isAbsolute(path) || !((await lstat(path)).isFile())) throw new Error('Download is not an ordinary local file.');
  const file = await realpath(path);
  const below = relative(await realpath(tmpdir()), file);
  const components = below.split(sep);
  if (isAbsolute(below) || components.length !== 2 || !components[0]?.startsWith(DOWNLOAD_PREFIX)) {
    throw new Error('File is outside the client attachment directory.');
  }
  const [command, args] = process.platform === 'darwin' ? ['open', ['-R', file]] as const
    : process.platform === 'win32' ? ['explorer.exe', ['/select,', file]] as const
    : ['xdg-open', [dirname(file)]] as const;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: 'ignore', shell: false, windowsHide: true });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0 || process.platform === 'win32' && code === 1) resolve();
      else reject(new Error('File manager could not be opened.'));
    });
  });
}
