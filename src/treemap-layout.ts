export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Tile<T> extends Rect {
  item: T;
}

// Squarify positive weights in the actual viewport aspect ratio. Each strip
// consumes area from the remaining rectangle, preserving measured proportions.
export function squarify<T>(
  items: readonly T[],
  weight: (item: T) => number,
  bounds: Rect,
): Tile<T>[] {
  const remaining = { ...bounds };
  const sorted = items.map(item => ({ item, area: weight(item) }))
    .filter(({ area }) => Number.isFinite(area) && area > 0)
    .sort((a, b) => b.area - a.area);
  if (!sorted.length || bounds.width <= 0 || bounds.height <= 0) return [];

  const scale = bounds.width * bounds.height / sorted.reduce((total, item) => total + item.area, 0);
  for (const item of sorted) item.area *= scale;

  const tiles: Tile<T>[] = [];
  for (let start = 0; start < sorted.length;) {
    const vertical = remaining.width >= remaining.height;
    const side = vertical ? remaining.height : remaining.width;
    const sideSquared = side * side;
    let end = start + 1;
    let area = sorted[start].area;
    let worst = aspect(sideSquared, area, area, area);
    for (; end < sorted.length; end++) {
      const candidate = area + sorted[end].area;
      const ratio = aspect(sideSquared, candidate, sorted[start].area, sorted[end].area);
      if (ratio > worst) break;
      area = candidate;
      worst = ratio;
    }

    const thickness = end === sorted.length
      ? (vertical ? remaining.width : remaining.height)
      : area / side;
    let offset = 0;
    for (let index = start; index < end; index++) {
      const { item, area: itemArea } = sorted[index];
      const length = side * (itemArea / area);
      tiles.push(vertical
        ? { item, x: remaining.x, y: remaining.y + offset, width: thickness, height: length }
        : { item, x: remaining.x + offset, y: remaining.y, width: length, height: thickness });
      offset += length;
    }
    if (vertical) {
      remaining.x += thickness;
      remaining.width -= thickness;
    } else {
      remaining.y += thickness;
      remaining.height -= thickness;
    }
    start = end;
  }
  return tiles;
}

function aspect(sideSquared: number, area: number, largest: number, smallest: number): number {
  return Math.max(sideSquared * largest / (area * area), area * area / (sideSquared * smallest));
}
