// Runs the helper app, the only process that talks to Mail. One process per command: JSON in, JSON out.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Helper {
  run(command: string, args?: unknown[]): Promise<unknown>;
}

/** Codes come from the helper (helper/main.swift) plus HELPER_MISSING, HELPER_FAILED and TIMEOUT from here. */
export class HelperError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const APP_NAME = 'Mail Reader MCP Helper.app';
const EXECUTABLE = join('Contents', 'MacOS', 'mail-reader-helper');
const MAX_OUTPUT_BYTES = 200 * 1024 * 1024;

/** The executable inside the helper app: MAIL_READER_HELPER (path to the .app) or helper/build next to this code. */
export function helperExecutable(configured: string | undefined): string {
  const app = configured ?? join(dirname(dirname(fileURLToPath(import.meta.url))), 'helper', 'build', APP_NAME);
  return join(app, EXECUTABLE);
}

export class AppHelper implements Helper {
  executable: string;
  timeoutMs: number;

  constructor(executable: string, timeoutMs = 330_000) {
    this.executable = executable;
    this.timeoutMs = timeoutMs;
  }

  run(command: string, args: unknown[] = []): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!existsSync(this.executable)) return reject(new HelperError('HELPER_MISSING'));
      // The helper starts itself a second time (see helper/main.swift). Both run in one new process group, so a
      // timeout can stop both and leaves no process behind that still talks to Mail.
      const child = spawn(this.executable, [command], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
      const chunks: Buffer[] = [];
      let size = 0;
      let failed: HelperError | null = null;
      const stop = (e: HelperError): void => {
        failed ??= e;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      const timer = setTimeout(() => stop(new HelperError('TIMEOUT')), this.timeoutMs);
      child.stdout.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_OUTPUT_BYTES) stop(new HelperError('HELPER_FAILED'));
        else chunks.push(c);
      });
      child.on('error', () => stop(new HelperError('HELPER_FAILED')));
      child.on('close', () => {
        clearTimeout(timer);
        if (failed) return reject(failed);
        try {
          const out = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: boolean; result?: unknown; code?: string };
          if (out.ok === true) resolve(out.result);
          else reject(new HelperError(typeof out.code === 'string' ? out.code : 'HELPER_FAILED'));
        } catch {
          reject(new HelperError('HELPER_FAILED'));
        }
      });
      child.stdin.on('error', () => { /* the helper answered without reading: the close handler reports */ });
      child.stdin.end(JSON.stringify({ args }));
    });
  }
}
