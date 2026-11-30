import { describe, expect, it } from "vite-plus/test";
import { desktopPoint } from "./desktopCoordinates";

describe("desktopPoint", () => {
  it("maps scaled previews into display-local pixels, including edges and off-canvas input", () => {
    const bounds = { left: 100, top: 50, width: 640, height: 360 };
    const display = { width: 1920, height: 1080 };
    expect(desktopPoint(420, 230, bounds, display)).toEqual({ x: 960, y: 540 });
    expect(desktopPoint(740, 410, bounds, display)).toEqual({ x: 1919, y: 1079 });
    expect(desktopPoint(99, 50, bounds, display)).toBeNull();
    expect(desktopPoint(100, 411, bounds, display)).toBeNull();
    expect(desktopPoint(100, 50, { ...bounds, width: 0 }, display)).toBeNull();
  });
});
