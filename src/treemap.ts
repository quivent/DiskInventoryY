import { squarify, type Rect } from "./treemap-layout";

interface TileData {
  name: string;
  path: string;
  size: number;
  pending: boolean;
}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const thresholds = [1, MiB, 100 * MiB, GiB, 10 * GiB, Number.POSITIVE_INFINITY];
const rootHues = [210, 211, 213, 217, 221];
const nestedHues = [187, 163, 39];
const lightnesses = [43, 40, 37, 34, 30];

function tileFill(ctx: CanvasRenderingContext2D, rect: Rect, data: TileData, depth: number) {
  const size = Math.max(1, data.size);
  const tier = thresholds.findIndex((bound, index) => index > 0 && size < bound) - 1;
  const hue = depth ? nestedHues[depth - 1] : rootHues[tier];
  const saturation = data.pending ? 24 : depth ? 48 : 57;
  const fraction = Math.log(size / thresholds[tier]) / Math.log(thresholds[tier + 1] / thresholds[tier]);
  const light = lightnesses[tier] - 4 * fraction;
  const gradient = ctx.createLinearGradient(rect.x, rect.y, rect.x + rect.width / 2, rect.y + rect.height);
  gradient.addColorStop(0, `hsl(${hue}, ${saturation}%, ${light + 4}%)`);
  gradient.addColorStop(1, `hsl(${hue + 3}, ${saturation}%, ${light - 6}%)`);
  return gradient;
}

export function createTreemap<T>(
  canvas: HTMLCanvasElement,
  describe: (item: T) => TileData,
  childrenOf: (item: T) => readonly T[] | undefined,
  showTooltip: (item: T | undefined, event: MouseEvent) => void,
  open: (item: T) => void,
  actions: (item: T) => void,
  formatSize: (size: number) => string,
) {
  const context = canvas.getContext("2d");
  const targets: Array<Rect & { item: T }> = [];
  let items: readonly T[] = [];
  let framePending = false;

  function schedule() {
    if (!context || framePending) return;
    framePending = true;
    requestAnimationFrame(() => {
      framePending = false;
      const { width, height } = canvas.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const pixelsWide = Math.round(width * scale);
      const pixelsHigh = Math.round(height * scale);
      if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
      if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      targets.length = 0;
      drawLevel(context, items, { x: 0, y: 0, width, height }, 0);
    });
  }

  function drawLevel(ctx: CanvasRenderingContext2D, entries: readonly T[], bounds: Rect, depth: number) {
    const hasBytes = entries.some(item => describe(item).size > 0);
    const tiles = squarify(entries, item => hasBytes ? describe(item).size : 1, bounds);
    for (const tile of tiles) {
      const { x, y, width, height, item } = tile;
      if (width < 2 || height < 2) continue;
      const data = describe(item);
      ctx.beginPath();
      ctx.roundRect(x + 0.65, y + 0.65, width - 1.3, height - 1.3, 3);
      ctx.fillStyle = tileFill(ctx, tile, data, depth);
      ctx.fill();
      if (width >= 28 && height >= 22) {
        ctx.strokeStyle = "#ffffff20";
        ctx.lineWidth = 0.75;
        ctx.stroke();
      }

      targets.push(tile);
      const children = childrenOf(item)?.slice(0, 20);
      const nested = children?.length && depth < 3 && width >= 80 && height >= 72;
      const inset = depth === 0 ? 10 : 6;
      const fontSize = depth === 0 && width >= 150 && height >= 64 ? 16 : depth === 0 ? 13 : 11;
      const header = inset + fontSize + 8;
      if (nested && children) {
        drawLevel(ctx, children, { x: x + 5, y: y + header, width: width - 10, height: height - header - 5 }, depth + 1);
      }
      if (width < 44 || height < 22) continue;

      const size = data.pending ? "Measuring…" : formatSize(data.size);
      const sizeFont = `${depth === 0 ? 12 : 11}px system-ui`;
      const available = width - 2 * inset;
      ctx.font = sizeFont;
      const sizeWidth = ctx.measureText(size).width;
      const inlineSize = nested && available >= sizeWidth + 75;
      ctx.textBaseline = "top";
      ctx.fillStyle = "#fff";
      ctx.font = `650 ${fontSize}px system-ui`;
      ctx.fillText(fitLabel(ctx, data.name, available - (inlineSize ? sizeWidth + 12 : 0)), x + inset, y + inset);
      ctx.fillStyle = "#e4efff";
      ctx.font = sizeFont;
      if (inlineSize) {
        ctx.fillText(size, x + width - inset - sizeWidth, y + inset + (fontSize > 13 ? 2 : 0));
      } else if (!nested && height >= inset + fontSize + 16 && width >= 63) {
        ctx.fillText(size, x + inset, y + inset + fontSize + 4, available);
      }
    }
  }

  function hitTest(event: MouseEvent) {
    const frame = canvas.getBoundingClientRect();
    const x = event.clientX - frame.left;
    const y = event.clientY - frame.top;
    for (let index = targets.length - 1; index >= 0; index--) {
      const tile = targets[index];
      if (x >= tile.x && x < tile.x + tile.width && y >= tile.y && y < tile.y + tile.height) return tile.item;
    }
  }

  canvas.addEventListener("mousemove", event => {
    const item = hitTest(event);
    canvas.style.cursor = item !== undefined && describe(item).path ? "pointer" : "";
    showTooltip(item, event);
  });
  canvas.addEventListener("mouseleave", event => showTooltip(undefined, event));
  canvas.addEventListener("click", event => {
    const item = hitTest(event);
    if (item !== undefined) open(item);
  });
  canvas.addEventListener("contextmenu", event => {
    const item = hitTest(event);
    if (item === undefined) return;
    event.preventDefault();
    showTooltip(undefined, event);
    actions(item);
  });
  const resizeObserver = new ResizeObserver(schedule);
  resizeObserver.observe(canvas);
  window.addEventListener("resize", schedule);

  return (entries: readonly T[]) => {
    items = entries;
    schedule();
  };
}

function fitLabel(ctx: CanvasRenderingContext2D, label: string, width: number): string {
  if (ctx.measureText(label).width <= width) return label;
  const characters = Array.from(label);
  let left = 0;
  let right = characters.length;
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (ctx.measureText(characters.slice(0, middle).join("") + "…").width <= width) left = middle;
    else right = middle - 1;
  }
  return characters.slice(0, left).join("") + "…";
}
