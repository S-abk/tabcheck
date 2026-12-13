import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import type {
  AuditOptions,
  BoundingBox,
  FocusStyles,
  InteractiveCandidate,
  PixelDiffResult,
  SkipLinkCheck,
  TabStop,
  TrapDetection,
  WalkResult,
} from '../types.js';
import { comparePngBuffers, compareRegionPixels, decodePng, type DecodedImage } from './pixel.js';

export const DELEGATED_HOST_TRAP_THRESHOLD = 12;
const TRANSITION_SETTLE_CAP_MS = 220;

interface ActiveElementSnapshot {
  isBodyOrRoot: boolean;
  nodeId: number;
  selector: string;
  tag: string;
  role: string | null;
  accessibleName: string;
  href: string | null;
  tabIndex: number;
  tabIndexAttr: number | null;
  box: BoundingBox;
  viewportBox: BoundingBox;
  scrollX: number;
  scrollY: number;
  isFixed: boolean;
  isVisible: boolean;
  isClipped: boolean;
  preFocusStyles: FocusStyles | null;
  focusedStyles: FocusStyles;
  delegatesFocusHost: boolean;
}

interface InitialPageScan {
  pageTitle: string;
  documentSize: { width: number; height: number };
  interactiveCandidates: InteractiveCandidate[];
  totalFocusableOnPage: number;
}

/**
 * Resolve a CLI target (URL or local HTML file path) into a Playwright-navigable URL.
 */
