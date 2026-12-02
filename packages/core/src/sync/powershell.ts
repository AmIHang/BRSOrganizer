import { execFile } from 'node:child_process';

const TIMEOUT_MS = 90_000;

/**
 * Runs a PowerShell script (Windows only) and returns its stdout.
 * Parameters go in as environment variables, never interpolated into the script text.
 * `what` names the thing being read, for error messages (must not contain secrets).
 */
export function runPowerShell(
  script: string,
  env: Record<string, string>,
  what: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error(`${what}: only available on Windows`));
      return;
    }
    const prelude = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
`;
    const encoded = Buffer.from(prelude + script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        env: { ...process.env, ...env },
        timeout: TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const text = clixmlErrors(stderr) ?? (stderr || error.message);
          const detail = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
          reject(new Error(`${what} could not be read: ${detail.trim()}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/**
 * With redirected output PowerShell writes errors as CLIXML ("#< CLIXML" plus XML); returns the
 * text of its error records, or null for plain stderr.
 */
export function clixmlErrors(stderr: string): string | null {
  if (!stderr.startsWith('#< CLIXML')) return null;
  const parts = [...stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) =>
    m[1]!
      .replace(/_x([0-9A-F]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&'),
  );
  return parts.length ? parts.join('') : null;
}

/** ConvertTo-Json turns single-element arrays into objects and empty ones into nothing. */
export const asArray = <T>(v: T | T[] | null | undefined): T[] =>
  v == null ? [] : ([] as T[]).concat(v);
