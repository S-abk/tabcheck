import fs from 'node:fs/promises';
import path from 'node:path';
import pc from 'picocolors';
import { chromium } from 'playwright';
import type { AuditIssue, AuditReport, TabStop } from '../types.js';
import { decodePng } from './pixel.js';

const LEGEND_HEIGHT = 56;

const COLORS = {
  clean: { stroke: '#16a34a', fill: 'rgba(22, 163, 74, 0.10)', badge: '#16a34a' },
  warning: { stroke: '#d97706', fill: 'rgba(217, 119, 6, 0.14)', badge: '#d97706' },
  error: { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.16)', badge: '#dc2626' },
  unreachable: { stroke: '#9333ea', fill: 'rgba(147, 51, 234, 0.12)', badge: '#9333ea' },
} as const;

type StopVisualStatus = 'clean' | 'warning' | 'error';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMarkdownCell(str: string): string {
  return str
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1)}…`;
}

function classifyStopVisuals(report: AuditReport): {
  statusByStep: Map<number, StopVisualStatus>;
  labelByStep: Map<number, string>;
  jumpToSteps: Set<number>;
  trapNodeIds: Set<number>;
} {
  const statusByStep = new Map<number, StopVisualStatus>();
  const labelByStep = new Map<number, string>();
  const jumpToSteps = new Set<number>();
  const trapNodeIds = new Set<number>(report.trap?.cycleNodeIds ?? []);

  for (const stop of report.stops) {
    statusByStep.set(stop.step, 'clean');
  }

  // Apply warning issues first so errors always take precedence
  for (const issue of report.issues) {
    if (issue.severity !== 'warning' || issue.stopStep === undefined) continue;
    if (statusByStep.get(issue.stopStep) === 'clean') {
      statusByStep.set(issue.stopStep, 'warning');
    }

    let tag: string | null = null;
    if (issue.type === 'skip-link') {
      tag = 'BROKEN SKIP';
    } else if (issue.type === 'focus-order') {
      if (issue.details && typeof issue.details.upwardJumpPx === 'number') {
        jumpToSteps.add(issue.stopStep);
        tag = 'ORDER JUMP';
      } else {
        tag = 'TABINDEX';
      }
    }

    if (tag) {
      const existing = labelByStep.get(issue.stopStep);
      if (!existing) {
        labelByStep.set(issue.stopStep, tag);
      } else if (!existing.includes(tag)) {
        labelByStep.set(issue.stopStep, `${existing} · ${tag}`);
      }
    }
  }

  // Apply error issues (invisible focus, missing accessible name & keyboard traps)
  const noFocusSteps = new Set<number>();
  const noNameSteps = new Set<number>();

  for (const issue of report.issues) {
    if (issue.severity !== 'error' || issue.stopStep === undefined) continue;
    if (issue.type === 'invisible-focus') {
      noFocusSteps.add(issue.stopStep);
    } else if (issue.type === 'missing-name') {
      noNameSteps.add(issue.stopStep);
    }
  }

  for (const step of new Set([...noFocusSteps, ...noNameSteps])) {
    statusByStep.set(step, 'error');
    const missingFocus = noFocusSteps.has(step);
    const missingName = noNameSteps.has(step);
    if (missingFocus && missingName) {
      labelByStep.set(step, 'NO FOCUS / NAME');
    } else if (missingFocus) {
      labelByStep.set(step, 'NO FOCUS');
    } else {
      labelByStep.set(step, 'NO NAME');
    }
  }

  // Mark every stop inside a detected keyboard trap cycle as error
  if (report.trap?.detected) {
    for (const stop of report.stops) {
      if (trapNodeIds.has(stop.nodeId)) {
        statusByStep.set(stop.step, 'error');
        labelByStep.set(stop.step, 'TRAP');
      }
    }
  }

  return { statusByStep, labelByStep, jumpToSteps, trapNodeIds };
}

function buildCurvedArrowPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  curveFactor = 0.14,
): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 4) return '';

  // Trim endpoints slightly so arrows start/end cleanly near box centers without burying badges
  const trimStart = Math.min(14, dist * 0.2);
  const trimEnd = Math.min(18, dist * 0.25);
  const ux = dx / dist;
  const uy = dy / dist;

  const sx = x1 + ux * trimStart;
  const sy = y1 + uy * trimStart;
  const ex = x2 - ux * trimEnd;
  const ey = y2 - uy * trimEnd;

  // Perpendicular control point for a subtle curve
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const offset = Math.min(48, Math.max(10, dist * curveFactor));
  const cx = mx - uy * offset;
  const cy = my + ux * offset;

  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
}

/**
 * Build the SVG overlay markup (boxes, arrows, numbered badges, micro-labels)
 * in page pixel coordinates.
 */
export function buildFocusMapSvg(
  report: AuditReport,
  pageWidth: number,
  pageHeight: number,
): string {
  const { statusByStep, labelByStep, jumpToSteps, trapNodeIds } =
    classifyStopVisuals(report);

  const visibleStops = report.stops.filter(
    (s) => s.box.width > 0 && s.box.height > 0,
  );

  const defs = `
    <defs>
      <marker id="arrow-clean" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${COLORS.clean.stroke}" />
      </marker>
      <marker id="arrow-warning" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${COLORS.warning.stroke}" />
      </marker>
      <marker id="arrow-error" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${COLORS.error.stroke}" />
      </marker>
      <filter id="badge-shadow" x="-30%" y="-30%" width="160%" height="160%">
        <feDropShadow dx="0" dy="1.5" stdDeviation="1.5" flood-color="#0f172a" flood-opacity="0.35" />
      </filter>
    </defs>
  `;

  // 1. Highlight boxes around each visited Tab stop
  const boxElements: string[] = [];
  for (const stop of visibleStops) {
    const status = statusByStep.get(stop.step) ?? 'clean';
    const palette = COLORS[status];
    const x = Math.max(1, stop.box.x - 3);
    const y = Math.max(1, stop.box.y - 3);
    const w = Math.max(6, stop.box.width + 6);
    const h = Math.max(6, stop.box.height + 6);
    const strokeWidth = status === 'clean' ? 2 : 3;

    boxElements.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="${palette.fill}" stroke="${palette.stroke}" stroke-width="${strokeWidth}" />`,
    );
  }

  // 2. Highlight unreachable clickable elements with dashed outlines + "!" badge
  const unreachableElements: string[] = [];
  for (const item of report.unreachableElements) {
    if (item.box.width <= 0 || item.box.height <= 0) continue;
    const x = Math.max(1, item.box.x - 3);
    const y = Math.max(1, item.box.y - 3);
    const w = Math.max(6, item.box.width + 6);
    const h = Math.max(6, item.box.height + 6);
    const badgeX = Math.min(pageWidth - 16, Math.max(16, x + w));
    const badgeY = Math.min(pageHeight - 16, Math.max(16, y));

    unreachableElements.push(`
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5"
              fill="${COLORS.unreachable.fill}" stroke="${COLORS.unreachable.stroke}"
              stroke-width="2.5" stroke-dasharray="6 4" />
        <circle cx="${badgeX}" cy="${badgeY}" r="11" fill="${COLORS.unreachable.badge}" stroke="#ffffff" stroke-width="2" filter="url(#badge-shadow)" />
        <text x="${badgeX}" y="${badgeY + 4}" text-anchor="middle" fill="#ffffff" font-family="Inter, system-ui, -apple-system, sans-serif" font-size="12" font-weight="800">✕</text>
        <g transform="translate(${Math.max(4, Math.min(pageWidth - 96, x))}, ${Math.min(pageHeight - 20, y + h + 4)})">
          <rect x="0" y="0" width="90" height="17" rx="4" fill="${COLORS.unreachable.badge}" stroke="#ffffff" stroke-width="1.2" />
          <text x="45" y="12" text-anchor="middle" fill="#ffffff" font-family="Inter, system-ui, -apple-system, sans-serif" font-size="9.5" font-weight="700" letter-spacing="0.4">UNREACHABLE</text>
        </g>
      </g>
    `);
  }

  // 3. Connecting arrows between consecutive stops
  const arrowElements: string[] = [];
  for (let i = 1; i < visibleStops.length; i++) {
    const prev = visibleStops[i - 1];
    const curr = visibleStops[i];

    const x1 = prev.box.x + prev.box.width / 2;
    const y1 = prev.box.y + prev.box.height / 2;
    const x2 = curr.box.x + curr.box.width / 2;
    const y2 = curr.box.y + curr.box.height / 2;

    const isTrapEdge =
      trapNodeIds.has(prev.nodeId) && trapNodeIds.has(curr.nodeId);
    const isUpwardJump = jumpToSteps.has(curr.step);
    const prevPositive =
      (prev.tabIndexAttr !== null && prev.tabIndexAttr > 0) || prev.tabIndex > 0;

    let edgeStatus: StopVisualStatus = 'clean';
    if (isTrapEdge) {
      edgeStatus = 'error';
    } else if (isUpwardJump || prevPositive) {
      edgeStatus = 'warning';
    } else if (statusByStep.get(curr.step) === 'error') {
      edgeStatus = 'error';
    }

    const color = COLORS[edgeStatus].stroke;
    const dash = isUpwardJump ? 'stroke-dasharray="7 4"' : '';
    const curve = isUpwardJump ? 0.18 : 0.11;
    const d = buildCurvedArrowPath(x1, y1, x2, y2, curve);
    if (!d) continue;

    // White halo behind arrow for legibility over any background
    arrowElements.push(
      `<path d="${d}" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="4.5" stroke-linecap="round" />`,
    );
    arrowElements.push(
      `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.4" ${dash} stroke-linecap="round" marker-end="url(#arrow-${edgeStatus})" />`,
    );
  }

  // Draw explicit red loop-back arrow for keyboard trap cycle
  if (report.trap?.detected && report.trap.cycleNodeIds.length >= 1) {
    const trapStops = report.trap.cycleNodeIds
      .map((nid) => visibleStops.find((s) => s.nodeId === nid))
      .filter((s): s is TabStop => s !== undefined);

    if (trapStops.length >= 2) {
      const last = trapStops[trapStops.length - 1];
      const first = trapStops[0];
      const d = buildCurvedArrowPath(
        last.box.x + last.box.width / 2,
        last.box.y + last.box.height / 2,
        first.box.x + first.box.width / 2,
        first.box.y + first.box.height / 2,
        -0.25,
      );
      if (d) {
        arrowElements.push(
          `<path d="${d}" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="5" stroke-linecap="round" />`,
        );
        arrowElements.push(
          `<path d="${d}" fill="none" stroke="${COLORS.error.stroke}" stroke-width="2.8" stroke-dasharray="6 3" stroke-linecap="round" marker-end="url(#arrow-error)" />`,
        );
      }
    } else if (trapStops.length === 1) {
      const only = trapStops[0];
      const cx = only.box.x + only.box.width + 6;
      const cy = only.box.y + only.box.height / 2;
      const loopPath = `M ${cx} ${cy - 10} C ${cx + 28} ${cy - 26}, ${cx + 28} ${cy + 26}, ${cx} ${cy + 10}`;
      arrowElements.push(
        `<path d="${loopPath}" fill="none" stroke="${COLORS.error.stroke}" stroke-width="2.8" stroke-dasharray="5 3" marker-end="url(#arrow-error)" />`,
      );
    }
  }

  // 4. Numbered badges with simple collision avoidance + status micro-pills
  const placedBadges: Array<{ x: number; y: number }> = [];
  const badgeElements: string[] = [];

  for (const stop of visibleStops) {
    const status = statusByStep.get(stop.step) ?? 'clean';
    const palette = COLORS[status];

    let bx = Math.min(pageWidth - 16, Math.max(16, stop.box.x));
    let by = Math.min(pageHeight - 16, Math.max(16, stop.box.y));

    // Avoid overlapping an already placed badge
    for (let attempt = 0; attempt < 6; attempt++) {
      const collides = placedBadges.some(
        (p) => Math.hypot(p.x - bx, p.y - by) < 24,
      );
      if (!collides) break;
      bx = Math.min(pageWidth - 16, bx + 26);
    }
    placedBadges.push({ x: bx, y: by });

    const stepStr = String(stop.step);
    const radius = stepStr.length >= 3 ? 15 : 13;

    badgeElements.push(`
      <g filter="url(#badge-shadow)">
        <circle cx="${bx}" cy="${by}" r="${radius}" fill="${palette.badge}" stroke="#ffffff" stroke-width="2.2" />
        <text x="${bx}" y="${by + 4}" text-anchor="middle" fill="#ffffff" font-family="Inter, system-ui, -apple-system, sans-serif" font-size="11.5" font-weight="800">${stepStr}</text>
      </g>
    `);

    const label = labelByStep.get(stop.step);
    if (label) {
      const pillW = Math.max(54, label.length * 6.8 + 14);
      const pillX = Math.min(pageWidth - pillW - 4, Math.max(4, bx + radius + 5));
      const pillY = Math.min(pageHeight - 20, Math.max(4, by - 9));
      badgeElements.push(`
        <g filter="url(#badge-shadow)">
          <rect x="${pillX}" y="${pillY}" width="${pillW}" height="18" rx="4" fill="${palette.badge}" stroke="#ffffff" stroke-width="1.3" />
          <text x="${pillX + pillW / 2}" y="${pillY + 12.5}" text-anchor="middle" fill="#ffffff" font-family="Inter, system-ui, -apple-system, sans-serif" font-size="9.5" font-weight="700" letter-spacing="0.4">${escapeXml(label)}</text>
        </g>
      `);
    }
  }

  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${pageHeight}" viewBox="0 0 ${pageWidth} ${pageHeight}">
      ${defs}
      <g id="tabcheck-boxes">${boxElements.join('\n')}</g>
      <g id="tabcheck-unreachable">${unreachableElements.join('\n')}</g>
      <g id="tabcheck-arrows">${arrowElements.join('\n')}</g>
      <g id="tabcheck-badges">${badgeElements.join('\n')}</g>
    </svg>
  `;
}

/**
 * Render the annotated Focus Map PNG by compositing the untouched page screenshot
 * with a non-destructive top legend bar and crisp SVG overlay via headless Chromium.
 */
export async function generateFocusMapPng(
  baselineScreenshot: Buffer,
  report: AuditReport,
  outputPath: string,
): Promise<void> {
  const decoded = decodePng(baselineScreenshot);
  const pageWidth = decoded.width;
  const pageHeight = decoded.height;
  const totalHeight = pageHeight + LEGEND_HEIGHT;

  const svgOverlay = buildFocusMapSvg(report, pageWidth, pageHeight);
  const base64Img = baselineScreenshot.toString('base64');

  const statusText = report.summary.passed ? 'PASS' : 'FAIL';
  const statusBg = report.summary.passed ? '#16a34a' : '#dc2626';
  const displayUrl = escapeXml(truncate(report.url, 64));

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${pageWidth}px;
    height: ${totalHeight}px;
    overflow: hidden;
    background: #0f172a;
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .legend-bar {
    width: ${pageWidth}px;
    height: ${LEGEND_HEIGHT}px;
    background: #0f172a;
    color: #f8fafc;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 20px;
    border-bottom: 2px solid #1e293b;
    gap: 16px;
  }
  .legend-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .brand {
    font-size: 15px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #ffffff;
    white-space: nowrap;
  }
  .brand span {
    color: #38bdf8;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.05em;
    color: #ffffff;
    background: ${statusBg};
  }
  .meta {
    font-size: 12px;
    color: #cbd5e1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .legend-right {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-shrink: 0;
    font-size: 12px;
    font-weight: 600;
    color: #e2e8f0;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 2px solid #ffffff;
    display: inline-block;
  }
  .dot-clean { background: ${COLORS.clean.badge}; }
  .dot-warning { background: ${COLORS.warning.badge}; }
  .dot-error { background: ${COLORS.error.badge}; }
  .dot-unreachable {
    background: transparent;
    border: 2px dashed #c084fc;
    border-radius: 3px;
  }
  .canvas-stage {
    position: relative;
    width: ${pageWidth}px;
    height: ${pageHeight}px;
    background: #ffffff;
  }
  .canvas-stage img {
    display: block;
    width: ${pageWidth}px;
    height: ${pageHeight}px;
  }
  .overlay-layer {
    position: absolute;
    top: 0;
    left: 0;
    width: ${pageWidth}px;
    height: ${pageHeight}px;
    pointer-events: none;
  }
</style>
</head>
<body>
  <div class="legend-bar">
    <div class="legend-left">
      <div class="brand">tab<span>check</span> Focus Map</div>
      <div class="status-pill">${statusText}</div>
      <div class="meta">${report.summary.totalStops} stops · ${report.summary.errors} errors · ${report.summary.warnings} warnings · ${displayUrl}</div>
    </div>
    <div class="legend-right">
      <div class="legend-item"><span class="dot dot-clean"></span>Clean stop</div>
      <div class="legend-item"><span class="dot dot-warning"></span>Focus order / Skip</div>
      <div class="legend-item"><span class="dot dot-error"></span>Focus / Name / Trap</div>
      <div class="legend-item"><span class="dot dot-unreachable"></span>Unreachable</div>
    </div>
  </div>
  <div class="canvas-stage">
    <img src="data:image/png;base64,${base64Img}" alt="Target page screenshot" />
    <div class="overlay-layer">${svgOverlay}</div>
  </div>
</body>
</html>`;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: pageWidth, height: Math.min(totalHeight, 1200) },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    await page.screenshot({
      path: outputPath,
      fullPage: true,
    });
    await context.close();
  } finally {
    await browser.close();
  }
}

