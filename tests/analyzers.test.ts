import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import type { FocusStyles, TabStop, WalkResult } from '../src/types.js';
import {
  analyzeFocusOrder,
  analyzeInvisibleFocus,
  analyzeKeyboardTrap,
  analyzeMissingAccessibleName,
  analyzeSkipLink,
  analyzeUnreachableClickables,
  analyzeWalk,
} from '../src/auditor/analyzers.js';
import { comparePngBuffers } from '../src/auditor/pixel.js';
import {
  DELEGATED_HOST_TRAP_THRESHOLD,
  detectCycleTail,
  findSkipLinkCandidate,
  isCookieBannerStop,
  isSkipLinkCandidate,
} from '../src/auditor/walker.js';
import { buildFocusMapSvg, generateMarkdownReport } from '../src/auditor/reporters.js';
import { parseFailOn, parseMaxSteps, parseViewport } from '../src/cli.js';

const baseStyles: FocusStyles = {
  outlineStyle: 'none',
  outlineWidth: '0px',
  outlineColor: 'rgb(0, 0, 0)',
  boxShadow: 'none',
  borderColor: 'rgb(203, 213, 225)',
  backgroundColor: 'rgb(255, 255, 255)',
  color: 'rgb(15, 23, 42)',
  textDecorationLine: 'none',
};

const visibleFocusStyles: FocusStyles = {
  ...baseStyles,
  outlineStyle: 'solid',
  outlineWidth: '3px',
  outlineColor: 'rgb(37, 99, 235)',
};

function makeStop(overrides: Partial<TabStop> = {}): TabStop {
  return {
    step: 1,
    nodeId: 1,
    selector: '#btn-1',
    tag: 'button',
    role: null,
    accessibleName: 'Submit',
    href: null,
    tabIndex: 0,
    tabIndexAttr: null,
    box: { x: 100, y: 100, width: 120, height: 40 },
    isVisible: true,
    isClipped: false,
    preFocusStyles: baseStyles,
    focusedStyles: visibleFocusStyles,
    pixelDiff: { compared: true, changedPixels: 240, totalPixels: 6000, changeRatio: 0.04 },
    ...overrides,
  };
}

function makeWalk(overrides: Partial<WalkResult> = {}): WalkResult {
  return {
    url: 'https://example.com',
    pageTitle: 'Example',
    viewport: { width: 1280, height: 800 },
    documentSize: { width: 1280, height: 1200 },
    stops: [makeStop()],
    interactiveCandidates: [],
    totalFocusableOnPage: 3,
    trap: null,
    skipLink: {
      found: true,
      stopStep: 1,
      selector: '#skip',
      accessibleName: 'Skip to main content',
      href: '#main',
      targetSelector: '#main',
      activated: true,
      landedInMainOrTarget: true,
      landedSelector: '#main',
      failureReason: null,
    },
    reachedMaxSteps: false,
    wrappedNaturally: true,
    baselineScreenshot: null,
    ...overrides,
  };
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number, border = false): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const isEdge = border && (x < 2 || y < 2 || x >= width - 2 || y >= height - 2);
      png.data[idx] = isEdge ? 37 : r;
      png.data[idx + 1] = isEdge ? 99 : g;
      png.data[idx + 2] = isEdge ? 235 : b;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

