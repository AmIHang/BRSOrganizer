import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { dataDir } from '../paths.js';
import { runPowerShell } from './powershell.js';

const TIMEOUT_MS = 90_000;

const run = (file: string, args: string[]) =>
  new Promise<{ code: number; stderr: string }>((resolve) =>
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (error, _stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) || 1 : 0, stderr: String(stderr) }),
    ),
  );

let elevated: Promise<boolean> | null = null;
/** Is this process elevated (administrator)? `net session` needs admin rights. */
export const isElevated = () =>
  (elevated ??= process.platform === 'win32'
    ? run('net.exe', ['session']).then((r) => r.code === 0)
    : Promise.resolve(false));

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** On demand only, as the logged-in user without elevation, no window. */
export function taskXml(user: string, wrapper: string): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>BRSOrganizer: Outlook ohne Administratorrechte lesen</Description></RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author"><Exec><Command>conhost.exe</Command><Arguments>--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${xmlEscape(wrapper)}"</Arguments></Exec></Actions>
</Task>
`;
}

/** Reads the parameters, runs the script, leaves its output or error and then `done`. */
const WRAPPER = String.raw`
$dir = $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding($false)
try {
  $vars = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $dir 'env.json') | ConvertFrom-Json
  foreach ($p in $vars.PSObject.Properties) { Set-Item -LiteralPath "env:$($p.Name)" -Value $p.Value }
  $out = & (Join-Path $dir 'script.ps1') | Out-String
  [IO.File]::WriteAllText((Join-Path $dir 'out.txt'), $out, $utf8)
} catch {
  [IO.File]::WriteAllText((Join-Path $dir 'error.txt'), [string]$_.Exception.Message, $utf8)
}
[IO.File]::WriteAllText((Join-Path $dir 'done'), '', $utf8)
`;

const SCRIPT_PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
`;

// PowerShell 5.1 reads scripts without BOM in the ANSI code page.
const BOM = String.fromCharCode(0xfeff);
const withBom = (text: string) => BOM + text;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs a PowerShell script as the logged-in user without elevation, through a Task Scheduler
 * task: an elevated process cannot reach the user's running Outlook over COM. Same contract as
 * `runPowerShell` (parameters as environment variables, stdout as result). One job at a time.
 */
export function runPowerShellAsUser(
  script: string,
  env: Record<string, string>,
  what: string,
): Promise<string> {
  const next = queue.then(() => runJob(script, env, what));
  queue = next.catch(() => undefined);
  return next;
}

async function runJob(script: string, env: Record<string, string>, what: string): Promise<string> {
  const base = dataDir();
  const dir = join(base, 'as-user');
  // Own task per data folder, so the dev profile never touches the installed app's task.
  const task = `${basename(base)} Outlook`;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const wrapper = join(dir, 'run.ps1');
  await writeFile(wrapper, withBom(WRAPPER), 'utf8');
  await writeFile(join(dir, 'script.ps1'), withBom(SCRIPT_PRELUDE + script), 'utf8');
  await writeFile(join(dir, 'env.json'), JSON.stringify(env), 'utf8');

  const user = `${process.env.USERDOMAIN ?? ''}\\${process.env.USERNAME ?? ''}`;
  const xmlFile = join(dir, 'task.xml');
  await writeFile(xmlFile, Buffer.from(withBom(taskXml(user, wrapper)), 'utf16le'));
  const created = await run('schtasks.exe', ['/Create', '/TN', task, '/XML', xmlFile, '/F']);
  if (created.code !== 0) {
    throw new Error(`${what} could not be read: task not created (${created.stderr.trim()})`);
  }
  const started = await run('schtasks.exe', ['/Run', '/TN', task]);
  if (started.code !== 0) {
    throw new Error(`${what} could not be read: task not started (${started.stderr.trim()})`);
  }

  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const done = await readFile(join(dir, 'done')).then(
      () => true,
      () => false,
    );
    if (done) break;
    if (Date.now() > deadline) throw new Error(`${what} could not be read: timed out`);
    await sleep(250);
  }
  const error = await readFile(join(dir, 'error.txt'), 'utf8').catch(() => null);
  if (error !== null) {
    const detail = error.split(/\r?\n/).find((l) => l.trim()) ?? '';
    throw new Error(`${what} could not be read: ${detail.trim()}`);
  }
  return (await readFile(join(dir, 'out.txt'), 'utf8')).trim();
}

/** Elevated: through the user's task; otherwise directly. */
export async function runPowerShellForUser(
  script: string,
  env: Record<string, string>,
  what: string,
): Promise<string> {
  return (await isElevated())
    ? runPowerShellAsUser(script, env, what)
    : runPowerShell(script, env, what);
}
