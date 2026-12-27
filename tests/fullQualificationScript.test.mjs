import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('PowerShell full qualification orchestration contract', () => {
  it('runs every Asset Forge-owned gate before the Photoshoot boundary', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    for (const required of [
      "'preflight'",
      "'environment'",
      "'repository-check'",
      "'tauri-build'",
      "'driver'",
      "'desktop-acceptance'",
      "'photoshoot-checkpoints'",
      "'final-identity'",
      "Invoke-CheckedNative -File 'npm' -Arguments @('run', 'check')",
      "Invoke-CheckedNative -File 'npm' -Arguments @('run', 'tauri', '--', 'build', '--debug', '--no-bundle')",
      "Invoke-CheckedNative -File 'npm' -Arguments @('run', 'acceptance:desktop:driver')",
      "& npm run acceptance:desktop"
    ]) {
      expect(script, required).toContain(required);
    }
  });

  it('invokes qualification with PowerShell 7 rather than legacy powershell.exe', async () => {
    const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
    expect(packageJson.scripts['qualification:core']).toBe(
      'pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/Test-Full.ps1 -CoreOnly'
    );
    expect(packageJson.scripts['qualification:full']).toBe(
      'pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/Test-Full.ps1'
    );
  });

  it('never claims Photoshoot passed while the consumer dependency is unresolved', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    expect(script).toContain("Set-WaitingStage -Name 'photoshoot-checkpoints'");
    expect(script).toContain("consumerIssue = 'Nobodyworld/dev-repo-photoshoot#44'");
    expect(script).toContain("exit $ExitCode");
    expect(script).not.toContain("photoshoot-checkpoints' -Detail 'PASS");
  });

  it('isolates the desktop acceptance stage from inherited Photoshoot settings and restores them', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    for (const [name, backup] of [
      ['ASSET_FORGE_PHOTOSHOOT_ORIGIN', 'OriginalPhotoshootOrigin'],
      ['ASSET_FORGE_PHOTOSHOOT_SESSION_ID', 'OriginalPhotoshootSessionId'],
      ['ASSET_FORGE_PHOTOSHOOT_TOKEN', 'OriginalPhotoshootToken'],
      ['ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID', 'OriginalPhotoshootInstanceId']
    ]) {
      expect(script).toContain(`$${backup} = $env:${name}`);
      const clear = script.indexOf(`$env:${name} = $null`);
      const desktop = script.indexOf('& npm run acceptance:desktop');
      expect(clear, name).toBeGreaterThan(-1);
      expect(clear, name).toBeLessThan(desktop);
      expect(script).toContain(`$env:${name} = $${backup}`);
    }
    expect(script).toContain('External captures remain opt-in only for the standalone desktop');
  });

  it('supports a truthful core-only qualification mode', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    expect(script).toContain('[switch]$CoreOnly');
    expect(script).toContain("Explicit -CoreOnly mode; Photoshoot checkpoint qualification was not claimed.");
    expect(script).toContain("$Result = $CoreOnly ? 'core-passed' : 'passed'");
  });

  it('preserves exact source, Cargo, app, and worktree identity', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    expect(script).toContain('ASSET_FORGE_EXPECTED_HEAD');
    expect(script).toContain('ASSET_FORGE_EXPECTED_APP_SHA256');
    expect(script).toContain('ASSET_FORGE_EXPECTED_CARGO_SHA256');
    expect(script).toContain('Application executable changed during qualification');
    expect(script).toContain('Application executable missing during final qualification');
    expect(script).toContain('Branch changed during qualification');
    expect(script).toContain("Test-Path -LiteralPath $AppPath -PathType Leaf");
    expect(script).toContain('Tracked worktree changed during qualification');
    expect(script).toContain('AllowedCargoSha256');
  });

  it('keeps every qualification build output outside source identity', async () => {
    const [script, gitignore, packageText, cliViteConfig] = await Promise.all([
      readFile('scripts/Test-Full.ps1', 'utf8'),
      readFile('.gitignore', 'utf8'),
      readFile('package.json', 'utf8'),
      readFile('vite.cli.config.ts', 'utf8')
    ]);
    const packageJson = JSON.parse(packageText);
    expect(packageJson.scripts.build).toContain('build:cli');
    expect(packageJson.scripts['build:cli']).toContain('vite.cli.config.ts');
    expect(cliViteConfig).toContain("outDir: 'dist-cli'");
    expect(gitignore).toContain('dist/');
    expect(gitignore).toContain('dist-cli/');
    expect(gitignore).toContain('src-tauri/target/');
    expect(gitignore).toContain('artifacts/');
    expect(script).toContain('Tracked worktree changed during qualification');
  });

  it('writes both machine-readable and human-readable retained reports', async () => {
    const script = await readFile('scripts/Test-Full.ps1', 'utf8');
    expect(script).toContain("'summary.json'");
    expect(script).toContain("'summary.txt'");
    expect(script).toContain("'asset-forge.full-qualification'");
    expect(script).toContain('FIRST_BLOCKING_STAGE=');
    expect(script).toContain('REPORT_JSON=');
    expect(script).toContain('REPORT_TEXT=');
  });
});
