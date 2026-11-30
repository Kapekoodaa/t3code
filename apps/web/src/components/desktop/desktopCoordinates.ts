export function desktopPoint(
  clientX: number,
  clientY: number,
  bounds: { left: number; top: number; width: number; height: number },
  display: { width: number; height: number },
) {
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  const x = (clientX - bounds.left) / bounds.width;
  const y = (clientY - bounds.top) / bounds.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return {
    x: Math.min(display.width - 1, Math.floor(x * display.width)),
    y: Math.min(display.height - 1, Math.floor(y * display.height)),
  };
}
