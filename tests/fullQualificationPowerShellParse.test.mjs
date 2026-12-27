import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Test-Full.ps1 parser gate', () => {
  it.runIf(process.platform === 'win32')('parses with PowerShell without executing qualification', () => {
    const script = path.resolve('scripts', 'Test-Full.ps1').replaceAll("'", "''");
    const probe = spawnSync(
      'pwsh.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${script}', [ref]$null, [ref]$e) > $null; if ($e.Count) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }`
      ],
      { cwd: process.cwd(), encoding: 'utf8', windowsHide: true, timeout: 10_000 }
    );
    expect(probe.status, probe.stderr || probe.stdout).toBe(0);
  });
});