export function resolveTargetUrl(target: string): string {
  const trimmed = target.trim();
  if (/^(https?|file):\/\//i.test(trimmed)) {
    return trimmed;
  }

  const absPath = path.resolve(trimmed);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Target file not found: ${absPath}`);
  }
  return pathToFileURL(absPath).href;
}

/**
 * Determine whether a TabStop looks like a skip link.
 */
export function isSkipLinkCandidate(
  stop: Pick<TabStop, 'tag' | 'role' | 'accessibleName' | 'href' | 'selector'>,
): boolean {
  const isLinkLike =
    stop.tag === 'a' ||
    stop.role === 'link' ||
    stop.tag === 'button' ||
    stop.role === 'button';
  if (!isLinkLike) return false;

  const name = stop.accessibleName.trim().toLowerCase();
  if (/\bskip\s+(to|past|over|navigation|nav|main|content|header)\b/.test(name)) {
    return true;
  }
  if (/^(jump|go)\s+to\s+(main|content)\b/.test(name)) {
    return true;
  }
  if (stop.href && /^#(main|content|main-content|primary|skip)/i.test(stop.href.trim())) {
    return true;
  }
  if (/skip[-_]?link|skipnav/i.test(stop.selector)) {
    return true;
  }
  return false;
}

/**
 * Determine whether a TabStop belongs to a cookie/consent banner preceding the main header.
 */
export function isCookieBannerStop(
  stop: Pick<TabStop, 'accessibleName' | 'selector' | 'href'>,
): boolean {
  const haystack = `${stop.accessibleName} ${stop.selector} ${stop.href ?? ''}`.toLowerCase();
  return /\b(cookie|cookies|consent|gdpr|privacy|accept|reject|decline|manage\s+preferences|cookie[-_]?banner)\b/.test(
    haystack,
  );
}

/**
 * Find a skip link candidate within the standard first 2 Tab stops, or up to the first 6 stops
 * when every preceding stop belongs to a cookie/consent banner.
 */
export function findSkipLinkCandidate<
  T extends Pick<TabStop, 'tag' | 'role' | 'accessibleName' | 'href' | 'selector'>,
>(stops: T[]): T | undefined {
  const firstTwo = stops.slice(0, 2);
  const directMatch = firstTwo.find((s) => isSkipLinkCandidate(s));
  if (directMatch) return directMatch;

  const extendedWindow = stops.slice(0, 6);
  for (let i = 2; i < extendedWindow.length; i++) {
    if (isSkipLinkCandidate(extendedWindow[i])) {
      const precedingAllCookie = extendedWindow
        .slice(0, i)
        .every((prev) => isCookieBannerStop(prev));
      if (precedingAllCookie) {
        return extendedWindow[i];
      }
      return undefined;
    }
  }

  return undefined;
}

/**
 * Detect a repeating cycle of length 1..3 at the end of a nodeId history.
 * Delegated hosts (cross-origin iframes, native video/audio controls) require a higher
 * consecutive repeat count before flagging a 1-element trap.
 */
export function detectCycleTail(
  nodeIds: number[],
  options?: { delegatedNodeIds?: Set<number> },
): { cycleLength: number; cycleNodeIds: number[] } | null {
  const len = nodeIds.length;
  if (len === 0) return null;

  // Check length 1: same element stuck across consecutive observations
  const lastId = nodeIds[len - 1];
  const minRepeats = options?.delegatedNodeIds?.has(lastId)
    ? DELEGATED_HOST_TRAP_THRESHOLD
    : 3;

  if (len >= minRepeats) {
    let allSame = true;
    for (let i = len - minRepeats; i < len; i++) {
      if (nodeIds[i] !== lastId) {
        allSame = false;
        break;
      }
    }
    if (allSame) {
      return { cycleLength: 1, cycleNodeIds: [lastId] };
    }
  }

  // Check length 2 or 3: sequence repeated at least twice back-to-back
  for (const k of [2, 3]) {
    if (len < k * 2) continue;
    const secondHalf = nodeIds.slice(len - k);
    const firstHalf = nodeIds.slice(len - k * 2, len - k);

    // Ensure elements inside the cycle are distinct so a 1-cycle isn't misread as a 2-cycle
    if (new Set(secondHalf).size !== k) continue;

    let matches = true;
    for (let i = 0; i < k; i++) {
      if (firstHalf[i] !== secondHalf[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return { cycleLength: k, cycleNodeIds: secondHalf };
    }
  }

  return null;
}

async function navigateAndWait(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  try {
    await page.waitForLoadState('networkidle', { timeout: 8000 });
  } catch {
    // Pages with persistent connections or polling may never reach networkidle; proceed gracefully.
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function installInPageHelpers(page: Page): Promise<InitialPageScan> {
  return page.evaluate(() => {
    const win = window as unknown as Record<string, unknown>;
    const idMap = new WeakMap<Element, number>();
    const preStylesMap = new Map<number, FocusStyles>();
    let nextId = 1;

    function getNodeId(el: Element): number {
      let id = idMap.get(el);
      if (id === undefined) {
        id = nextId++;
        idMap.set(el, id);
      }
      return id;
    }

    function escapeCss(str: string): string {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(str);
      }
      return str.replace(/([^\w-])/g, '\\$1');
    }

    function getRootFor(el: Element): Document | ShadowRoot {
      const root = el.getRootNode();
      if (root instanceof ShadowRoot || root instanceof Document) {
        return root;
      }
      return el.ownerDocument || document;
    }

    function getComputedStyleFor(el: Element): CSSStyleDeclaration {
      const view = el.ownerDocument?.defaultView || window;
      return view.getComputedStyle(el);
    }

    function buildUniqueSelectorInRoot(el: Element): string {
      const root = getRootFor(el);
      const tag = el.tagName.toLowerCase();

      if (el.id) {
        const idSel = `#${escapeCss(el.id)}`;
        try {
          if (root.querySelectorAll(idSel).length === 1) {
            return idSel;
          }
        } catch {
          // fall through
        }
      }

      const dataTestId = el.getAttribute('data-testid');
      if (dataTestId) {
        const testSel = `${tag}[data-testid="${escapeCss(dataTestId)}"]`;
        try {
          if (root.querySelectorAll(testSel).length === 1) {
            return testSel;
          }
        } catch {
          // fall through
        }
      }

      const parts: string[] = [];
      let current: Element | null = el;
      let depth = 0;

      while (current && current.nodeType === Node.ELEMENT_NODE && depth < 6) {
        const cTag = current.tagName.toLowerCase();
        if (cTag === 'html' || cTag === 'body') {
          parts.unshift(cTag);
          break;
        }

        if (current.id) {
          const idSel = `#${escapeCss(current.id)}`;
          parts.unshift(idSel);
          const candidate = parts.join(' > ');
          try {
            if (root.querySelectorAll(candidate).length === 1) {
              return candidate;
            }
          } catch {
            // continue
          }
          break;
        }

        let segment = cTag;
        const classes = Array.from(current.classList)
          .filter((c) => c.length > 0 && c.length <= 32 && !/^\d/.test(c))
          .slice(0, 2);
        if (classes.length > 0) {
          segment += classes.map((c) => `.${escapeCss(c)}`).join('');
        }

        const parent: Element | null = current.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (child) => child.tagName === current!.tagName,
          );
          if (siblings.length > 1) {
            const idx = siblings.indexOf(current) + 1;
            segment += `:nth-of-type(${idx})`;
          }
        }

        parts.unshift(segment);
        const candidate = parts.join(' > ');
        try {
          if (root.querySelectorAll(candidate).length === 1) {
            return candidate;
          }
        } catch {
          // continue
        }

        current = parent;
        depth++;
      }

      return parts.join(' > ') || tag;
    }

    function isHiddenFromAria(node: Element, stopAt: Element): boolean {
      let cur: Element | null = node;
      while (cur && cur !== stopAt) {
        if (cur.getAttribute('aria-hidden') === 'true') {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    }

    function collectSlottedAccessibleText(rootEl: Element): string {
      const parts: string[] = [];

      function walkNode(node: Node, depth: number): void {
        if (depth > 16) return;

        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent?.trim();
          if (text) parts.push(text);
          return;
        }

        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const elem = node as Element;
        const tag = elem.tagName.toLowerCase();

        if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') {
          return;
        }

        if (elem.getAttribute('aria-hidden') === 'true') {
          return;
        }

        if (tag !== 'slot') {
          const cs = getComputedStyleFor(elem);
          if (
            cs.display === 'none' ||
            cs.visibility === 'hidden' ||
            cs.visibility === 'collapse'
          ) {
            return;
          }
        }

        if (tag === 'slot') {
          const slotEl = elem as HTMLSlotElement;
          const assigned =
            typeof slotEl.assignedNodes === 'function'
              ? slotEl.assignedNodes({ flatten: true })
              : [];
          const targets = assigned.length > 0 ? assigned : Array.from(elem.childNodes);
          for (const child of targets) {
            walkNode(child, depth + 1);
          }
          return;
        }

        if (elem !== rootEl) {
          const aLabel = elem.getAttribute('aria-label')?.trim();
          if (aLabel) {
            parts.push(aLabel);
            return;
          }

          if (tag === 'img') {
            const alt = elem.getAttribute('alt')?.trim();
            if (alt) parts.push(alt);
            return;
          }

          if (tag === 'svg') {
            const titleEl = Array.from(elem.children).find(
              (c) => c.tagName.toLowerCase() === 'title',
            );
            const titleText = titleEl?.textContent?.trim();
            if (titleText) {
              parts.push(titleText);
              return;
            }
          }
        }

        if (elem !== rootEl && elem.shadowRoot) {
          for (const child of Array.from(elem.shadowRoot.childNodes)) {
            walkNode(child, depth + 1);
          }
          return;
        }

        for (const child of Array.from(elem.childNodes)) {
          walkNode(child, depth + 1);
        }
      }

      walkNode(rootEl, 0);
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    }

    function getAccessibleName(el: Element): string {
      const root = getRootFor(el);
      const doc = el.ownerDocument || document;

      // 1. aria-labelledby
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => {
            const ref =
              ('getElementById' in root && typeof root.getElementById === 'function'
                ? root.getElementById(id)
                : null) ?? doc.getElementById(id);
            return ref?.textContent?.trim() ?? '';
          })
          .filter(Boolean)
          .join(' ');
        if (text) return text.replace(/\s+/g, ' ').slice(0, 120);
      }

      // 2. aria-label
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim()) {
        return ariaLabel.trim().replace(/\s+/g, ' ').slice(0, 120);
      }

      // 3. <input type="image" alt="..."> (ACCNAME 1.2)
      const isInput = el.tagName === 'INPUT';
      if (isInput && (el as HTMLInputElement).type?.toLowerCase() === 'image') {
        const alt = el.getAttribute('alt')?.trim();
        if (alt) return alt.replace(/\s+/g, ' ').slice(0, 120);
      }

      // 4. Associated <label> (via .labels, label[for], or closest <label>)
      const isFormField =
        el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA';

      if (isFormField) {
        const labels = (el as HTMLInputElement).labels;
        if (labels && labels.length > 0) {
          const joined = Array.from(labels)
            .map((l) => l.textContent?.trim() ?? '')
            .filter(Boolean)
            .join(' ');
          if (joined) return joined.replace(/\s+/g, ' ').slice(0, 120);
        }

        if (el.id) {
          try {
            const label =
              root.querySelector(`label[for="${escapeCss(el.id)}"]`) ??
              doc.querySelector(`label[for="${escapeCss(el.id)}"]`);
            if (label?.textContent?.trim()) {
              return label.textContent.trim().replace(/\s+/g, ' ').slice(0, 120);
            }
          } catch {
            // ignore selector errors
          }
        }
      }

      const parentLabel = el.closest('label');
      if (parentLabel && parentLabel.textContent?.trim()) {
        return parentLabel.textContent.trim().replace(/\s+/g, ' ').slice(0, 120);
      }

      // 5. Input button/submit/reset value
      if (
        isInput &&
        ['submit', 'button', 'reset'].includes((el as HTMLInputElement).type?.toLowerCase() ?? '')
      ) {
        const val = (el as HTMLInputElement).value?.trim();
        if (val) return val.slice(0, 120);
      }

      // 6. Non-form elements: slotted projection, direct text, non-hidden img[alt], descendant [aria-label], svg title
      if (!isFormField) {
        if (el.querySelector('slot')) {
          const slottedText = collectSlottedAccessibleText(el);
          if (slottedText) {
            return slottedText.slice(0, 120);
          }
        }

        const htmlEl = el as HTMLElement;
        const inner = (htmlEl.innerText || el.textContent || '').trim();
        if (inner) {
          return inner.replace(/\s+/g, ' ').slice(0, 120);
        }

        // Collect ALL non-empty img[alt] descendants not hidden from aria
        const imgs = Array.from(el.querySelectorAll('img[alt]:not([aria-hidden="true"])'));
        const imgAlts = imgs
          .filter((img) => !isHiddenFromAria(img, el))
          .map((img) => img.getAttribute('alt')?.trim() ?? '')
          .filter(Boolean);
        if (imgAlts.length > 0) {
          return imgAlts.join(' ').replace(/\s+/g, ' ').slice(0, 120);
        }

        // Descendant [aria-label] (e.g. <button><span><svg aria-label="Submit Search">...)
        const labelledDescendants = Array.from(
          el.querySelectorAll('[aria-label]:not([aria-hidden="true"])'),
        );
        const descLabels = labelledDescendants
          .filter((d) => !isHiddenFromAria(d, el))
          .map((d) => d.getAttribute('aria-label')?.trim() ?? '')
          .filter(Boolean);
        if (descLabels.length > 0) {
          return descLabels.join(' ').replace(/\s+/g, ' ').slice(0, 120);
        }

        // Non-hidden <svg><title>
        const svgTitles = Array.from(el.querySelectorAll('svg title'));
        for (const t of svgTitles) {
          if (!isHiddenFromAria(t, el) && t.textContent?.trim()) {
            return t.textContent.trim().replace(/\s+/g, ' ').slice(0, 120);
          }
        }
      }

      const placeholder = el.getAttribute('placeholder')?.trim();
      if (placeholder) return placeholder.slice(0, 120);

      const title = el.getAttribute('title')?.trim();
      if (title) return title.slice(0, 120);

      return '';
    }

    function getFocusStyles(el: Element): FocusStyles {
      const cs = getComputedStyleFor(el);
      return {
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineColor: cs.outlineColor,
        boxShadow: cs.boxShadow,
        borderColor: cs.borderColor,
        backgroundColor: cs.backgroundColor,
        color: cs.color,
        textDecorationLine: cs.textDecorationLine,
      };
    }

    function getVisibilityInfo(
      el: Element,
      offsetX = 0,
      offsetY = 0,
    ): {
      isVisible: boolean;
      isClipped: boolean;
      isFixed: boolean;
      rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
    } {
      const rawRect = el.getBoundingClientRect();
      const rect = {
        left: rawRect.left + offsetX,
        top: rawRect.top + offsetY,
        right: rawRect.right + offsetX,
        bottom: rawRect.bottom + offsetY,
        width: rawRect.width,
        height: rawRect.height,
      };
      const cs = getComputedStyleFor(el);

      const hiddenByStyle =
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        cs.visibility === 'collapse' ||
        parseFloat(cs.opacity) === 0;

      const hasSize = rect.width > 0 && rect.height > 0;

      // Detect CSS visually-hidden / sr-only clipping
      const clipStr = cs.clip || '';
      const clipPath = cs.clipPath || '';
      let isClipped =
        (rect.width <= 1 && rect.height <= 1) ||
        /rect\(\s*0(px)?\s*,\s*0(px)?\s*,\s*0(px)?\s*,\s*0(px)?\s*\)/i.test(clipStr) ||
        /inset\(\s*50%\s*\)/i.test(clipPath);

      let isFixed = cs.position === 'fixed' || cs.position === 'sticky';

      // Check ancestor overflow clipping & fixed positioning (including across shadow hosts)
      let ancestor: Element | null = el.parentElement;
      if (!ancestor) {
        const root = el.getRootNode();
        if (root instanceof ShadowRoot) {
          ancestor = root.host;
        }
      }

      while (ancestor && ancestor !== document.documentElement) {
        const acs = getComputedStyleFor(ancestor);
        if (acs.position === 'fixed' || acs.position === 'sticky') {
          isFixed = true;
        }
        if (
          acs.display === 'none' ||
          acs.visibility === 'hidden' ||
          parseFloat(acs.opacity) === 0
        ) {
          return { isVisible: false, isClipped: true, isFixed, rect };
        }
        if (
          acs.overflow === 'hidden' ||
          acs.overflow === 'clip' ||
          acs.overflowX === 'hidden' ||
          acs.overflowY === 'hidden'
        ) {
          const aRaw = ancestor.getBoundingClientRect();
          const aRect = {
            left: aRaw.left + offsetX,
            top: aRaw.top + offsetY,
            right: aRaw.right + offsetX,
            bottom: aRaw.bottom + offsetY,
            width: aRaw.width,
            height: aRaw.height,
          };
          if (aRect.width <= 1 || aRect.height <= 1) {
            isClipped = true;
          } else if (
            rect.right <= aRect.left ||
            rect.left >= aRect.right ||
            rect.bottom <= aRect.top ||
            rect.top >= aRect.bottom
          ) {
            isClipped = true;
          }
        }
        let nextAncestor: Element | null = ancestor.parentElement;
        if (!nextAncestor) {
          const aRoot = ancestor.getRootNode();
          if (aRoot instanceof ShadowRoot) {
            nextAncestor = aRoot.host;
          }
        }
        ancestor = nextAncestor;
      }

      const isOffscreen =
        rect.left + window.scrollX + rect.width <= 0 ||
        rect.top + window.scrollY + rect.height <= 0;

      const isVisible = !hiddenByStyle && hasSize && !isClipped && !isOffscreen;
      return { isVisible, isClipped: isClipped || isOffscreen, isFixed, rect };
    }

    function findAssociatedVisibleLabel(
      inputEl: HTMLInputElement,
      offsetX: number,
      offsetY: number,
    ): Element | null {
      const candidates: Element[] = [];
      if (inputEl.labels) {
        for (const lbl of Array.from(inputEl.labels)) {
          candidates.push(lbl);
        }
      }
      const closest = inputEl.closest('label');
      if (closest && !candidates.includes(closest)) {
        candidates.push(closest);
      }
      if (inputEl.id) {
        const root = getRootFor(inputEl);
        try {
          const byFor = root.querySelector(`label[for="${escapeCss(inputEl.id)}"]`);
          if (byFor && !candidates.includes(byFor)) {
            candidates.push(byFor);
          }
        } catch {
          // ignore
        }
      }
      if (
        inputEl.nextElementSibling &&
        inputEl.nextElementSibling.tagName === 'LABEL' &&
        !candidates.includes(inputEl.nextElementSibling)
      ) {
        candidates.push(inputEl.nextElementSibling);
      }

      for (const lbl of candidates) {
        const vis = getVisibilityInfo(lbl, offsetX, offsetY);
        if (vis.isVisible) {
          return lbl;
        }
      }
      return null;
    }

    function resolveDeepActiveElement(): {
      el: Element | null;
      hosts: Element[];
      offsetX: number;
      offsetY: number;
      delegatesFocusHost: boolean;
    } {
      let current: Element | null = document.activeElement;
      const hosts: Element[] = [];
      let offsetX = 0;
      let offsetY = 0;

      while (current && hosts.length < 10) {
        // 1. Open Shadow DOM piercing
        if (
          current.shadowRoot &&
          current.shadowRoot.activeElement &&
          current.shadowRoot.activeElement !== current
        ) {
          hosts.push(current);
          current = current.shadowRoot.activeElement;
          continue;
        }

        // 2. Same-origin <iframe> piercing
        if (current.tagName === 'IFRAME') {
          try {
            const iframeDoc = (current as HTMLIFrameElement).contentDocument;
            const innerActive = iframeDoc?.activeElement;
            if (
              innerActive &&
              innerActive !== iframeDoc?.body &&
              innerActive !== iframeDoc?.documentElement
            ) {
              const r = current.getBoundingClientRect();
              offsetX += r.left;
              offsetY += r.top;
              hosts.push(current);
              current = innerActive;
              continue;
            }
          } catch {
            // Cross-origin iframe: cannot pierce
          }
          break;
        }

        break;
      }

      const delegatesFocusHost =
        current !== null &&
        (current.tagName === 'IFRAME' ||
          ((current.tagName === 'VIDEO' || current.tagName === 'AUDIO') &&
            current.hasAttribute('controls')));

      return { el: current, hosts, offsetX, offsetY, delegatesFocusHost };
    }

    function isNativelyFocusable(el: Element): boolean {
      const tag = el.tagName.toLowerCase();
      if (tag === 'a' || tag === 'area') return el.hasAttribute('href');
      if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
        return (
          !el.hasAttribute('disabled') &&
          (tag !== 'input' || (el as HTMLInputElement).type !== 'hidden')
        );
      }
      if (tag === 'summary' || tag === 'iframe') return true;
      if (el.getAttribute('contenteditable') === 'true') return true;
      return false;
    }

    // Ensure nothing is focused before taking pre-focus baseline styles
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }

    // Collect all potentially focusable elements and snapshot their unfocused styles
    const focusableQuery = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      'summary',
      'iframe',
      '[tabindex]',
      '[contenteditable="true"]',
      '[onclick]',
      '[role="button"]',
      '[role="link"]',
    ].join(', ');

    const allCandidates = Array.from(document.querySelectorAll(focusableQuery));
    let totalFocusableOnPage = 0;

    for (const el of allCandidates) {
      const nid = getNodeId(el);
      preStylesMap.set(nid, getFocusStyles(el));

      const vis = getVisibilityInfo(el);
      const tabAttr = el.getAttribute('tabindex');
      const parsedTab = tabAttr !== null ? Number.parseInt(tabAttr, 10) : null;
      const focusableByTab =
        (parsedTab !== null && !Number.isNaN(parsedTab) && parsedTab >= 0) ||
        (parsedTab === null && isNativelyFocusable(el));

      if (focusableByTab && (vis.isVisible || /skip/i.test(getAccessibleName(el)))) {
        totalFocusableOnPage++;
      }
    }

    // Collect interactive clickable candidates for unreachable-clickable analysis
    const clickableSelectors: Array<{ query: string; label: string }> = [
      { query: '[role="button"]', label: '[role="button"]' },
      { query: '[role="link"]', label: '[role="link"]' },
      { query: '[onclick]', label: '[onclick]' },
    ];

    const seenClickableIds = new Set<number>();
    const interactiveCandidates: InteractiveCandidate[] = [];

    for (const { query, label } of clickableSelectors) {
      const nodes = Array.from(document.querySelectorAll(query));
      for (const el of nodes) {
        const nid = getNodeId(el);
        if (seenClickableIds.has(nid)) continue;
        if (
          el.hasAttribute('disabled') ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.getAttribute('aria-hidden') === 'true'
        ) {
          continue;
        }
        const vis = getVisibilityInfo(el);
        if (!vis.isVisible) continue;

        seenClickableIds.add(nid);
        interactiveCandidates.push({
          nodeId: nid,
          selector: buildUniqueSelectorInRoot(el),
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role'),
          accessibleName: getAccessibleName(el),
          tabIndex: (el as HTMLElement).tabIndex,
          isNativelyFocusable: isNativelyFocusable(el),
          box: {
            x: Math.round(vis.rect.left + window.scrollX),
            y: Math.round(vis.rect.top + window.scrollY),
            width: Math.round(vis.rect.width),
            height: Math.round(vis.rect.height),
          },
          isVisible: vis.isVisible,
          matchedBy: label,
        });
      }
    }

    // Store helpers on window for subsequent steps
    win.__tabcheck = {
      getNodeId,
      buildUniqueSelectorInRoot,
      getAccessibleName,
      getFocusStyles,
      getComputedStyleFor,
      getVisibilityInfo,
      findAssociatedVisibleLabel,
      resolveDeepActiveElement,
      preStylesMap,
    };

    const docEl = document.documentElement;
    const body = document.body;
    const docWidth = Math.max(
      docEl.scrollWidth,
      body ? body.scrollWidth : 0,
      window.innerWidth,
    );
    const docHeight = Math.max(
      docEl.scrollHeight,
      body ? body.scrollHeight : 0,
      window.innerHeight,
    );

    return {
      pageTitle: document.title || '',
      documentSize: { width: docWidth, height: docHeight },
      interactiveCandidates,
      totalFocusableOnPage,
    };
  });
}

