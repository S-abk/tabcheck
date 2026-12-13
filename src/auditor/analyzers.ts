import type {
  AuditIssue,
  AuditOptions,
  AuditReport,
  FocusStyles,
  InteractiveCandidate,
  PixelDiffResult,
  TabStop,
  WalkResult,
} from '../types.js';
import { isCookieBannerStop } from './walker.js';

export const UPWARD_JUMP_THRESHOLD_PX = 350;
export const MIN_CHANGED_PIXELS = 12;
export const MIN_CHANGE_RATIO = 0.004;
export const TABCHECK_VERSION = '0.1.1';

function parsePx(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isNaN(n) ? 0 : n;
}

function isTransparentColor(color: string): boolean {
  const c = color.trim().toLowerCase();
  return c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
}

/**
 * Determine if computed styles show an active visual focus style change.
 */
export function hasVisibleStyleChange(
  pre: FocusStyles | null,
  focused: FocusStyles,
): boolean {
  const focusedHasOutline =
    focused.outlineStyle !== 'none' &&
    focused.outlineStyle !== '' &&
    parsePx(focused.outlineWidth) > 0 &&
    !isTransparentColor(focused.outlineColor);

  if (!pre) {
    return focusedHasOutline || (focused.boxShadow !== 'none' && focused.boxShadow !== '');
  }

  const outlineChanged =
    focusedHasOutline &&
    (pre.outlineStyle !== focused.outlineStyle ||
      pre.outlineWidth !== focused.outlineWidth ||
      pre.outlineColor !== focused.outlineColor);

  const boxShadowChanged =
    pre.boxShadow !== focused.boxShadow &&
    focused.boxShadow !== 'none' &&
    focused.boxShadow !== '';

  const borderChanged =
    pre.borderColor !== focused.borderColor && !isTransparentColor(focused.borderColor);

  const bgChanged = pre.backgroundColor !== focused.backgroundColor;
  const colorChanged = pre.color !== focused.color;
  const decorationChanged = pre.textDecorationLine !== focused.textDecorationLine;

  return (
    outlineChanged ||
    boxShadowChanged ||
    borderChanged ||
    bgChanged ||
    colorChanged ||
    decorationChanged
  );
}

/**
 * Determine if before/after bounding-box pixel diff shows a visible focus change.
 */
export function hasVisiblePixelChange(pixelDiff: PixelDiffResult | null): boolean {
  if (!pixelDiff || !pixelDiff.compared) return false;
  return (
    pixelDiff.changedPixels >= MIN_CHANGED_PIXELS ||
    pixelDiff.changeRatio >= MIN_CHANGE_RATIO
  );
}

/**
 * Analyzer 1: Keyboard Trap (WCAG 2.1.2 — error)
 */
export function analyzeKeyboardTrap(walk: WalkResult): AuditIssue[] {
  if (!walk.trap || !walk.trap.detected) {
    return [];
  }

  const trap = walk.trap;
  const cycleDesc = trap.cycleSelectors.join(' → ');
  const escStatus = trap.escapeBrokeTrap
    ? 'Pressing Escape broke the trap.'
    : 'Pressing Escape did NOT break the trap.';
  const shiftStatus = trap.shiftTabEscaped
    ? 'Shift+Tab escaped backward.'
    : 'Shift+Tab also remained trapped.';

  return [
    {
      id: 'TRAP-1',
      type: 'trap',
      severity: 'error',
      wcag: 'WCAG 2.1.2',
      title: 'Keyboard Trap Detected',
      message: `Focus is trapped in a ${trap.cycleSelectors.length}-element cycle (${cycleDesc}) while ${trap.unvisitedInteractiveCount} other interactive element(s) remain unvisited. ${shiftStatus} ${escStatus}`,
      selector: trap.cycleSelectors[0] ?? 'unknown',
      stopStep: trap.cycleStartStep,
      suggestedFix: trap.escapeBrokeTrap
        ? 'Allow Tab/Shift+Tab to exit non-modal widgets naturally, or mark true modals with role="dialog" aria-modal="true" and document Escape dismissal.'
        : 'Remove focus-locking keydown handlers or allow Tab/Shift+Tab to leave the widget, and handle Escape to close overlays and restore focus.',
      details: {
        cycleSelectors: trap.cycleSelectors,
        cycleLength: trap.cycleSelectors.length,
        shiftTabEscaped: trap.shiftTabEscaped,
        escapeBrokeTrap: trap.escapeBrokeTrap,
        unvisitedInteractiveCount: trap.unvisitedInteractiveCount,
      },
    },
  ];
}

/**
 * Analyzer 2: Invisible Focus Indicator (WCAG 2.4.7 — error)
 */
