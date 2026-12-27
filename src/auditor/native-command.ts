import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeDisplayPath } from './readers.js';

/** Native executable lookup without a shell. Explicit paths are host-only inputs. */
export async function nativeExecutable(name: string, env: NodeJS.ProcessEnv, explicit?: string): Promise<string | undefined> {
  if (explicit) return explicit;
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, process.platform === 'win32' ? name + '.exe' : name);
    try { if ((await fs.stat(file)).isFile()) return file; } catch { /* Continue PATH lookup. */ }
  }
}

/** Bounded stdout/stderr. Callers control a shared deadline through the abort signal. */
export function runNativeCommand(executable: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
}): Promise<string | undefined> {
  if (options.signal.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const child = spawn(executable, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let errored = false;
    const read = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) { errored = true; child.kill(); }
      else if (stdout) chunks.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => read(chunk, true));
    child.stderr.on('data', (chunk: Buffer) => read(chunk, false));
    child.once('error', () => { errored = true; });
    child.once('close', code => resolve(code === 0 && !errored && !options.signal.aborted
      ? Buffer.concat(chunks).toString('utf8') : undefined));
  });
}

/** Identify the binary behind a native figure: different versions report different contexts. */
export async function cliInfo(executable: string, launcherArgs: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
}, homeDir: string | undefined): Promise<{ version: string; path: string } | undefined> {
  return describeCli(await runNativeCommand(executable, [...launcherArgs, '--version'], options), executable, homeDir);
}

export function describeCli(stdout: string | undefined, executable: string, homeDir: string | undefined): { version: string; path: string } | undefined {
  const version = /\d+\.\d+\.\d+[\w.-]*/.exec(stdout ?? '')?.[0];
  return version ? { version: version.slice(0, 40), path: sanitizeDisplayPath(executable, { homeDir: homeDir ?? os.homedir() }) } : undefined;
}