async function captureActiveElement(page: Page): Promise<ActiveElementSnapshot> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __tabcheck: {
        getNodeId: (el: Element) => number;
        buildUniqueSelectorInRoot: (el: Element) => string;
        getAccessibleName: (el: Element) => string;
        getFocusStyles: (el: Element) => FocusStyles;
        getComputedStyleFor: (el: Element) => CSSStyleDeclaration;
        getVisibilityInfo: (
          el: Element,
          offsetX?: number,
          offsetY?: number,
        ) => {
          isVisible: boolean;
          isClipped: boolean;
          isFixed: boolean;
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        };
        findAssociatedVisibleLabel: (
          inputEl: HTMLInputElement,
          offsetX: number,
          offsetY: number,
        ) => Element | null;
        resolveDeepActiveElement: () => {
          el: Element | null;
          hosts: Element[];
          offsetX: number;
          offsetY: number;
          delegatesFocusHost: boolean;
        };
        preStylesMap: Map<number, FocusStyles>;
      };
      __tabcheckCurrentDeepEl?: Element | null;
      __tabcheckVisualTarget?: Element | null;
    };

    const tc = win.__tabcheck;
    const resolved = tc.resolveDeepActiveElement();
    const active = resolved.el;

    if (!active || active === document.body || active === document.documentElement) {
      win.__tabcheckCurrentDeepEl = null;
      win.__tabcheckVisualTarget = null;
      return {
        isBodyOrRoot: true,
        nodeId: 0,
        selector: active ? active.tagName.toLowerCase() : 'body',
        tag: active ? active.tagName.toLowerCase() : 'body',
        role: null,
        accessibleName: '',
        href: null,
        tabIndex: -1,
        tabIndexAttr: null,
        box: { x: 0, y: 0, width: 0, height: 0 },
        viewportBox: { x: 0, y: 0, width: 0, height: 0 },
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        isFixed: false,
        isVisible: false,
        isClipped: false,
        preFocusStyles: null,
        focusedStyles: {
          outlineStyle: 'none',
          outlineWidth: '0px',
          outlineColor: 'rgba(0, 0, 0, 0)',
          boxShadow: 'none',
          borderColor: 'rgba(0, 0, 0, 0)',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          color: 'rgb(0, 0, 0)',
          textDecorationLine: 'none',
        },
        delegatesFocusHost: false,
      };
    }

    const nodeId = tc.getNodeId(active);
    let vis = tc.getVisibilityInfo(active, resolved.offsetX, resolved.offsetY);
    let visualEl: Element = active;

    // Peer-styled opacity:0 or sr-only checkboxes/radios: delegate visual target to visible <label>
    if (active.tagName === 'INPUT') {
      const inputEl = active as HTMLInputElement;
      const inputType = (inputEl.type || '').toLowerCase();
      if (inputType === 'checkbox' || inputType === 'radio') {
        const cs = tc.getComputedStyleFor(inputEl);
        const hiddenSelf =
          parseFloat(cs.opacity) === 0 ||
          vis.isClipped ||
          vis.rect.width <= 2 ||
          vis.rect.height <= 2;

        if (hiddenSelf) {
          const peerLabel = tc.findAssociatedVisibleLabel(
            inputEl,
            resolved.offsetX,
            resolved.offsetY,
          );
          if (peerLabel) {
            visualEl = peerLabel;
            vis = tc.getVisibilityInfo(peerLabel, resolved.offsetX, resolved.offsetY);
          }
        }
      }
    }

    win.__tabcheckCurrentDeepEl = active;
    win.__tabcheckVisualTarget = visualEl;

    const piercedSelector = [...resolved.hosts, active]
      .map((node) => tc.buildUniqueSelectorInRoot(node))
      .join(' >>> ');

    const tabAttr = active.getAttribute('tabindex');
    const parsedTab = tabAttr !== null ? Number.parseInt(tabAttr, 10) : null;

    return {
      isBodyOrRoot: false,
      nodeId,
      selector: piercedSelector,
      tag: active.tagName.toLowerCase(),
      role: active.getAttribute('role'),
      accessibleName: tc.getAccessibleName(active),
      href: active.getAttribute('href'),
      tabIndex: (active as HTMLElement).tabIndex,
      tabIndexAttr: parsedTab !== null && !Number.isNaN(parsedTab) ? parsedTab : null,
      box: {
        x: Math.round(vis.rect.left + window.scrollX),
        y: Math.round(vis.rect.top + window.scrollY),
        width: Math.round(vis.rect.width),
        height: Math.round(vis.rect.height),
      },
      viewportBox: {
        x: vis.rect.left,
        y: vis.rect.top,
        width: vis.rect.width,
        height: vis.rect.height,
      },
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      isFixed: vis.isFixed,
      isVisible: vis.isVisible,
      isClipped: vis.isClipped,
      preFocusStyles: tc.preStylesMap.get(nodeId) ?? null,
      focusedStyles: tc.getFocusStyles(visualEl),
      delegatesFocusHost: resolved.delegatesFocusHost,
    };
  });
}

