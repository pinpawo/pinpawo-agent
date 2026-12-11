import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactEndpoint } from '../attachments/artifactDownload';

/** Startup-only channel. Neither the token nor the endpoint enters a transcript. */
export class EmbeddedArtifactAccess {
  private directory?: string;

  prepare(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    this.close();
    // Only the current instance of the launcher can choose the descriptor.
    const next = { ...env };
    delete next.PINPAWO_TUI_ARTIFACT_ENDPOINT_FILE;
    try {
      this.directory = mkdtempSync(join(tmpdir(), 'pinpawo-tui-access-'));
      next.PINPAWO_TUI_ARTIFACT_ENDPOINT_FILE = join(this.directory, 'endpoint.json');
    } catch {
      // Chat is still useful if temp storage cannot be prepared.
    }
    return next;
  }

  read(): ArtifactEndpoint | undefined {
    if (!this.directory) return;
    const file = join(this.directory, 'endpoint.json');
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 1024) return;
      const value = JSON.parse(readFileSync(file, 'utf8'));
      if (value?.version !== 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
        || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.token)) return;
      return { port: value.port, token: value.token };
    } catch {
      return;
    }
  }

  close() {
    const directory = this.directory;
    this.directory = undefined;
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}
