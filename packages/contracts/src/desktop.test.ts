import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { DesktopActBatchInput, DesktopFrame, DesktopStartSessionInput } from "./desktop.ts";

const decodeBatch = Schema.decodeUnknownSync(DesktopActBatchInput);
const decodeStart = Schema.decodeUnknownSync(DesktopStartSessionInput);
const decodeFrame = Schema.decodeUnknownSync(DesktopFrame);

describe("desktop contracts", () => {
  it("accepts a batched click and rejects a point action with no coordinates", () => {
    expect(
      decodeBatch({
        sessionId: "s1",
        actions: [
          { kind: "click", x: 3, y: 4, delayMs: 20 },
          { kind: "type", text: "ok" },
        ],
      }).actions,
    ).toHaveLength(2);
    expect(() => decodeBatch({ sessionId: "s1", actions: [{ kind: "click" }] })).toThrow();
    expect(() =>
      decodeBatch({ sessionId: "s1", actions: [{ kind: "wait", delayMs: 5000 }] }),
    ).toThrow();
  });

  it("locks a session to a display at 30–60 fps", () => {
    expect(
      decodeStart({ displayId: "2", mode: "lockedDisplay", liveFps: 60, ruler: true }).mode,
    ).toBe("lockedDisplay");
    expect(() => decodeStart({ displayId: "2", mode: "lockedDisplay", liveFps: 15 })).toThrow();
  });

  it("round-trips a skipped frame with an empty image", () => {
    expect(
      decodeFrame({
        sessionId: "s1",
        displayId: "2",
        width: 1200,
        height: 800,
        displayWidth: 2560,
        displayHeight: 1440,
        cursorX: 3,
        cursorY: 4,
        humanOverride: false,
        skipped: true,
        tileHash: "abc",
        mimeType: "image/jpeg",
        imageBase64: "",
        activeWindowTitle: "Editor",
        capturedAtMs: 10,
      }).skipped,
    ).toBe(true);
  });
});