describe('walker helpers', () => {
  it('detects 1-node, 2-node, and 3-node cycles at the tail and raises threshold for delegated hosts', () => {
    expect(detectCycleTail([1, 2, 3, 3, 3])).toEqual({
      cycleLength: 1,
      cycleNodeIds: [3],
    });
    expect(detectCycleTail([1, 2, 3, 4, 3, 4])).toEqual({
      cycleLength: 2,
      cycleNodeIds: [3, 4],
    });
    expect(detectCycleTail([1, 2, 3, 4, 2, 3, 4])).toEqual({
      cycleLength: 3,
      cycleNodeIds: [2, 3, 4],
    });
    expect(detectCycleTail([1, 2, 3, 4, 5])).toBeNull();

    // Delegated host (e.g. cross-origin <iframe> or <video controls>): 8 repeats is NOT a trap
    const delegated = new Set([99]);
    expect(
      detectCycleTail([1, 2, 99, 99, 99, 99, 99, 99, 99, 99], { delegatedNodeIds: delegated }),
    ).toBeNull();
    // 12 consecutive repeats IS flagged as a trap
    const twelveRepeats = [1, ...Array(DELEGATED_HOST_TRAP_THRESHOLD).fill(99)];
    expect(detectCycleTail(twelveRepeats, { delegatedNodeIds: delegated })).toEqual({
      cycleLength: 1,
      cycleNodeIds: [99],
    });
  });

  it('allows skip link up to stop #6 when preceded exclusively by cookie banner controls', () => {
    const cookieStops = [
      makeStop({ step: 1, nodeId: 1, tag: 'button', selector: '#accept-cookies', accessibleName: 'Accept additional cookies' }),
      makeStop({ step: 2, nodeId: 2, tag: 'button', selector: '#reject-cookies', accessibleName: 'Reject additional cookies' }),
      makeStop({ step: 3, nodeId: 3, tag: 'a', selector: 'a.cookie-link', accessibleName: 'View cookies', href: '/cookies' }),
      makeStop({ step: 4, nodeId: 4, tag: 'a', selector: 'a.govuk-skip-link', accessibleName: 'Skip to main content', href: '#main' }),
    ];
    expect(isCookieBannerStop(cookieStops[0])).toBe(true);
    expect(findSkipLinkCandidate(cookieStops)?.step).toBe(4);

    // Preceded by regular nav links (NOT cookie banner) -> rejected
    const navStops = [
      makeStop({ step: 1, nodeId: 1, tag: 'a', selector: '#nav-home', accessibleName: 'Home', href: '/' }),
      makeStop({ step: 2, nodeId: 2, tag: 'a', selector: '#nav-about', accessibleName: 'About', href: '/about' }),
      makeStop({ step: 3, nodeId: 3, tag: 'a', selector: '#skip', accessibleName: 'Skip to main content', href: '#main' }),
    ];
    expect(findSkipLinkCandidate(navStops)).toBeUndefined();
  });

  it('identifies skip link candidates accurately', () => {
    expect(
      isSkipLinkCandidate({
        tag: 'a',
        role: null,
        accessibleName: 'Skip to main content',
        href: '#main',
        selector: 'a.skip-link',
      }),
    ).toBe(true);
    expect(
      isSkipLinkCandidate({
        tag: 'a',
        role: null,
        accessibleName: 'Pricing',
        href: '/pricing',
        selector: '#nav-pricing',
      }),
    ).toBe(false);
  });
});

describe('pixel diff comparator', () => {
  it('reports 0 changed pixels for identical images and detects a 2px focus ring', () => {
    const before = makeSolidPng(40, 24, 255, 255, 255, false);
    const same = makeSolidPng(40, 24, 255, 255, 255, false);
    const withRing = makeSolidPng(40, 24, 255, 255, 255, true);

    const noDiff = comparePngBuffers(before, same);
    expect(noDiff.compared).toBe(true);
    expect(noDiff.changedPixels).toBe(0);

    const ringDiff = comparePngBuffers(before, withRing);
    expect(ringDiff.compared).toBe(true);
    expect(ringDiff.changedPixels).toBeGreaterThan(100);
    expect(ringDiff.changeRatio).toBeGreaterThan(0.1);
  });
});

