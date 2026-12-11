import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentClientMessage, AgentServerMessage } from '@pinpawo/agent-session';
import { isArtifactLink } from './artifactLinks';

type Timer = ReturnType<typeof setTimeout>;

export class ArtifactDownloadCoordinator {
  private pending?: {
    requestId: string;
    resolve: (path: string) => void;
    reject: (error: Error) => void;
    timer: Timer;
  };

  constructor(private readonly send: (message: AgentClientMessage) => boolean) {}

  download(uri: string): Promise<string> {
    if (!isArtifactLink(uri)) return Promise.reject(new Error('Invalid artifact reference.'));
    if (this.pending) return Promise.reject(new Error('Wait for the current attachment download.'));
    const requestId = crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.cancel('Attachment download timed out.'), 65_000);
      this.pending = { requestId, timer, resolve, reject };
      if (!this.send({ type: 'artifact.download', requestId, uri })) this.cancel('Host is not connected.');
    });
  }

  handle(message: AgentServerMessage): boolean {
    if (message.type === 'artifact.download.result' || message.type === 'artifact.download.error') {
      if (message.requestId !== this.pending?.requestId) return true;
      if (message.type === 'artifact.download.error') this.cancel(message.message);
      else this.take()?.resolve(message.path);
      return true;
    }
    if (message.type === 'event' && message.event.type === 'error'
      && message.event.requestId === this.pending?.requestId) {
      this.cancel('This Host could not handle the attachment request.');
      return true;
    }
    return false;
  }

  cancel(message: string) {
    this.take()?.reject(new Error(message));
  }

  private take() {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) clearTimeout(pending.timer);
    return pending;
  }
}

/** Reveal the downloaded file without executing it or passing its URI to a browser. */
export async function revealDownloadedArtifact(path: string) {
  if (!isAbsolute(path) || !((await lstat(path)).isFile())) throw new Error('Host did not return an ordinary downloaded file.');
  const file = await realpath(path);
  const root = await realpath(join(tmpdir(), 'pinpawo-artifacts'));
  const below = relative(root, file);
  if (!below || below === '..' || below.startsWith('..' + sep) || isAbsolute(below)) {
    throw new Error('Host returned a file outside the attachment download directory.');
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