async function settleFrame(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/**
 * Wait for layout and short CSS transitions/animations (e.g. sliding skip links or
 * floating focus rings like flying-focus) up to a 220ms cap before sampling telemetry.
 */
async function settleAfterTab(page: Page): Promise<void> {
  await page.evaluate(
    (capMs) =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const win = window as unknown as {
              __tabcheck?: {
                resolveDeepActiveElement: () => { el: Element | null };
              };
            };

            const active = win.__tabcheck
              ? win.__tabcheck.resolveDeepActiveElement().el
              : document.activeElement;

            const targets: Element[] = [];
            if (active && active !== document.body && active !== document.documentElement) {
              targets.push(active);
              if (active.parentElement) targets.push(active.parentElement);
            }

            // Include floating focus ring overlays such as flying-focus
            const overlays = document.querySelectorAll(
              '[id*="flying-focus"], [class*="flying-focus"]',
            );
            for (const o of Array.from(overlays)) {
              targets.push(o);
            }

            const runningPromises: Promise<unknown>[] = [];
            for (const target of targets) {
              if (typeof target.getAnimations === 'function') {
                for (const anim of target.getAnimations()) {
                  if (anim.playState === 'running') {
                    const timing = anim.effect?.getTiming?.();
                    const dur =
                      typeof timing?.duration === 'number' ? timing.duration : 0;
                    // Only wait on short finite transitions/animations (skip infinite spinners)
                    if (dur > 0 && dur <= 600 && timing?.iterations !== Infinity) {
                      runningPromises.push(anim.finished.catch(() => undefined));
                    }
                  }
                }
              }
            }

            if (runningPromises.length === 0) {
              resolve();
              return;
            }

            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              requestAnimationFrame(() => resolve());
            };

            const timer = window.setTimeout(finish, capMs);
            Promise.allSettled(runningPromises).then(() => {
              window.clearTimeout(timer);
              finish();
            });
          });
        });
      }),
    TRANSITION_SETTLE_CAP_MS,
  );
}