export function analyzeInvisibleFocus(walk: WalkResult): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const seenNodeIds = new Set<number>();
  let count = 0;

  for (const stop of walk.stops) {
    if (seenNodeIds.has(stop.nodeId)) continue;
    seenNodeIds.add(stop.nodeId);

    // Cross-origin <iframe> and native <video>/<audio controls> delegate focus to internal sub-controls
    if (stop.delegatesFocusHost) continue;

    const styleChanged = hasVisibleStyleChange(stop.preFocusStyles, stop.focusedStyles);
    const pixelCompared = stop.pixelDiff?.compared === true;
    const pixelChanged = hasVisiblePixelChange(stop.pixelDiff);

    if (!stop.isVisible) {
      count++;
      issues.push({
        id: `FOCUS-${count}`,
        type: 'invisible-focus',
        severity: 'error',
        wcag: 'WCAG 2.4.7',
        title: 'Focused Element Is Visually Hidden',
        message: `Tab stop #${stop.step} (<${stop.tag}> "${stop.accessibleName || stop.selector}") received keyboard focus while hidden or clipped off-screen.`,
        selector: stop.selector,
        stopStep: stop.step,
        suggestedFix:
          'Ensure focusable elements become visible when focused (e.g., reveal skip links on :focus) or remove hidden elements from the tab order.',
        details: {
          isVisible: stop.isVisible,
          isClipped: stop.isClipped,
        },
      });
      continue;
    }

    const failedPixelCheck = pixelCompared && !pixelChanged;
    const failedStyleFallback = !pixelCompared && !styleChanged;

    if (failedPixelCheck || failedStyleFallback) {
      count++;
      const outlineSummary = `${stop.focusedStyles.outlineStyle} ${stop.focusedStyles.outlineWidth}`;
      const pixelNote = pixelCompared
        ? ` (${stop.pixelDiff!.changedPixels}/${stop.pixelDiff!.totalPixels} pixels changed)`
        : '';

      issues.push({
        id: `FOCUS-${count}`,
        type: 'invisible-focus',
        severity: 'error',
        wcag: 'WCAG 2.4.7',
        title: 'Invisible Focus Indicator',
        message: `Tab stop #${stop.step} (<${stop.tag}> "${stop.accessibleName || stop.selector}") shows no visible focus indicator (outline: ${outlineSummary}, box-shadow: ${stop.focusedStyles.boxShadow})${pixelNote}.`,
        selector: stop.selector,
        stopStep: stop.step,
        suggestedFix:
          'Remove "outline: none" or add a distinct :focus-visible style such as "outline: 2px solid #2563eb; outline-offset: 2px;".',
        details: {
          styleChanged,
          pixelDiff: stop.pixelDiff,
          preFocusStyles: stop.preFocusStyles,
          focusedStyles: stop.focusedStyles,
        },
      });
    }
  }

  return issues;
}

/**
 * Analyzer 3: Focus Order & Positive Tabindex (WCAG 2.4.3 — warning)
 */
export function analyzeFocusOrder(walk: WalkResult): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const seenPositiveTab = new Set<number>();
  const trapNodeSet = new Set(walk.trap?.cycleNodeIds ?? []);
  let count = 0;

  // 1. Flag positive tabindex > 0
  for (const stop of walk.stops) {
    if (seenPositiveTab.has(stop.nodeId)) continue;
    const positiveVal =
      stop.tabIndexAttr !== null && stop.tabIndexAttr > 0
        ? stop.tabIndexAttr
        : stop.tabIndex > 0
          ? stop.tabIndex
          : 0;

    if (positiveVal > 0) {
      seenPositiveTab.add(stop.nodeId);
      count++;
      issues.push({
        id: `ORDER-${count}`,
        type: 'focus-order',
        severity: 'warning',
        wcag: 'WCAG 2.4.3',
        title: 'Positive tabindex Disrupts Focus Order',
        message: `Tab stop #${stop.step} (<${stop.tag}> "${stop.accessibleName || stop.selector}") has tabindex="${positiveVal}", forcing it ahead of natural DOM order.`,
        selector: stop.selector,
        stopStep: stop.step,
        suggestedFix:
          'Remove positive tabindex values; reorder elements in the HTML source so DOM order matches visual order.',
        details: {
          tabIndex: positiveVal,
        },
      });
    }
  }

  // 2. Flag severe visual-to-DOM jumps (> 350px upward back to a prior section)
  for (let i = 1; i < walk.stops.length; i++) {
    const prev: TabStop = walk.stops[i - 1];
    const curr: TabStop = walk.stops[i];

    if (prev.nodeId === curr.nodeId) continue;
    if (!prev.isVisible || !curr.isVisible) continue;
    // Skip duplicate jump alert if both nodes are part of a reported trap loop
    if (trapNodeSet.has(prev.nodeId) && trapNodeSet.has(curr.nodeId)) continue;

    const upwardJumpPx = prev.box.y - curr.box.y;
    const isNewRightColumn = curr.box.x >= prev.box.x + prev.box.width - 16;
    const currPositiveTabIndex =
      (curr.tabIndexAttr !== null && curr.tabIndexAttr > 0) || curr.tabIndex > 0;

    if (
      upwardJumpPx > UPWARD_JUMP_THRESHOLD_PX &&
      (!isNewRightColumn || currPositiveTabIndex)
    ) {
      count++;
      issues.push({
        id: `ORDER-${count}`,
        type: 'focus-order',
        severity: 'warning',
        wcag: 'WCAG 2.4.3',
        title: 'Severe Upward Focus Jump',
        message: `Focus jumped ${Math.round(upwardJumpPx)}px upward from stop #${prev.step} (${prev.selector}, y=${prev.box.y}px) to stop #${curr.step} (${curr.selector}, y=${curr.box.y}px), breaking reading order.`,
        selector: curr.selector,
        stopStep: curr.step,
        suggestedFix:
          'Match DOM source order to the visual layout and avoid positive tabindex or CSS order/positioning that moves focusable elements out of flow.',
        details: {
          fromStep: prev.step,
          fromSelector: prev.selector,
          fromY: prev.box.y,
          toStep: curr.step,
          toSelector: curr.selector,
          toY: curr.box.y,
          upwardJumpPx: Math.round(upwardJumpPx),
        },
      });
    }
  }

  return issues;
}