/**
 * Generate a clean GitHub-flavored Markdown audit report ready for PR comments.
 */
export function generateMarkdownReport(report: AuditReport): string {
  const statusEmoji = report.summary.passed
    ? report.summary.warnings > 0
      ? '⚠️'
      : '✅'
    : '❌';
  const statusLabel = report.summary.passed
    ? report.summary.warnings > 0
      ? 'Passed with warnings'
      : 'Passed'
    : 'Failed';

  const lines: string[] = [
    `## ${statusEmoji} tabcheck Keyboard Accessibility Report — ${statusLabel}`,
    '',
    `- **Target:** \`${report.url}\``,
    `- **Viewport:** \`${report.viewport.width}x${report.viewport.height}\``,
    `- **Audited at:** ${report.timestamp}`,
    `- **WCAG Criteria:** ${report.wcagCriteria.join(' · ')}`,
    '',
    '### Summary',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Tab stops walked | **${report.summary.totalStops}** (${report.summary.uniqueStops} unique) |`,
    `| Errors | **${report.summary.errors}** |`,
    `| Warnings | **${report.summary.warnings}** |`,
    `| Keyboard trap | ${report.summary.trapDetected ? '❌ Detected' : '✅ None'} |`,
    `| Skip link | ${report.summary.skipLinkPassed ? '✅ Passed' : '⚠️ Failed / Missing'} |`,
    `| Unreachable clickables | ${report.summary.unreachableCount === 0 ? '✅ 0' : `⚠️ ${report.summary.unreachableCount}`} |`,
    '',
  ];

  if (report.issues.length === 0) {
    lines.push(
      '> ✅ **All keyboard accessibility checks passed with 0 errors and 0 warnings.**',
      '',
    );
  } else {
    lines.push(
      '### Detected Issues',
      '',
      '| Severity | Rule | WCAG | Selector | Details & Suggested Fix |',
      '| --- | --- | --- | --- | --- |',
    );

    for (const issue of report.issues) {
      const sev = issue.severity === 'error' ? '🔴 Error' : '🟡 Warning';
      const detailCell = `${escapeMarkdownCell(issue.message)}<br/>**Fix:** ${escapeMarkdownCell(issue.suggestedFix)}`;
      lines.push(
        `| ${sev} | \`${issue.type}\` | ${issue.wcag} | \`${escapeMarkdownCell(issue.selector)}\` | ${detailCell} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    `<details>`,
    `<summary>Tab Order Trace (${report.stops.length} stops)</summary>`,
    '',
    '| # | Selector | Tag / Role | Accessible Name | `tabindex` | Position `(x, y)` |',
    '| ---: | --- | --- | --- | ---: | --- |',
  );

  for (const stop of report.stops) {
    const tagRole = stop.role ? `\`<${stop.tag}>\` (${stop.role})` : `\`<${stop.tag}>\``;
    const name = stop.accessibleName ? escapeMarkdownCell(truncate(stop.accessibleName, 48)) : '_(none)_';
    const tabVal = stop.tabIndexAttr !== null ? String(stop.tabIndexAttr) : String(stop.tabIndex);
    lines.push(
      `| ${stop.step} | \`${escapeMarkdownCell(stop.selector)}\` | ${tagRole} | ${name} | ${tabVal} | \`(${stop.box.x}, ${stop.box.y})\` |`,
    );
  }

  lines.push('', '</details>', '');
  return lines.join('\n');
}