describe('five focus analyzers', () => {
  it('flags keyboard traps as errors', () => {
    const walk = makeWalk({
      trap: {
        detected: true,
        cycleSelectors: ['#trap-input', '#trap-apply'],
        cycleNodeIds: [4, 5],
        cycleStartStep: 4,
        shiftTabEscaped: false,
        escapeBrokeTrap: false,
        unvisitedInteractiveCount: 3,
      },
    });
    const issues = analyzeKeyboardTrap(walk);
    expect(issues).toHaveLength(1);
    expect(issues[0].type).toBe('trap');
    expect(issues[0].severity).toBe('error');
    expect(issues[0].wcag).toBe('WCAG 2.1.2');
    expect(issues[0].message).toContain('did NOT break the trap');
  });

  it('flags invisible focus indicators via pixel and style checks', () => {
    const walk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#good-btn',
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#bad-btn',
          preFocusStyles: baseStyles,
          focusedStyles: baseStyles,
          pixelDiff: { compared: true, changedPixels: 0, totalPixels: 6000, changeRatio: 0 },
        }),
      ],
    });
    const issues = analyzeInvisibleFocus(walk);
    expect(issues).toHaveLength(1);
    expect(issues[0].type).toBe('invisible-focus');
    expect(issues[0].severity).toBe('error');
    expect(issues[0].selector).toBe('#bad-btn');
  });

  it('flags positive tabindex and same-column/leftward >350px upward visual jumps', () => {
    const walk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#promo',
          tabIndex: 5,
          tabIndexAttr: 5,
          box: { x: 400, y: 720, width: 140, height: 32 },
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#top-nav',
          tabIndex: 0,
          tabIndexAttr: null,
          box: { x: 40, y: 20, width: 100, height: 32 },
        }),
      ],
    });
    const issues = analyzeFocusOrder(walk);
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.type === 'focus-order' && i.severity === 'warning')).toBe(true);
  });

  it('does NOT flag multi-column LTR upward transition into a right-hand column, but still flags same-column jumps and positive tabindex', () => {
    // Center panel bottom (x=674, w=120, y=780) -> Right sidebar top (x=969, y=169)
    const multiColWalk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#camera-preview-btn',
          tabIndex: 0,
          tabIndexAttr: null,
          box: { x: 674, y: 780, width: 120, height: 36 },
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#sidebar-top-control',
          tabIndex: 0,
          tabIndexAttr: null,
          box: { x: 969, y: 169, width: 200, height: 32 },
        }),
      ],
    });
    expect(analyzeFocusOrder(multiColWalk)).toHaveLength(0);

    // Same-column upward jump (x=969 -> x=969, y=780 -> y=169) MUST be flagged
    const sameColWalk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#sidebar-bottom',
          box: { x: 969, y: 780, width: 200, height: 32 },
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#sidebar-top',
          box: { x: 969, y: 169, width: 200, height: 32 },
        }),
      ],
    });
    const sameColIssues = analyzeFocusOrder(sameColWalk);
    expect(sameColIssues).toHaveLength(1);
    expect(sameColIssues[0].type).toBe('focus-order');
    expect(sameColIssues[0].title).toBe('Severe Upward Focus Jump');

    // Right-column upward jump with positive tabindex MUST still be flagged
    const positiveRightColWalk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#center-bottom',
          box: { x: 674, y: 780, width: 120, height: 36 },
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#sidebar-forced',
          tabIndex: 3,
          tabIndexAttr: 3,
          box: { x: 969, y: 169, width: 200, height: 32 },
        }),
      ],
    });
    const posIssues = analyzeFocusOrder(positiveRightColWalk);
    expect(posIssues).toHaveLength(2);
  });

  it('flags empty accessibleName as missing-name (WCAG 4.1.2)', () => {
    const walk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          selector: '#named-btn',
          accessibleName: 'Capture Photo',
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#unlabeled-slider',
          tag: 'input',
          accessibleName: '   ',
        }),
      ],
    });
    const issues = analyzeMissingAccessibleName(walk);
    expect(issues).toHaveLength(1);
    expect(issues[0].type).toBe('missing-name');
    expect(issues[0].severity).toBe('error');
    expect(issues[0].wcag).toBe('WCAG 4.1.2');
    expect(issues[0].title).toBe('Missing Accessible Name');
    expect(issues[0].selector).toBe('#unlabeled-slider');
  });

  it('flags missing or broken skip links and accepts skip link after cookie banner at stop #4', () => {
    const missing = analyzeSkipLink(
      makeWalk({
        skipLink: {
          found: false,
          stopStep: null,
          selector: null,
          accessibleName: null,
          href: null,
          targetSelector: null,
          activated: false,
          landedInMainOrTarget: false,
          landedSelector: null,
          failureReason: 'No skip link found in the first 2 Tab stops.',
        },
      }),
    );
    expect(missing).toHaveLength(1);
    expect(missing[0].type).toBe('skip-link');
    expect(missing[0].severity).toBe('warning');

    // Valid skip link at stop #4 preceded solely by cookie banner controls -> 0 warnings
    const afterCookieWalk = makeWalk({
      stops: [
        makeStop({ step: 1, nodeId: 1, selector: '#cookie-accept', accessibleName: 'Accept additional cookies' }),
        makeStop({ step: 2, nodeId: 2, selector: '#cookie-reject', accessibleName: 'Reject additional cookies' }),
        makeStop({ step: 3, nodeId: 3, selector: '#cookie-view', accessibleName: 'View cookies', tag: 'a', href: '/cookies' }),
        makeStop({ step: 4, nodeId: 4, selector: 'a.govuk-skip-link', accessibleName: 'Skip to main content', tag: 'a', href: '#main' }),
      ],
      skipLink: {
        found: true,
        stopStep: 4,
        selector: 'a.govuk-skip-link',
        accessibleName: 'Skip to main content',
        href: '#main',
        targetSelector: '#main',
        activated: true,
        landedInMainOrTarget: true,
        landedSelector: '#main',
        failureReason: null,
      },
    });
    expect(analyzeSkipLink(afterCookieWalk)).toHaveLength(0);
  });

  it('skips outer-host invisible-focus and missing-name on delegated hosts except unnamed iframes', () => {
    const walk = makeWalk({
      stops: [
        makeStop({
          step: 1,
          nodeId: 1,
          tag: 'video',
          selector: 'video',
          accessibleName: '',
          preFocusStyles: baseStyles,
          focusedStyles: baseStyles,
          pixelDiff: null,
          delegatesFocusHost: true,
        }),
        makeStop({
          step: 2,
          nodeId: 2,
          tag: 'iframe',
          selector: 'iframe#named',
          accessibleName: 'Tutorial Video',
          preFocusStyles: baseStyles,
          focusedStyles: baseStyles,
          pixelDiff: null,
          delegatesFocusHost: true,
        }),
        makeStop({
          step: 3,
          nodeId: 3,
          tag: 'iframe',
          selector: 'iframe#unnamed',
          accessibleName: '',
          preFocusStyles: baseStyles,
          focusedStyles: baseStyles,
          pixelDiff: null,
          delegatesFocusHost: true,
        }),
      ],
    });
    expect(analyzeInvisibleFocus(walk)).toHaveLength(0);
    const nameIssues = analyzeMissingAccessibleName(walk);
    expect(nameIssues).toHaveLength(1);
    expect(nameIssues[0].selector).toBe('iframe#unnamed');
  });

  it('flags unreachable clickable elements', () => {
    const walk = makeWalk({
      stops: [makeStop({ nodeId: 1 })],
      interactiveCandidates: [
        {
          nodeId: 99,
          selector: '#fake-btn',
          tag: 'div',
          role: 'button',
          accessibleName: 'Export CSV',
          tabIndex: -1,
          isNativelyFocusable: false,
          box: { x: 200, y: 400, width: 140, height: 40 },
          isVisible: true,
          matchedBy: '[role="button"]',
        },
      ],
    });
    const { issues, unreachableElements } = analyzeUnreachableClickables(walk);
    expect(issues).toHaveLength(1);
    expect(unreachableElements).toHaveLength(1);
    expect(issues[0].type).toBe('unreachable');
    expect(issues[0].wcag).toBe('WCAG 2.1.1');
  });

  it('respects failOn severity threshold in analyzeWalk', () => {
    const walk = makeWalk({
      skipLink: {
        found: false,
        stopStep: null,
        selector: null,
        accessibleName: null,
        href: null,
        targetSelector: null,
        activated: false,
        landedInMainOrTarget: false,
        landedSelector: null,
        failureReason: 'No skip link',
      },
    });
    const onError = analyzeWalk(walk, { maxSteps: 150, failOn: 'error' });
    const onWarn = analyzeWalk(walk, { maxSteps: 150, failOn: 'warning' });
    const onNone = analyzeWalk(walk, { maxSteps: 150, failOn: 'none' });

    expect(onError.summary.warnings).toBe(1);
    expect(onError.summary.errors).toBe(0);
    expect(onError.summary.passed).toBe(true);
    expect(onWarn.summary.passed).toBe(false);
    expect(onNone.summary.passed).toBe(true);
  });
});

