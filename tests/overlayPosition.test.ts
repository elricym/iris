import { describe, expect, test } from "bun:test";
import { computeOverlayPosition, computePointMenuPosition } from "../src/lib/overlayPosition";

describe("computeOverlayPosition", () => {
  const viewport = { width: 1200, height: 800 };

  test("places below trigger with 8px offset and top origin when room is plentiful", () => {
    const res = computeOverlayPosition({
      trigger: { top: 40, left: 200, right: 240, bottom: 70, width: 40, height: 30 },
      overlay: { width: 260, height: 200 },
      viewport,
    });
    expect(res.top).toBe(78);
    expect(res.left).toBe(200);
    expect(res.placement).toBe("bottom-start");
    expect(res.origin).toMatch(/% 0%$/);
    expect(res.maxHeight).toBeGreaterThanOrEqual(200);
  });

  test("flips above trigger and switches origin to bottom when near bottom edge", () => {
    const res = computeOverlayPosition({
      trigger: { top: 720, left: 100, right: 140, bottom: 750, width: 40, height: 30 },
      overlay: { width: 240, height: 220 },
      viewport,
    });
    expect(res.placement.startsWith("top-")).toBe(true);
    expect(res.top).toBe(720 - 8 - 220);
    expect(res.origin).toMatch(/% 100%$/);
  });

  test("clamps horizontally inside 16px viewport padding on right edge", () => {
    const res = computeOverlayPosition({
      trigger: { top: 40, left: 1120, right: 1180, bottom: 70, width: 60, height: 30 },
      overlay: { width: 280, height: 180 },
      viewport,
    });
    expect(res.left).toBe(1200 - 280 - 16);
    expect(res.placement).toBe("bottom-end");
  });

  test("caps maxHeight cleanly on short windows", () => {
    const res = computeOverlayPosition({
      trigger: { top: 40, left: 100, right: 240, bottom: 72, width: 140, height: 32 },
      overlay: { width: 240, height: 500 },
      viewport: { width: 860, height: 360 },
    });
    expect(res.top).toBe(80);
    expect(res.maxHeight).toBe(360 - 16 - 80);
  });
});

describe("computePointMenuPosition", () => {
  const viewport = { width: 1000, height: 700 };

  test("opens down-right from pointer with top-left origin when room allows", () => {
    const res = computePointMenuPosition({
      x: 120,
      y: 140,
      overlay: { width: 180, height: 160 },
      viewport,
    });
    expect(res.left).toBe(120);
    expect(res.top).toBe(140);
    expect(res.placement).toBe("bottom-start");
    expect(res.origin).toBe("0% 0%");
  });

  test("flips up and left near bottom-right corner with 100% 100% origin", () => {
    const res = computePointMenuPosition({
      x: 920,
      y: 640,
      overlay: { width: 180, height: 160 },
      viewport,
    });
    expect(res.left).toBe(920 - 180);
    expect(res.top).toBe(640 - 160);
    expect(res.placement).toBe("top-end");
    expect(res.origin).toBe("100% 100%");
  });
});