async function measureFocusVisualDiff(
  page: Page,
  snapshot: ActiveElementSnapshot,
  baselineDecoded: DecodedImage | null,
  viewport: { width: number; height: number },
): Promise<{ pixelDiff: PixelDiffResult | null; preFocusStyles: FocusStyles | null }> {
  if (!snapshot.isVisible || snapshot.delegatesFocusHost) {
    return { pixelDiff: null, preFocusStyles: snapshot.preFocusStyles };
  }

  const pad = 6;
  const vx = Math.max(0, Math.floor(snapshot.viewportBox.x - pad));
  const vy = Math.max(0, Math.floor(snapshot.viewportBox.y - pad));
  const vr = Math.min(
    viewport.width,
    Math.ceil(snapshot.viewportBox.x + snapshot.viewportBox.width + pad),
  );
  const vb = Math.min(
    viewport.height,
    Math.ceil(snapshot.viewportBox.y + snapshot.viewportBox.height + pad),
  );

  const clipWidth = vr - vx;
  const clipHeight = vb - vy;
  if (clipWidth <= 2 || clipHeight <= 2) {
    return { pixelDiff: null, preFocusStyles: snapshot.preFocusStyles };
  }

  const clipRect = { x: vx, y: vy, width: clipWidth, height: clipHeight };

  try {
    // 1. Capture focused bounding-box crop at current scroll offset
    const focusedClipBuf = await page.screenshot({ clip: clipRect });

    // 2. Temporarily blur the innermost focused element without scrolling
    const blurOutcome = await page.evaluate(() => {
      const win = window as unknown as {
        __tabcheckCurrentDeepEl?: Element | null;
        __tabcheckBlurTarget?: Element | null;
      };
      const el = win.__tabcheckCurrentDeepEl ?? document.activeElement;
      win.__tabcheckBlurTarget = el;

      if (
        !el ||
        !(el instanceof (el.ownerDocument?.defaultView?.HTMLElement ?? HTMLElement)) ||
        el === document.body ||
        el === document.documentElement
      ) {
        return { blurred: false, connected: false };
      }

      try {
        (el as HTMLElement).blur();
      } catch {
        return { blurred: false, connected: el.isConnected };
      }

      const root = el.getRootNode() as Document | ShadowRoot;
      const rootActive = 'activeElement' in root ? root.activeElement : document.activeElement;
      return {
        blurred: rootActive !== el,
        connected: el.isConnected,
      };
    });

    if (blurOutcome.blurred) {
      await settleFrame(page);

      // 3. Check element survival and capture unfocused styles at identical scroll offset
      const postBlurState = await page.evaluate(() => {
        const win = window as unknown as {
          __tabcheck?: {
            getFocusStyles: (el: Element) => FocusStyles;
            getComputedStyleFor: (el: Element) => CSSStyleDeclaration;
          };
          __tabcheckBlurTarget?: Element | null;
          __tabcheckVisualTarget?: Element | null;
        };
        const el = win.__tabcheckBlurTarget;
        const visualEl = win.__tabcheckVisualTarget ?? el;
        if (!el || !el.isConnected || !visualEl || !visualEl.isConnected) {
          return {
            stillConnected: false,
            stillBlurred: false,
            hiddenPopover: false,
            unfocusedStyles: null as FocusStyles | null,
          };
        }

        const cs = win.__tabcheck
          ? win.__tabcheck.getComputedStyleFor(visualEl)
          : window.getComputedStyle(visualEl);
        const hiddenPopover = cs.display === 'none' || cs.visibility === 'hidden';
        const root = el.getRootNode() as Document | ShadowRoot;
        const rootActive = 'activeElement' in root ? root.activeElement : document.activeElement;
        const stillBlurred = rootActive !== el;
        const unfocusedStyles =
          !hiddenPopover && stillBlurred && win.__tabcheck
            ? win.__tabcheck.getFocusStyles(visualEl)
            : null;
        return {
          stillConnected: true,
          stillBlurred,
          hiddenPopover,
          unfocusedStyles,
        };
      });

      if (
        postBlurState.stillConnected &&
        postBlurState.stillBlurred &&
        !postBlurState.hiddenPopover
      ) {
        // 4. Capture unfocused screenshot crop at identical coordinates
        const unfocusedClipBuf = await page.screenshot({ clip: clipRect });

        // 5. Immediately restore focus to the innermost element without scrolling
        await page.evaluate(() => {
          const win = window as unknown as { __tabcheckBlurTarget?: Element | null };
          const el = win.__tabcheckBlurTarget;
          win.__tabcheckBlurTarget = null;
          if (el && el.isConnected && typeof (el as HTMLElement).focus === 'function') {
            try {
              (el as HTMLElement).focus({ preventScroll: true });
            } catch {
              // ignore restore failure
            }
          }
        });
        await settleFrame(page);

        return {
          pixelDiff: comparePngBuffers(unfocusedClipBuf, focusedClipBuf),
          preFocusStyles: postBlurState.unfocusedStyles ?? snapshot.preFocusStyles,
        };
      }

      // Element disappeared or closed popover on blur — clean up safely and fall back gracefully
      await page.evaluate(() => {
        const win = window as unknown as { __tabcheckBlurTarget?: Element | null };
        const el = win.__tabcheckBlurTarget;
        win.__tabcheckBlurTarget = null;
        if (el && el.isConnected && typeof (el as HTMLElement).focus === 'function') {
          try {
            (el as HTMLElement).focus({ preventScroll: true });
          } catch {
            // ignore
          }
        }
      });
    } else {
      await page.evaluate(() => {
        (window as unknown as { __tabcheckBlurTarget?: Element | null }).__tabcheckBlurTarget = null;
      });
    }

    // Fallback when blur was prevented or element vanished on blur
    if (baselineDecoded) {
      const clipDecoded = decodePng(focusedClipBuf);
      const baseCropX = snapshot.isFixed ? vx : Math.round(vx + snapshot.scrollX);
      const baseCropY = snapshot.isFixed ? vy : Math.round(vy + snapshot.scrollY);
      return {
        pixelDiff: compareRegionPixels(baselineDecoded, clipDecoded, baseCropX, baseCropY),
        preFocusStyles: snapshot.preFocusStyles,
      };
    }

    return { pixelDiff: null, preFocusStyles: snapshot.preFocusStyles };
  } catch {
    try {
      await page.evaluate(() => {
        (window as unknown as { __tabcheckBlurTarget?: Element | null }).__tabcheckBlurTarget = null;
      });
    } catch {
      // ignore
    }
    return { pixelDiff: null, preFocusStyles: snapshot.preFocusStyles };
  }
}