/**
 * Analyzer 4: Skip Link Check (WCAG 2.4.1 — warning)
 */
export function analyzeSkipLink(walk: WalkResult): AuditIssue[] {
  const skip = walk.skipLink;

  if (!skip.found) {
    return [
      {
        id: 'SKIP-1',
        type: 'skip-link',
        severity: 'warning',
        wcag: 'WCAG 2.4.1',
        title: 'Missing Skip Link',
        message:
          skip.failureReason ??
          'No skip link ("Skip to main content") was found within the first 2 Tab stops.',
        selector: walk.stops[0]?.selector ?? 'body',
        stopStep: walk.stops[0]?.step,
        suggestedFix:
          'Add <a class="skip-link" href="#main-content">Skip to main content</a> as the first Tab stop linking to <main id="main-content" tabindex="-1">.',
        details: {
          found: false,
        },
      },
    ];
  }

  if (!skip.landedInMainOrTarget) {
    return [
      {
        id: 'SKIP-1',
        type: 'skip-link',
        severity: 'warning',
        wcag: 'WCAG 2.4.1',
        title: 'Broken Skip Link',
        message:
          skip.failureReason ??
          `Skip link "${skip.accessibleName || skip.selector}" did not move focus into <main> or target "${skip.targetSelector ?? ''}".`,
        selector: skip.selector ?? 'a',
        stopStep: skip.stopStep ?? undefined,
        suggestedFix:
          'Verify the skip link href matches an existing <main id="..."> element with tabindex="-1" so pressing Enter transfers keyboard focus.',
        details: {
          href: skip.href,
          targetSelector: skip.targetSelector,
          landedSelector: skip.landedSelector,
        },
      },
    ];
  }

  // If the skip link appeared after stop #2, allow up to stop #6 only when all preceding stops are cookie/consent banner controls
  if (skip.stopStep !== null && skip.stopStep > 2) {
    const preceding = walk.stops.filter((s) => s.step < skip.stopStep!);
    const withinCookieWindow =
      skip.stopStep <= 6 &&
      preceding.length > 0 &&
      preceding.every((s) => isCookieBannerStop(s));

    if (!withinCookieWindow) {
      return [
        {
          id: 'SKIP-1',
          type: 'skip-link',
          severity: 'warning',
          wcag: 'WCAG 2.4.1',
          title: 'Skip Link Too Late in Tab Order',
          message: `Skip link "${skip.accessibleName || skip.selector}" appeared at Tab stop #${skip.stopStep} instead of within the first 2 Tab stops.`,
          selector: skip.selector ?? 'a',
          stopStep: skip.stopStep,
          suggestedFix:
            'Move the skip link to the top of the document so it is reached within the first 2 Tab stops (or immediately after a cookie consent banner).',
          details: {
            stopStep: skip.stopStep,
          },
        },
      ];
    }
  }

  return [];
}

/**
 * Analyzer 5: Unreachable Clickable Elements (WCAG 2.1.1 — warning)
 */
