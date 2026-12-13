import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAudit } from '../src/index.js';

const FIXTURES_DIR = path.resolve(import.meta.dirname, '..', 'fixtures');
const BROKEN_HTML = path.join(FIXTURES_DIR, 'broken-page.html');
const ACCESSIBLE_HTML = path.join(FIXTURES_DIR, 'accessible-page.html');
const REAL_WORLD_HTML = path.join(FIXTURES_DIR, 'real-world-patterns.html');

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tabcheck-test-'));
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('tabcheck end-to-end Playwright audits', () => {
  it('detects all 6 intentional keyboard accessibility bugs (including scrolled unlabeled slider) on fixtures/broken-page.html', async () => {
    const outDir = path.join(tmpRoot, 'broken');
    const { report, outputFiles } = await runAudit({
      target: BROKEN_HTML,
      outDir,
      maxSteps: 60,
      viewport: { width: 1280, height: 800 },
      failOn: 'error',
      skipScreenshot: false,
    });

    expect(report.summary.passed).toBe(false);
    expect(report.summary.errors).toBeGreaterThanOrEqual(4);
    expect(report.summary.warnings).toBeGreaterThanOrEqual(3);

    const detectedTypes = new Set(report.issues.map((i) => i.type));
    expect(detectedTypes.has('trap')).toBe(true);
    expect(detectedTypes.has('invisible-focus')).toBe(true);
    expect(detectedTypes.has('missing-name')).toBe(true);
    expect(detectedTypes.has('focus-order')).toBe(true);
    expect(detectedTypes.has('skip-link')).toBe(true);
    expect(detectedTypes.has('unreachable')).toBe(true);

    // Trap details verified
    expect(report.trap?.detected).toBe(true);
    expect(report.trap?.escapeBrokeTrap).toBe(false);
    expect(report.trap?.shiftTabEscaped).toBe(false);

    // Invisible focus specifically catches #invisible-focus-btn AND the scrolled #scrolled-unlabeled-slider
    const invisibleSelectors = report.issues
      .filter((i) => i.type === 'invisible-focus')
      .map((i) => i.selector);
    expect(invisibleSelectors).toContain('#invisible-focus-btn');
    expect(invisibleSelectors).toContain('#scrolled-unlabeled-slider');

    // Missing accessible name specifically catches #scrolled-unlabeled-slider (WCAG 4.1.2)
    const missingNameIssues = report.issues.filter((i) => i.type === 'missing-name');
    expect(missingNameIssues.map((i) => i.selector)).toContain('#scrolled-unlabeled-slider');
    expect(missingNameIssues.every((i) => i.wcag === 'WCAG 4.1.2')).toBe(true);

    // Unreachable specifically catches #unreachable-export-btn
    const unreachableSelectors = report.issues
      .filter((i) => i.type === 'unreachable')
      .map((i) => i.selector);
    expect(unreachableSelectors).toContain('#unreachable-export-btn');

    // All three output files exist and are non-empty
    const jsonStat = await fs.stat(outputFiles.jsonPath);
    const mdStat = await fs.stat(outputFiles.mdPath);
    expect(jsonStat.size).toBeGreaterThan(100);
    expect(mdStat.size).toBeGreaterThan(100);
    expect(outputFiles.pngPath).not.toBeNull();
    const pngStat = await fs.stat(outputFiles.pngPath!);
    expect(pngStat.size).toBeGreaterThan(5000);
  });

  it('passes all 5 checks cleanly on fixtures/accessible-page.html', async () => {
    const outDir = path.join(tmpRoot, 'accessible');
    const { report, outputFiles } = await runAudit({
      target: ACCESSIBLE_HTML,
      outDir,
      maxSteps: 60,
      viewport: { width: 1280, height: 800 },
      failOn: 'warning',
      skipScreenshot: false,
    });

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.summary.passed).toBe(true);
    expect(report.summary.trapDetected).toBe(false);
    expect(report.summary.skipLinkPassed).toBe(true);
    expect(report.summary.unreachableCount).toBe(0);
    expect(report.stops.length).toBeGreaterThanOrEqual(8);

    expect(outputFiles.pngPath).not.toBeNull();
    const pngStat = await fs.stat(outputFiles.pngPath!);
    expect(pngStat.size).toBeGreaterThan(5000);
  });

  it('supports --skip-screenshot for fast CI runs', async () => {
    const outDir = path.join(tmpRoot, 'fast');
    const { report, outputFiles } = await runAudit({
      target: ACCESSIBLE_HTML,
      outDir,
      maxSteps: 40,
      viewport: { width: 1280, height: 800 },
      failOn: 'error',
      skipScreenshot: true,
    });

    expect(report.summary.passed).toBe(true);
    expect(outputFiles.pngPath).toBeNull();

    const files = await fs.readdir(outDir);
    expect(files).toContain('report.json');
    expect(files).toContain('report.md');
    expect(files).not.toContain('focus-map.png');
  });

  it('passes real-world patterns cleanly (Shadow DOM piercing, ACCNAME 1.2, peer-styled checkbox, animated skip link after cookie banner)', async () => {
    const outDir = path.join(tmpRoot, 'real-world');
    const { report } = await runAudit({
      target: REAL_WORLD_HTML,
      outDir,
      maxSteps: 40,
      viewport: { width: 1280, height: 800 },
      failOn: 'warning',
      skipScreenshot: true,
    });

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.summary.passed).toBe(true);
    expect(report.summary.skipLinkPassed).toBe(true);
    expect(report.skipLink.stopStep).toBe(4);

    // Shadow DOM inner button, link, and slotted light-DOM button pierced with ">>>" selector and real accessible names
    const shadowStops = report.stops.filter((s) => s.selector.includes('>>>'));
    expect(shadowStops.length).toBe(3);
    expect(shadowStops.map((s) => s.accessibleName)).toEqual([
      'Quick Search',
      'Shadow Docs',
      'Open Menu',
    ]);
    expect(report.issues.filter((i) => i.type === 'missing-name')).toHaveLength(0);

    // ACCNAME 1.2: input[type="image"], multi-img link with leading alt="", and svg[aria-label] button
    const names = new Map(report.stops.map((s) => [s.selector, s.accessibleName]));
    expect(names.get('#multi-img-logo')).toBe('WikiDemo');
    expect(names.get('#image-submit-btn')).toBe('Submit Search');
    expect(names.get('#svg-icon-btn')).toBe('Search site');

    // Peer-styled opacity:0 checkbox measured via visible <label>
    const peerStop = report.stops.find((s) => s.selector === '#peer-dark-mode');
    expect(peerStop).toBeDefined();
    expect(peerStop?.isVisible).toBe(true);
    expect(peerStop?.accessibleName).toBe('Dark Mode');
  });
});
