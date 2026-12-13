export type IssueType =
  | 'trap'
  | 'invisible-focus'
  | 'missing-name'
  | 'focus-order'
  | 'skip-link'
  | 'unreachable';

export type IssueSeverity = 'error' | 'warning';

export type FailOnSeverity = 'error' | 'warning' | 'none';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface AuditOptions {
  target: string;
  outDir: string;
  maxSteps: number;
  viewport: ViewportSize;
  failOn: FailOnSeverity;
  skipScreenshot: boolean;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FocusStyles {
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  boxShadow: string;
  borderColor: string;
  backgroundColor: string;
  color: string;
  textDecorationLine: string;
}

export interface PixelDiffResult {
  compared: boolean;
  changedPixels: number;
  totalPixels: number;
  changeRatio: number;
}

export interface TabStop {
  step: number;
  nodeId: number;
  selector: string;
  tag: string;
  role: string | null;
  accessibleName: string;
  href: string | null;
  tabIndex: number;
  tabIndexAttr: number | null;
  box: BoundingBox;
  isVisible: boolean;
  isClipped: boolean;
  preFocusStyles: FocusStyles | null;
  focusedStyles: FocusStyles;
  pixelDiff: PixelDiffResult | null;
  delegatesFocusHost?: boolean;
}

export interface InteractiveCandidate {
  nodeId: number;
  selector: string;
  tag: string;
  role: string | null;
  accessibleName: string;
  tabIndex: number;
  isNativelyFocusable: boolean;
  box: BoundingBox;
  isVisible: boolean;
  matchedBy: string;
}

export interface TrapDetection {
  detected: boolean;
  cycleSelectors: string[];
  cycleNodeIds: number[];
  cycleStartStep: number;
  shiftTabEscaped: boolean;
  escapeBrokeTrap: boolean;
  unvisitedInteractiveCount: number;
}

export interface SkipLinkCheck {
  found: boolean;
  stopStep: number | null;
  selector: string | null;
  accessibleName: string | null;
  href: string | null;
  targetSelector: string | null;
  activated: boolean;
  landedInMainOrTarget: boolean;
  landedSelector: string | null;
  failureReason: string | null;
}

export interface WalkResult {
  url: string;
  pageTitle: string;
  viewport: ViewportSize;
  documentSize: { width: number; height: number };
  stops: TabStop[];
  interactiveCandidates: InteractiveCandidate[];
  totalFocusableOnPage: number;
  trap: TrapDetection | null;
  skipLink: SkipLinkCheck;
  reachedMaxSteps: boolean;
  wrappedNaturally: boolean;
  baselineScreenshot: Buffer | null;
}

export interface AuditIssue {
  id: string;
  type: IssueType;
  severity: IssueSeverity;
  wcag: string;
  title: string;
  message: string;
  selector: string;
  stopStep?: number;
  suggestedFix: string;
  details?: Record<string, unknown>;
}

export interface AuditSummary {
  totalStops: number;
  uniqueStops: number;
  errors: number;
  warnings: number;
  passed: boolean;
  failOn: FailOnSeverity;
  trapDetected: boolean;
  skipLinkPassed: boolean;
  unreachableCount: number;
}

export interface AuditReport {
  tool: 'tabcheck';
  version: string;
  url: string;
  pageTitle: string;
  timestamp: string;
  viewport: ViewportSize;
  maxSteps: number;
  wcagCriteria: string[];
  summary: AuditSummary;
  stops: TabStop[];
  issues: AuditIssue[];
  unreachableElements: InteractiveCandidate[];
  skipLink: SkipLinkCheck;
  trap: TrapDetection | null;
}