/**
 * Format a concise colorized terminal summary using picocolors.
 */
export function formatTerminalReport(
  report: AuditReport,
  outputFiles: { jsonPath: string; mdPath: string; pngPath: string | null },
): string {
  const lines: string[] = [];

  lines.push('');
  lines.push(
    `${pc.bold(pc.cyan('tabcheck'))} ${pc.dim(`v${report.version}`)} — ${pc.underline(report.url)}`,
  );
  lines.push(
    pc.dim(
      `Viewport ${report.viewport.width}x${report.viewport.height} · ${report.summary.totalStops} Tab stops walked (${report.summary.uniqueStops} unique)`,
    ),
  );
  lines.push(pc.dim(`WCAG: ${report.wcagCriteria.join(' · ')}`));
  lines.push('');

  if (report.issues.length === 0) {
    lines.push(
      `${pc.bgGreen(pc.black(' PASS '))} ${pc.green('All 6 keyboard accessibility checks passed (0 errors, 0 warnings).')}`,
    );
  } else {
    const sorted = [...report.issues].sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
      return (a.stopStep ?? 9999) - (b.stopStep ?? 9999);
    });

    for (const issue of sorted) {
      lines.push(formatSingleTerminalIssue(issue));
    }

    lines.push('');
    const badge = report.summary.passed
      ? pc.bgGreen(pc.black(' PASS '))
      : pc.bgRed(pc.white(' FAIL '));
    const errText =
      report.summary.errors > 0
        ? pc.red(pc.bold(`${report.summary.errors} error${report.summary.errors === 1 ? '' : 's'}`))
        : pc.green('0 errors');
    const warnText =
      report.summary.warnings > 0
        ? pc.yellow(pc.bold(`${report.summary.warnings} warning${report.summary.warnings === 1 ? '' : 's'}`))
        : pc.green('0 warnings');

    lines.push(
      `${badge} ${errText}, ${warnText} ${pc.dim(`(fail-on: ${report.summary.failOn})`)}`,
    );
  }

  lines.push('');
  lines.push(pc.dim('Reports written:'));
  lines.push(`  ${pc.cyan('JSON')}  ${outputFiles.jsonPath}`);
  lines.push(`  ${pc.cyan('MD')}    ${outputFiles.mdPath}`);
  if (outputFiles.pngPath) {
    lines.push(`  ${pc.cyan('PNG')}   ${outputFiles.pngPath}`);
  } else {
    lines.push(`  ${pc.dim('PNG   skipped (--skip-screenshot)')}`);
  }
  lines.push('');

  return lines.join('\n');
}