async function testSkipLinkCleanPass(
  browser: Browser,
  url: string,
  viewport: { width: number; height: number },
  candidateStop: TabStop,
): Promise<SkipLinkCheck> {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();

  try {
    await navigateAndWait(page, url);

    // Tab cleanly to the skip link stop
    for (let i = 0; i < candidateStop.step; i++) {
      await page.keyboard.press('Tab');
      await settleAfterTab(page);
    }

    const beforePress = await page.evaluate(() => {
      let el: Element | null = document.activeElement;
      while (el?.shadowRoot?.activeElement && el.shadowRoot.activeElement !== el) {
        el = el.shadowRoot.activeElement;
      }
      if (!el || el === document.body) {
        return { isBody: true, href: null, tag: 'body' };
      }
      return {
        isBody: false,
        href: el.getAttribute('href'),
        tag: el.tagName.toLowerCase(),
      };
    });

    const href = beforePress.href ?? candidateStop.href;
    const targetId = href && href.startsWith('#') && href.length > 1 ? href.slice(1) : null;
    const targetSelector = targetId ? `#${targetId}` : null;

    // Press Enter to activate skip link
    await page.keyboard.press('Enter');
    await settleFrame(page);
    await page.waitForTimeout(60);

    const afterEnter = await page.evaluate(
      ({ targetId: tId, origHref }) => {
        const active = document.activeElement;
        const targetEl = tId ? document.getElementById(tId) : null;
        const mainEl = document.querySelector('main, [role="main"]');

        const isStillSkipLink =
          active !== null &&
          active.tagName.toLowerCase() === 'a' &&
          origHref !== null &&
          active.getAttribute('href') === origHref;

        const isBody = !active || active === document.body || active === document.documentElement;

        const insideTarget = !!(
          active &&
          targetEl &&
          (active === targetEl || targetEl.contains(active))
        );
        const insideMain = !!(
          active &&
          mainEl &&
          (active === mainEl || mainEl.contains(active))
        );

        let landedSelector = 'body';
        if (active && active !== document.body) {
          landedSelector = active.id
            ? `#${active.id}`
            : active.tagName.toLowerCase();
        }

        return {
          targetExists: targetEl !== null,
          mainExists: mainEl !== null,
          isStillSkipLink,
          isBody,
          insideTarget,
          insideMain,
          landedSelector,
        };
      },
      { targetId, origHref: href },
    );

    if (targetId && !afterEnter.targetExists) {
      return {
        found: true,
        stopStep: candidateStop.step,
        selector: candidateStop.selector,
        accessibleName: candidateStop.accessibleName,
        href,
        targetSelector,
        activated: true,
        landedInMainOrTarget: false,
        landedSelector: afterEnter.landedSelector,
        failureReason: `Skip link targets "${targetSelector}", which does not exist in the DOM.`,
      };
    }

    if (
      !afterEnter.isStillSkipLink &&
      !afterEnter.isBody &&
      (afterEnter.insideTarget || afterEnter.insideMain)
    ) {
      return {
        found: true,
        stopStep: candidateStop.step,
        selector: candidateStop.selector,
        accessibleName: candidateStop.accessibleName,
        href,
        targetSelector,
        activated: true,
        landedInMainOrTarget: true,
        landedSelector: afterEnter.landedSelector,
        failureReason: null,
      };
    }

    // If focus moved to body because target lacks tabindex="-1", check whether the next Tab lands inside target/<main>
    if (afterEnter.isBody && (afterEnter.targetExists || afterEnter.mainExists)) {
      await page.keyboard.press('Tab');
      await settleFrame(page);

      const afterNextTab = await page.evaluate(
        ({ targetId: tId }) => {
          const active = document.activeElement;
          const targetEl = tId ? document.getElementById(tId) : null;
          const mainEl = document.querySelector('main, [role="main"]');
          const insideTarget = !!(
            active &&
            targetEl &&
            (active === targetEl || targetEl.contains(active))
          );
          const insideMain = !!(
            active &&
            mainEl &&
            (active === mainEl || mainEl.contains(active))
          );
          const landedSelector =
            active && active !== document.body
              ? active.id
                ? `#${active.id}`
                : active.tagName.toLowerCase()
              : 'body';
          return { insideTarget, insideMain, landedSelector };
        },
        { targetId },
      );

      if (afterNextTab.insideTarget || afterNextTab.insideMain) {
        return {
          found: true,
          stopStep: candidateStop.step,
          selector: candidateStop.selector,
          accessibleName: candidateStop.accessibleName,
          href,
          targetSelector,
          activated: true,
          landedInMainOrTarget: true,
          landedSelector: afterNextTab.landedSelector,
          failureReason: null,
        };
      }
    }

    const reason = afterEnter.isStillSkipLink
      ? 'Pressing Enter left focus stuck on the skip link instead of moving to main content.'
      : `Pressing Enter moved focus to "${afterEnter.landedSelector}" instead of <main> or "${targetSelector ?? 'target'}".`;

    return {
      found: true,
      stopStep: candidateStop.step,
      selector: candidateStop.selector,
      accessibleName: candidateStop.accessibleName,
      href,
      targetSelector,
      activated: true,
      landedInMainOrTarget: false,
      landedSelector: afterEnter.landedSelector,
      failureReason: reason,
    };
  } finally {
    await context.close();
  }
}

