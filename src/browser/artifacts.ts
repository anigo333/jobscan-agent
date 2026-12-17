import type { ScreenshotCapture } from "./transport-protocol.js";

export interface ScreenshotArtifactWriter {
  writeScreenshot(name: string, bytes: Buffer): Promise<string>;
}

export function writeBrowserScreenshot(
  store: ScreenshotArtifactWriter,
  capture: ScreenshotCapture,
): Promise<string> {
  return store.writeScreenshot(capture.name, capture.bytes);
}
