import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.join(process.cwd(), 'scripts', 'edge-navigation-acceptance.mjs');

describe('Edge browser-recovery navigation acceptance contract', () => {
  it('uses a private explicit Edge/Playwright browser and owned loopback preview', async () => {
    const source = await readFile(script, 'utf8');
    expect(source).toContain("process.env.PLAYWRIGHT_PATH");
    expect(source).toContain("process.env.PERF_BROWSER_EXECUTABLE");
    expect(source).toContain("'http://127.0.0.1:3140/'");
    expect(source).toContain("['--no-first-run']");
    expect(source).toContain("await browser.newContext({ viewport: { width: 1280, height: 850 } })");
    expect(source).toContain("git(['branch', '--show-current'])");
    expect(source).toContain("await assertPortFree(3140)");
    expect(source).toContain("await closeServer()");
    expect(source).toContain("await browser.close()");
    expect(source).toContain("await mkdir(path.dirname(evidenceDir), { recursive: true })");
  });

  it('passes expected disclosure state explicitly across the Playwright browser boundary', async () => {
    const source = await readFile(script, 'utf8');
    const check = source.match(/\.evaluate\((\(element, open\) => element\.open === open), expected\)/);
    expect(check?.[1]).toBeDefined();
    expect(source).not.toContain('.evaluate(element => element.open === expected)');
    // Browser-side functions are serialized and cannot capture Node-local "expected".
    // Evaluate the extracted callback with an empty global scope to simulate that boundary.
    const callback = runInNewContext(`(${check[1]})`);
    expect(callback({ open: false }, false)).toBe(true);
    expect(callback({ open: true }, true)).toBe(true);
    expect(callback({ open: false }, true)).toBe(false);
    expect(callback({ open: true }, false)).toBe(false);
  });

  it('clicks only the exposed mobile backdrop using a real hit-tested pointer', async () => {
    const source = await readFile(script, 'utf8');
    expect(source).toContain("Math.abs(element.getBoundingClientRect().left) < 1");
    expect(source).toContain("const exposedLeft = Math.max(overlay.left, panel.right)");
    expect(source).toContain("const visibleWidth = overlay.right - exposedLeft");
    expect(source).toContain("visibleWidth < 20");
    expect(source).toContain("document.elementFromPoint(x, y)");
    expect(source).toContain("assert(backdropPoint?.valid");
    expect(source).toContain("await page.mouse.click(backdropPoint.x, backdropPoint.y)");
    expect(source).toContain("edge-mobile-closed.png");
    expect(source).toContain("backdropHitTest: true");
    expect(source).not.toContain("getByRole('button', { name: 'Close navigation' }).click()");
    expect(source).not.toContain("force: true");
  });

  it('checks the actual six-page workflow, disclosures, specialist auto-reveal and 390px menu', async () => {
    const source = await readFile(script, 'utf8');
    for (const label of ['Library', 'Create', 'Family Studio', 'Validate & Export', 'Collections', 'Settings']) {
      expect(source).toContain(label);
    }
    expect(source).toContain("Browser Recovery / Sandbox");
    expect(source).toContain("page.keyboard.press('Enter')");
    expect(source).toContain("sidebar__more");
    expect(source).toContain("Active project");
    expect(source).toContain("Catalog Intake");
    expect(source).toContain("Revision History");
    expect(source).toContain("page.setViewportSize({ width: 390, height: 844 })");
    expect(source).toContain("overflow.scrollWidth <= overflow.clientWidth + 1");
    expect(source).toContain("name: 'Toggle navigation'");
    expect(source).toContain("document.querySelector('button.sidebar-backdrop')");
    expect(source).toContain("report.checks.pageErrors = errors");
    expect(source).toContain("report.ok = !primaryError");
    expect(source).toContain("'result.json'");
  });
});
