import type { AuditOptions, AuditReport } from './types.js';
import { walkPage } from './auditor/walker.js';
import { analyzeWalk } from './auditor/analyzers.js';
import { writeAuditReports } from './auditor/reporters.js';

export type {
  AuditIssue,
  AuditOptions,
  AuditReport,
  AuditSummary,
  BoundingBox,
  FailOnSeverity,
  FocusStyles,
  InteractiveCandidate,
  IssueSeverity,
  IssueType,
  PixelDiffResult,
  SkipLinkCheck,
  TabStop,
  TrapDetection,
  ViewportSize,
  WalkResult,
} from './types.js';

export {
  walkPage,
  resolveTargetUrl,
  detectCycleTail,
  isSkipLinkCandidate,
  isCookieBannerStop,
  findSkipLinkCandidate,
  DELEGATED_HOST_TRAP_THRESHOLD,
} from './auditor/walker.js';
export {
  analyzeWalk,
  analyzeKeyboardTrap,
  analyzeInvisibleFocus,
  analyzeMissingAccessibleName,
  analyzeFocusOrder,
  analyzeSkipLink,
  analyzeUnreachableClickables,
  hasVisibleStyleChange,
  hasVisiblePixelChange,
  UPWARD_JUMP_THRESHOLD_PX,
  TABCHECK_VERSION,
} from './auditor/analyzers.js';
export {
  buildFocusMapSvg,
  generateFocusMapPng,
  generateMarkdownReport,
  formatTerminalReport,
  writeAuditReports,
} from './auditor/reporters.js';
export { decodePng, compareRegionPixels, comparePngBuffers } from './auditor/pixel.js';

export interface RunAuditResult {
  report: AuditReport;
  outputFiles: {
    jsonPath: string;
    mdPath: string;
    pngPath: string | null;
  };
}

export async function runAudit(
  input: Partial<AuditOptions> & { target: string },
): Promise<RunAuditResult> {
  const options: AuditOptions = {
    target: input.target,
    outDir: input.outDir ?? './tabcheck-report',
    maxSteps: input.maxSteps ?? 150,
    viewport: input.viewport ?? { width: 1280, height: 800 },
    failOn: input.failOn ?? 'error',
    skipScreenshot: input.skipScreenshot ?? false,
  };

  const walk = await walkPage(options);
  const report = analyzeWalk(walk, {
    maxSteps: options.maxSteps,
    failOn: options.failOn,
  });

  const outputFiles = await writeAuditReports(
    report,
    walk.baselineScreenshot,
    options.outDir,
    options.skipScreenshot,
  );

  return { report, outputFiles };
}