function formatSingleTerminalIssue(issue: AuditIssue): string {
  const sevTag =
    issue.severity === 'error'
      ? pc.red(pc.bold('ERROR'))
      : pc.yellow(pc.bold('WARN '));
  const stepTag = issue.stopStep !== undefined ? pc.dim(` [stop #${issue.stopStep}]`) : '';
  const wcagTag = pc.magenta(`[${issue.wcag}]`);
  const ruleTag = pc.dim(`(${issue.type})`);

  return [
    `  ${sevTag} ${wcagTag} ${pc.bold(issue.title)} ${ruleTag}${stepTag}`,
    `        ${pc.cyan('Selector:')} ${issue.selector}`,
    `        ${pc.dim(issue.message)}`,
    `        ${pc.green('Fix:')} ${issue.suggestedFix}`,
  ].join('\n');
}

/**
 * Write report.json, report.md, and (unless skipped) focus-map.png to outDir.
 */
export async function writeAuditReports(
  report: AuditReport,
  baselineScreenshot: Buffer | null,
  outDir: string,
  skipScreenshot: boolean,
): Promise<{ jsonPath: string; mdPath: string; pngPath: string | null }> {
  const resolvedDir = path.resolve(outDir);
  await fs.mkdir(resolvedDir, { recursive: true });

  const jsonPath = path.join(resolvedDir, 'report.json');
  const mdPath = path.join(resolvedDir, 'report.md');
  const pngPath = !skipScreenshot && baselineScreenshot
    ? path.join(resolvedDir, 'focus-map.png')
    : null;

  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(mdPath, generateMarkdownReport(report), 'utf8');

  if (pngPath && baselineScreenshot) {
    await generateFocusMapPng(baselineScreenshot, report, pngPath);
  }

  return { jsonPath, mdPath, pngPath };
}
