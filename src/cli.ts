#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Command } from 'commander';
import pc from 'picocolors';
import type { FailOnSeverity, ViewportSize } from './types.js';
import { TABCHECK_VERSION } from './auditor/analyzers.js';
import { formatTerminalReport } from './auditor/reporters.js';
import { runAudit } from './index.js';

export function parseViewport(raw: string): ViewportSize {
  const match = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!match) {
    throw new Error(
      `Invalid --viewport value "${raw}". Expected WxH format (e.g., 1280x800).`,
    );
  }
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (width < 320 || height < 240 || width > 7680 || height > 4320) {
    throw new Error(
      `Viewport dimensions out of range (${width}x${height}). Expected width 320..7680 and height 240..4320.`,
    );
  }
  return { width, height };
}

export function parseMaxSteps(raw: string): number {
  const value = Number.parseInt(raw.trim(), 10);
  if (!/^\d+$/.test(raw.trim()) || Number.isNaN(value) || value < 1 || value > 2000) {
    throw new Error(
      `Invalid --max-steps value "${raw}". Expected an integer between 1 and 2000.`,
    );
  }
  return value;
}

export function parseFailOn(raw: string): FailOnSeverity {
  const normalized = raw.trim().toLowerCase();
  if (normalized !== 'error' && normalized !== 'warning' && normalized !== 'none') {
    throw new Error(
      `Invalid --fail-on value "${raw}". Expected "error", "warning", or "none".`,
    );
  }
  return normalized;
}

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name('tabcheck')
    .description(
      'Audit live webpages for real-world keyboard accessibility failures and generate a visual Focus Map PNG.',
    )
    .version(TABCHECK_VERSION)
    .argument('<url-or-local-html>', 'Target URL (http/https/file) or path to a local HTML file')
    .option('--out <dir>', 'Output directory for focus-map.png, report.json, and report.md', './tabcheck-report')
    .option('--max-steps <n>', 'Max Tab stops before stopping', '150')
    .option('--viewport <WxH>', 'Browser viewport size (e.g. 1280x800)', '1280x800')
    .option('--fail-on <severity>', 'Exit with code 1 on "error", "warning", or "none"', 'error')
    .option('--skip-screenshot', 'Skip focus-map.png generation for ultra-fast runs', false)
    .action(async (target: string, opts: {
      out: string;
      maxSteps: string;
      viewport: string;
      failOn: string;
      skipScreenshot: boolean;
    }) => {
      try {
        const viewport = parseViewport(opts.viewport);
        const maxSteps = parseMaxSteps(opts.maxSteps);
        const failOn = parseFailOn(opts.failOn);

        const { report, outputFiles } = await runAudit({
          target,
          outDir: opts.out,
          maxSteps,
          viewport,
          failOn,
          skipScreenshot: Boolean(opts.skipScreenshot),
        });

        process.stdout.write(formatTerminalReport(report, outputFiles));

        if (!report.summary.passed) {
          process.exitCode = 1;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`${pc.red(pc.bold('tabcheck error:'))} ${message}\n`);
        process.exitCode = 1;
      }
    });

  return program;
}

function isDirectRun(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const invokedPath = path.resolve(process.argv[1]);
  return selfPath === invokedPath;
}

if (isDirectRun()) {
  const program = createCliProgram();
  await program.parseAsync(process.argv);
}