/**
 * Walk a webpage using real keyboard Tab events in headless Chromium and collect
 * focus telemetry, pixel diffs, trap diagnostics, and skip-link verification.
 */
export async function walkPage(options: AuditOptions): Promise<WalkResult> {
  const url = resolveTargetUrl(options.target);
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({
      viewport: options.viewport,
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();

    await navigateAndWait(page, url);
    const initialScan = await installInPageHelpers(page);

    // Capture baseline unfocused full-page screenshot (used for Focus Map & fallback)
    const baselineScreenshot = options.skipScreenshot
      ? null
      : await page.screenshot({ fullPage: true });
    const baselineDecoded = baselineScreenshot ? decodePng(baselineScreenshot) : null;

    const stops: TabStop[] = [];
    const visitedNodeIds = new Set<number>();
    const delegatedNodeIds = new Set<number>();
    const nodeHistory: number[] = [];
    const selectorByNodeId = new Map<number, string>();

    let trap: TrapDetection | null = null;
    let wrappedNaturally = false;
    let reachedMaxSteps = false;
    let consecutiveBodySteps = 0;

    for (let step = 1; step <= options.maxSteps; step++) {
      await page.keyboard.press('Tab');
      await settleAfterTab(page);

      const snapshot = await captureActiveElement(page);

      if (snapshot.isBodyOrRoot) {
        consecutiveBodySteps++;
        if (stops.length > 0 && consecutiveBodySteps >= 2) {
          wrappedNaturally = true;
          break;
        }
        continue;
      }

      consecutiveBodySteps = 0;

      if (snapshot.delegatesFocusHost) {
        delegatedNodeIds.add(snapshot.nodeId);
      }

      // Detect natural full-page wrap-around back to the first visited element
      if (
        stops.length >= 2 &&
        snapshot.nodeId === stops[0].nodeId &&
        (visitedNodeIds.size >= Math.max(2, initialScan.totalFocusableOnPage - 1) ||
          visitedNodeIds.size >= 4)
      ) {
        wrappedNaturally = true;
        break;
      }

      const isConsecutiveDelegatedRepeat =
        snapshot.delegatesFocusHost &&
        stops.length > 0 &&
        stops[stops.length - 1].nodeId === snapshot.nodeId;

      if (!isConsecutiveDelegatedRepeat) {
        // Compute scroll-invariant before/after pixel diff & unfocused styles on first visit to each node
        let pixelDiff: PixelDiffResult | null;
        let preFocusStyles: FocusStyles | null = snapshot.preFocusStyles;

        if (visitedNodeIds.has(snapshot.nodeId)) {
          const prevVisit = stops.find((s) => s.nodeId === snapshot.nodeId);
          pixelDiff = prevVisit?.pixelDiff ?? null;
          preFocusStyles = prevVisit?.preFocusStyles ?? snapshot.preFocusStyles;
        } else {
          const measured = await measureFocusVisualDiff(
            page,
            snapshot,
            baselineDecoded,
            options.viewport,
          );
          pixelDiff = measured.pixelDiff;
          preFocusStyles = measured.preFocusStyles;
        }

        const stop: TabStop = {
          step: stops.length + 1,
          nodeId: snapshot.nodeId,
          selector: snapshot.selector,
          tag: snapshot.tag,
          role: snapshot.role,
          accessibleName: snapshot.accessibleName,
          href: snapshot.href,
          tabIndex: snapshot.tabIndex,
          tabIndexAttr: snapshot.tabIndexAttr,
          box: snapshot.box,
          isVisible: snapshot.isVisible,
          isClipped: snapshot.isClipped,
          preFocusStyles,
          focusedStyles: snapshot.focusedStyles,
          pixelDiff,
          ...(snapshot.delegatesFocusHost ? { delegatesFocusHost: true } : {}),
        };

        stops.push(stop);
      }

      visitedNodeIds.add(snapshot.nodeId);
      nodeHistory.push(snapshot.nodeId);
      selectorByNodeId.set(snapshot.nodeId, snapshot.selector);

      // Check for a 1-3 element keyboard trap cycle while other interactive elements remain unvisited
      const cycle = detectCycleTail(nodeHistory, { delegatedNodeIds });
      const unvisitedFocusable = Math.max(0, initialScan.totalFocusableOnPage - visitedNodeIds.size);
      const unvisitedInteractive = initialScan.interactiveCandidates.filter(
        (c) => !visitedNodeIds.has(c.nodeId),
      ).length;
      const remainingUnvisited = Math.max(unvisitedFocusable, unvisitedInteractive);

      if (
        cycle &&
        remainingUnvisited > 0 &&
        !(
          cycle.cycleLength === visitedNodeIds.size &&
          initialScan.totalFocusableOnPage <= cycle.cycleLength
        )
      ) {
        const cycleSet = new Set(cycle.cycleNodeIds);
        const cycleSelectors = cycle.cycleNodeIds.map((id) => selectorByNodeId.get(id) ?? 'unknown');
        const firstOccurrenceIdx = stops.findIndex((s) => cycleSet.has(s.nodeId));

        // 1. Test Shift+Tab reversal
        let shiftTabEscaped = false;
        const revAttempts = delegatedNodeIds.has(cycle.cycleNodeIds[0])
          ? DELEGATED_HOST_TRAP_THRESHOLD
          : cycle.cycleLength + 2;
        for (let r = 0; r < revAttempts; r++) {
          await page.keyboard.press('Shift+Tab');
          await settleFrame(page);
          const revSnap = await captureActiveElement(page);
          if (!revSnap.isBodyOrRoot && !cycleSet.has(revSnap.nodeId)) {
            shiftTabEscaped = true;
            break;
          }
        }

        // If Shift+Tab escaped, Tab forward back into the trapped widget so Escape is tested from inside the trap
        if (shiftTabEscaped) {
          for (let f = 0; f < cycle.cycleLength + 2; f++) {
            await page.keyboard.press('Tab');
            await settleFrame(page);
            const fwdSnap = await captureActiveElement(page);
            if (!fwdSnap.isBodyOrRoot && cycleSet.has(fwdSnap.nodeId)) {
              break;
            }
          }
        }

        // 2. Test pressing Escape
        let escapeBrokeTrap = false;
        await page.keyboard.press('Escape');
        await settleFrame(page);
        await page.waitForTimeout(50);

        const afterEsc = await captureActiveElement(page);
        if (!afterEsc.isBodyOrRoot && !cycleSet.has(afterEsc.nodeId)) {
          escapeBrokeTrap = true;
        } else {
          for (let f = 0; f < cycle.cycleLength + 2; f++) {
            await page.keyboard.press('Tab');
            await settleFrame(page);
            const postEscSnap = await captureActiveElement(page);
            if (postEscSnap.isBodyOrRoot || !cycleSet.has(postEscSnap.nodeId)) {
              escapeBrokeTrap = true;
              break;
            }
          }
        }

        trap = {
          detected: true,
          cycleSelectors,
          cycleNodeIds: cycle.cycleNodeIds,
          cycleStartStep:
            firstOccurrenceIdx >= 0
              ? stops[firstOccurrenceIdx].step
              : stops[stops.length - 1]?.step ?? 1,
          shiftTabEscaped,
          escapeBrokeTrap,
          unvisitedInteractiveCount: remainingUnvisited,
        };

        // Trim redundant repeated cycle tail entries (only if duplicates were pushed to stops)
        const trimCount = cycle.cycleLength === 1 ? 2 : cycle.cycleLength;
        if (!delegatedNodeIds.has(cycle.cycleNodeIds[0]) && stops.length > trimCount) {
          stops.splice(stops.length - trimCount, trimCount);
        }

        break;
      }

      if (step === options.maxSteps) {
        reachedMaxSteps = true;
      }
    }

    await context.close();

    // Perform clean-pass Skip Link check (first 2 stops, or up to 6 when preceded solely by cookie banner stops)
    const skipCandidate = findSkipLinkCandidate(stops);
    let skipLink: SkipLinkCheck;

    if (!skipCandidate) {
      skipLink = {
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
      };
    } else {
      skipLink = await testSkipLinkCleanPass(browser, url, options.viewport, skipCandidate);
    }

    return {
      url,
      pageTitle: initialScan.pageTitle,
      viewport: options.viewport,
      documentSize: initialScan.documentSize,
      stops,
      interactiveCandidates: initialScan.interactiveCandidates,
      totalFocusableOnPage: initialScan.totalFocusableOnPage,
      trap,
      skipLink,
      reachedMaxSteps,
      wrappedNaturally,
      baselineScreenshot: options.skipScreenshot ? null : baselineScreenshot,
    };
  } finally {
    await browser.close();
  }
}