describe('reporters and CLI parsers', () => {
  it('renders valid Focus Map SVG (including NO NAME and NO FOCUS / NAME pills) and Markdown report with WCAG 4.1.2', () => {
    const walk = makeWalk({
      stops: [
        makeStop({ step: 1, nodeId: 1, selector: '#clean' }),
        makeStop({
          step: 2,
          nodeId: 2,
          selector: '#no-name-only',
          accessibleName: '',
        }),
        makeStop({
          step: 3,
          nodeId: 3,
          selector: '#no-focus-no-name',
          accessibleName: '',
          preFocusStyles: baseStyles,
          focusedStyles: baseStyles,
          pixelDiff: { compared: true, changedPixels: 0, totalPixels: 5000, changeRatio: 0 },
        }),
      ],
    });
    const report = analyzeWalk(walk, { maxSteps: 150, failOn: 'error' });
    expect(report.wcagCriteria).toContain('WCAG 4.1.2 Name, Role, Value');

    const svg = buildFocusMapSvg(report, 1280, 800);
    expect(svg).toContain('<svg');
    expect(svg).toContain('tabcheck-badges');
    expect(svg).toContain('NO NAME');
    expect(svg).toContain('NO FOCUS / NAME');

    const md = generateMarkdownReport(report);
    expect(md).toContain('tabcheck Keyboard Accessibility Report');
    expect(md).toContain('WCAG 4.1.2 Name, Role, Value');
    expect(md).toContain('Tab Order Trace');
  });

  it('parses and validates CLI option values', () => {
    expect(parseViewport('1440x900')).toEqual({ width: 1440, height: 900 });
    expect(() => parseViewport('wide')).toThrow();

    expect(parseMaxSteps('80')).toBe(80);
    expect(() => parseMaxSteps('0')).toThrow();
    expect(() => parseMaxSteps('abc')).toThrow();

    expect(parseFailOn('error')).toBe('error');
    expect(parseFailOn('WARNING')).toBe('warning');
    expect(parseFailOn('none')).toBe('none');
    expect(() => parseFailOn('critical')).toThrow();
  });
});