export function analyzeUnreachableClickables(walk: WalkResult): {
  issues: AuditIssue[];
  unreachableElements: InteractiveCandidate[];
} {
  const visitedNodeIds = new Set(walk.stops.map((s) => s.nodeId));
  const unreachableElements: InteractiveCandidate[] = [];
  const issues: AuditIssue[] = [];

  for (const candidate of walk.interactiveCandidates) {
    if (!candidate.isVisible) continue;
    if (visitedNodeIds.has(candidate.nodeId)) continue;

    // If a trap cut the Tab walk short, only flag elements that are inherently not keyboard-focusable
    // so we don't falsely report normal native buttons sitting downstream of the trap.
    if (walk.trap?.detected || walk.reachedMaxSteps) {
      const keyboardFocusable = candidate.isNativelyFocusable || candidate.tabIndex >= 0;
      if (keyboardFocusable) continue;
    }

    unreachableElements.push(candidate);
    issues.push({
      id: `UNREACH-${unreachableElements.length}`,
      type: 'unreachable',
      severity: 'warning',
      wcag: 'WCAG 2.1.1',
      title: 'Unreachable Clickable Element',
      message: `Visible clickable <${candidate.tag}> (${candidate.matchedBy}) "${candidate.accessibleName || candidate.selector}" was never reached during the Tab walk.`,
      selector: candidate.selector,
      suggestedFix:
        'Use a native <button> or <a href="..."> element, or add tabindex="0" along with Enter/Space keyboard handlers.',
      details: {
        tag: candidate.tag,
        role: candidate.role,
        matchedBy: candidate.matchedBy,
        tabIndex: candidate.tabIndex,
        box: candidate.box,
      },
    });
  }

  return { issues, unreachableElements };
}

/**
 * Analyzer 6: Missing Accessible Name (WCAG 4.1.2 — error)
 */
export function analyzeMissingAccessibleName(walk: WalkResult): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const seenNodeIds = new Set<number>();
  let count = 0;

  for (const stop of walk.stops) {
    if (seenNodeIds.has(stop.nodeId)) continue;
    seenNodeIds.add(stop.nodeId);

    // Skip outer-host missing-name for native media players (<video>/<audio controls>),
    // but still require <iframe> to provide a title or aria-label.
    if (stop.delegatesFocusHost && stop.tag !== 'iframe') continue;

    if (stop.accessibleName.trim() === '') {
      count++;
      issues.push({
        id: `NAME-${count}`,
        type: 'missing-name',
        severity: 'error',
        wcag: 'WCAG 4.1.2',
        title: 'Missing Accessible Name',
        message: `Tab stop #${stop.step} (<${stop.tag}> "${stop.selector}") has no accessible name.`,
        selector: stop.selector,
        stopStep: stop.step,
        suggestedFix:
          'Add a visible <label for="...">, aria-label, or aria-labelledby attribute.',
        details: {
          tag: stop.tag,
          role: stop.role,
        },
      });
    }
  }

  return issues;
}

/**
 * Run all six keyboard accessibility analyzers on a WalkResult and assemble the AuditReport.
 */
export function analyzeWalk(
  walk: WalkResult,
  options: Pick<AuditOptions, 'maxSteps' | 'failOn'>,
): AuditReport {
  const trapIssues = analyzeKeyboardTrap(walk);
  const invisibleFocusIssues = analyzeInvisibleFocus(walk);
  const missingNameIssues = analyzeMissingAccessibleName(walk);
  const focusOrderIssues = analyzeFocusOrder(walk);
  const skipLinkIssues = analyzeSkipLink(walk);
  const { issues: unreachableIssues, unreachableElements } =
    analyzeUnreachableClickables(walk);

  const issues: AuditIssue[] = [
    ...trapIssues,
    ...invisibleFocusIssues,
    ...missingNameIssues,
    ...focusOrderIssues,
    ...skipLinkIssues,
    ...unreachableIssues,
  ];

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  const passed =
    options.failOn === 'none'
      ? true
      : options.failOn === 'warning'
        ? errors + warnings === 0
        : errors === 0;
  const uniqueStops = new Set(walk.stops.map((s) => s.nodeId)).size;

  return {
    tool: 'tabcheck',
    version: TABCHECK_VERSION,
    url: walk.url,
    pageTitle: walk.pageTitle,
    timestamp: new Date().toISOString(),
    viewport: walk.viewport,
    maxSteps: options.maxSteps,
    wcagCriteria: [
      'WCAG 2.1.1 Keyboard',
      'WCAG 2.1.2 No Keyboard Trap',
      'WCAG 2.4.1 Bypass Blocks',
      'WCAG 2.4.3 Focus Order',
      'WCAG 2.4.7 Focus Visible',
      'WCAG 4.1.2 Name, Role, Value',
    ],
    summary: {
      totalStops: walk.stops.length,
      uniqueStops,
      errors,
      warnings,
      passed,
      failOn: options.failOn,
      trapDetected: walk.trap?.detected === true,
      skipLinkPassed: walk.skipLink.found && walk.skipLink.landedInMainOrTarget,
      unreachableCount: unreachableElements.length,
    },
    stops: walk.stops,
    issues,
    unreachableElements,
    skipLink: walk.skipLink,
    trap: walk.trap,
  };
}
