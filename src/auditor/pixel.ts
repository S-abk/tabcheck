import { PNG } from 'pngjs';
import type { PixelDiffResult } from '../types.js';

export interface DecodedImage {
  width: number;
  height: number;
  data: Buffer;
}

/**
 * Decode a PNG buffer into raw RGBA pixel data.
 */
export function decodePng(buffer: Buffer): DecodedImage {
  const png = PNG.sync.read(buffer);
  return {
    width: png.width,
    height: png.height,
    data: png.data,
  };
}

/**
 * Compare a cropped region of a baseline full-page image against a focused
 * element clip image. Counts pixels whose color changed beyond a small
 * anti-aliasing threshold.
 */
export function compareRegionPixels(
  baseline: DecodedImage,
  focusedClip: DecodedImage,
  cropX: number,
  cropY: number,
  channelDeltaThreshold = 14,
): PixelDiffResult {
  const startX = Math.max(0, Math.round(cropX));
  const startY = Math.max(0, Math.round(cropY));

  const maxWidth = Math.min(focusedClip.width, baseline.width - startX);
  const maxHeight = Math.min(focusedClip.height, baseline.height - startY);

  if (maxWidth <= 0 || maxHeight <= 0) {
    return {
      compared: false,
      changedPixels: 0,
      totalPixels: 0,
      changeRatio: 0,
    };
  }

  let changedPixels = 0;
  const totalPixels = maxWidth * maxHeight;

  for (let y = 0; y < maxHeight; y++) {
    const baseRowOffset = (startY + y) * baseline.width * 4;
    const clipRowOffset = y * focusedClip.width * 4;

    for (let x = 0; x < maxWidth; x++) {
      const bIdx = baseRowOffset + (startX + x) * 4;
      const cIdx = clipRowOffset + x * 4;

      const dr = Math.abs(baseline.data[bIdx] - focusedClip.data[cIdx]);
      const dg = Math.abs(baseline.data[bIdx + 1] - focusedClip.data[cIdx + 1]);
      const db = Math.abs(baseline.data[bIdx + 2] - focusedClip.data[cIdx + 2]);
      const da = Math.abs(baseline.data[bIdx + 3] - focusedClip.data[cIdx + 3]);

      if (
        dr > channelDeltaThreshold ||
        dg > channelDeltaThreshold ||
        db > channelDeltaThreshold ||
        da > channelDeltaThreshold
      ) {
        changedPixels++;
      }
    }
  }

  return {
    compared: true,
    changedPixels,
    totalPixels,
    changeRatio: totalPixels > 0 ? changedPixels / totalPixels : 0,
  };
}

/**
 * Compare two equal-sized PNG buffers directly (useful for testing and
 * direct before/after clip comparisons).
 */
export function comparePngBuffers(
  beforePng: Buffer,
  afterPng: Buffer,
  channelDeltaThreshold = 14,
): PixelDiffResult {
  const before = decodePng(beforePng);
  const after = decodePng(afterPng);
  return compareRegionPixels(before, after, 0, 0, channelDeltaThreshold);
}
