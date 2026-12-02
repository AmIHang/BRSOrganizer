import { describe, expect, it } from 'vitest';
import { taskXml } from '../src/sync/as-user.js';
import { clixmlErrors } from '../src/sync/powershell.js';

describe('clixmlErrors', () => {
  it('returns the text of the error records', () => {
    const stderr =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
      '<S S="Error">New-Object : COM &lt;Outlook&gt; failed_x000D__x000A_</S>' +
      '<S S="Error">In Zeile:3_x000D__x000A_</S></Objs>';
    expect(clixmlErrors(stderr)).toBe('New-Object : COM <Outlook> failed\r\nIn Zeile:3\r\n');
  });

  it('leaves plain stderr alone', () => {
    expect(clixmlErrors('plain error')).toBeNull();
  });
});

describe('taskXml', () => {
  it('runs unelevated and escapes the paths', () => {
    const xml = taskXml('DOM\\gra', 'C:\\Data\\A&B\\run.ps1');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('-File "C:\\Data\\A&amp;B\\run.ps1"');
  });
});
