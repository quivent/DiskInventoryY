// WebGPU Treemap Renderer - 60fps GPU-accelerated visualization

export interface TreemapBlock {
  x: number;
  y: number;
  width: number;
  height: number;
  color: [number, number, number, number]; // RGBA 0-1
  depth: number;
  id: number; // For picking/hover
}

// WGSL Shader - ported from Rust gpu_treemap.rs
const SHADER_SOURCE = `
struct VertexInput {
    @location(0) vertex_pos: vec2<f32>,
}

struct InstanceInput {
    @location(1) position: vec2<f32>,
    @location(2) size: vec2<f32>,
    @location(3) color: vec4<f32>,
    @location(4) depth: f32,
    @location(5) id: f32,
}

struct VertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) color: vec4<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) depth: f32,
}

@vertex
fn vs_main(vertex: VertexInput, instance: InstanceInput) -> VertexOutput {
    var out: VertexOutput;

    // Calculate world position
    let world_pos = instance.position + vertex.vertex_pos * instance.size;

    // Convert to clip space (-1 to 1)
    out.clip_position = vec4<f32>(world_pos * 2.0 - 1.0, 0.0, 1.0);
    out.clip_position.y = -out.clip_position.y; // Flip Y for screen coordinates

    out.color = instance.color;
    out.uv = vertex.vertex_pos;
    out.depth = instance.depth;

    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
    // Border effect
    let border = 0.015;
    let edge_x = min(in.uv.x, 1.0 - in.uv.x);
    let edge_y = min(in.uv.y, 1.0 - in.uv.y);
    let edge = min(edge_x, edge_y);

    // Darken edges for depth effect
    let edge_factor = smoothstep(0.0, border, edge);
    let depth_darken = 1.0 - in.depth * 0.12;

    var color = in.color;
    color = vec4<f32>(
        color.r * edge_factor * depth_darken,
        color.g * edge_factor * depth_darken,
        color.b * edge_factor * depth_darken,
        color.a
    );

    // Subtle highlight at top
    let highlight = smoothstep(0.85, 1.0, in.uv.y) * 0.08;
    color = vec4<f32>(
        color.r + highlight,
        color.g + highlight,
        color.b + highlight,
        color.a
    );

    // Inner glow for large blocks
    let glow = smoothstep(0.0, 0.1, edge) * 0.15;
    color = vec4<f32>(
        color.r + glow * 0.5,
        color.g + glow * 0.5,
        color.b + glow * 0.5,
        color.a
    );

    return color;
}
`;

export class GpuTreemap {
  private device: GPUDevice;
  private context: GPUCanvasContext;
  private pipeline: GPURenderPipeline;
  private vertexBuffer: GPUBuffer;
  private instanceBuffer: GPUBuffer;
  private numInstances: number = 0;
  private maxInstances: number = 10000;
  private canvas: HTMLCanvasElement;

  private constructor(
    device: GPUDevice,
    context: GPUCanvasContext,
    pipeline: GPURenderPipeline,
    vertexBuffer: GPUBuffer,
    instanceBuffer: GPUBuffer,
    canvas: HTMLCanvasElement
  ) {
    this.device = device;
    this.context = context;
    this.pipeline = pipeline;
    this.vertexBuffer = vertexBuffer;
    this.instanceBuffer = instanceBuffer;
    this.canvas = canvas;
  }

  static async create(canvas: HTMLCanvasElement): Promise<GpuTreemap> {
    if (!navigator.gpu) {
      throw new Error("WebGPU not supported in this browser");
    }

    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) {
      throw new Error("No GPU adapter found");
    }

    const device = await adapter.requestDevice();

    const context = canvas.getContext("webgpu");
    if (!context) {
      throw new Error("Could not get WebGPU context");
    }

    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({
      device,
      format,
      alphaMode: "premultiplied",
    });

    // Create shader module
    const shaderModule = device.createShaderModule({
      label: "Treemap Shader",
      code: SHADER_SOURCE,
    });

    // Pipeline layout
    const pipelineLayout = device.createPipelineLayout({
      label: "Treemap Pipeline Layout",
      bindGroupLayouts: [],
    });

    // Render pipeline
    const pipeline = device.createRenderPipeline({
      label: "Treemap Pipeline",
      layout: pipelineLayout,
      vertex: {
        module: shaderModule,
        entryPoint: "vs_main",
        buffers: [
          // Vertex buffer (quad corners)
          {
            arrayStride: 8, // 2 floats
            stepMode: "vertex",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x2" },
            ],
          },
          // Instance buffer (per-block data)
          // 10 floats = 40 bytes: pos(2) + size(2) + color(4) + depth(1) + id(1)
          {
            arrayStride: 40,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x2" },  // position
              { shaderLocation: 2, offset: 8, format: "float32x2" },  // size
              { shaderLocation: 3, offset: 16, format: "float32x4" }, // color
              { shaderLocation: 4, offset: 32, format: "float32" },   // depth
              { shaderLocation: 5, offset: 36, format: "float32" },   // id
            ],
          },
        ],
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fs_main",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
        cullMode: "none",
      },
    });

    // Create vertex buffer for unit quad (two triangles)
    const vertices = new Float32Array([
      0.0, 0.0,
      1.0, 0.0,
      1.0, 1.0,
      0.0, 0.0,
      1.0, 1.0,
      0.0, 1.0,
    ]);

    const vertexBuffer = device.createBuffer({
      label: "Vertex Buffer",
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(vertexBuffer, 0, vertices);

    // Create instance buffer (will hold block data)
    // Each instance: 10 floats = 40 bytes (pos 2 + size 2 + color 4 + depth 1 + id 1)
    const instanceBuffer = device.createBuffer({
      label: "Instance Buffer",
      size: 40 * 10000, // 10k blocks max
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    return new GpuTreemap(device, context, pipeline, vertexBuffer, instanceBuffer, canvas);
  }

  updateBlocks(blocks: TreemapBlock[]): void {
    const count = Math.min(blocks.length, this.maxInstances);
    this.numInstances = count;

    if (count === 0) return;

    // Pack block data: pos(2) + size(2) + color(4) + depth(1) + id(1) = 10 floats per instance
    const data = new Float32Array(count * 10);
    for (let i = 0; i < count; i++) {
      const b = blocks[i];
      const offset = i * 10;
      data[offset + 0] = b.x;
      data[offset + 1] = b.y;
      data[offset + 2] = b.width;
      data[offset + 3] = b.height;
      data[offset + 4] = b.color[0];
      data[offset + 5] = b.color[1];
      data[offset + 6] = b.color[2];
      data[offset + 7] = b.color[3];
      data[offset + 8] = b.depth;
      data[offset + 9] = b.id;
    }

    this.device.queue.writeBuffer(this.instanceBuffer, 0, data);
  }

  render(): void {
    const commandEncoder = this.device.createCommandEncoder();

    const textureView = this.context.getCurrentTexture().createView();

    const renderPass = commandEncoder.beginRenderPass({
      colorAttachments: [
        {
          view: textureView,
          clearValue: { r: 0.08, g: 0.08, b: 0.12, a: 1.0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });

    renderPass.setPipeline(this.pipeline);
    renderPass.setVertexBuffer(0, this.vertexBuffer);
    renderPass.setVertexBuffer(1, this.instanceBuffer);
    renderPass.draw(6, this.numInstances);
    renderPass.end();

    this.device.queue.submit([commandEncoder.finish()]);
  }

  resize(width: number, height: number): void {
    this.canvas.width = width;
    this.canvas.height = height;
  }

  getBlockAtPosition(x: number, y: number, blocks: TreemapBlock[]): TreemapBlock | null {
    // Normalize coordinates to 0-1
    const nx = x / this.canvas.width;
    const ny = y / this.canvas.height;

    // Find deepest block containing this point (reverse order for depth priority)
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (nx >= b.x && nx <= b.x + b.width && ny >= b.y && ny <= b.y + b.height) {
        return b;
      }
    }
    return null;
  }
}

// Color utilities - Blue palette based on absolute size
export function sizeToColor(size: number, _total: number): [number, number, number, number] {
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;

  // Shades of blue - darker/more saturated for larger sizes
  if (size >= 10 * GB) return [0.08, 0.20, 0.50, 1.0];      // Deep navy - 10GB+
  if (size >= GB) return [0.12, 0.32, 0.58, 1.0];           // Dark blue - 1GB+
  if (size >= 100 * MB) return [0.18, 0.40, 0.65, 1.0];     // Medium blue - 100MB+
  if (size >= MB) return [0.25, 0.48, 0.70, 1.0];           // Sky blue - 1MB+
  return [0.35, 0.55, 0.75, 1.0];                           // Muted blue - <1MB
}

// Squarified treemap layout algorithm
export function calculateTreemapLayout(
  items: { size: number; id: number }[],
  x: number,
  y: number,
  width: number,
  height: number,
  total: number,
  depth: number = 0,
  debugLabel?: string
): TreemapBlock[] {
  if (items.length === 0 || width <= 0 || height <= 0) {
    if (debugLabel) {
      console.log(`TREEMAP[${debugLabel}]: Early return - items=${items.length}, w=${width}, h=${height}`);
    }
    return [];
  }

  if (debugLabel) {
    console.log(`TREEMAP[${debugLabel}]: Starting layout with ${items.length} items, x=${x}, y=${y}, w=${width}, h=${height}, total=${total}`);
  }

  const blocks: TreemapBlock[] = [];
  const sortedItems = [...items].sort((a, b) => b.size - a.size);

  let currentX = x;
  let currentY = y;
  let remainingWidth = width;
  let remainingHeight = height;

  let row: typeof sortedItems = [];
  let rowSize = 0;
  let i = 0;

  while (i < sortedItems.length) {
    const item = sortedItems[i];
    const _itemRatio = item.size / total; // Used for debugging

    // Try adding to current row
    const testRow = [...row, item];
    const testRowSize = rowSize + item.size;

    const isHorizontal = remainingWidth >= remainingHeight;
    const mainDim = isHorizontal ? remainingWidth : remainingHeight;
    const crossDim = isHorizontal ? remainingHeight : remainingWidth;

    const _rowRatio = testRowSize / total; // Used for debugging
    void _rowRatio; // Suppress unused warning

    // Calculate aspect ratios
    const currentWorst = row.length > 0 ? worstAspectRatio(row, rowSize, total, mainDim, crossDim) : Infinity;
    const newWorst = worstAspectRatio(testRow, testRowSize, total, mainDim, crossDim);

    if (row.length === 0 || newWorst <= currentWorst || i === sortedItems.length - 1) {
      // Add to row
      row = testRow;
      rowSize = testRowSize;
      i++;

      // If last item, lay out the row
      if (i === sortedItems.length) {
        layoutRow(row, rowSize, total, currentX, currentY, remainingWidth, remainingHeight, depth, blocks);
      }
    } else {
      // Lay out current row and start new one
      const laid = layoutRow(row, rowSize, total, currentX, currentY, remainingWidth, remainingHeight, depth, blocks);

      if (isHorizontal) {
        currentX += laid.usedWidth;
        remainingWidth -= laid.usedWidth;
      } else {
        currentY += laid.usedHeight;
        remainingHeight -= laid.usedHeight;
      }

      row = [];
      rowSize = 0;
      // Don't increment i - retry this item in new row
    }
  }

  if (debugLabel) {
    console.log(`TREEMAP[${debugLabel}]: Final blocks count = ${blocks.length}`);
    blocks.forEach((b, i) => {
      console.log(`  TREEMAP block[${i}]: x=${b.x.toFixed(4)}, y=${b.y.toFixed(4)}, w=${b.width.toFixed(4)}, h=${b.height.toFixed(4)}`);
    });
  }

  return blocks;
}

function worstAspectRatio(
  row: { size: number }[],
  rowSize: number,
  total: number,
  mainDim: number,
  crossDim: number
): number {
  if (row.length === 0) return Infinity;

  const rowRatio = rowSize / total;
  const rowMainSize = rowRatio * mainDim;

  let worst = 0;
  for (const item of row) {
    const itemRatio = item.size / rowSize;
    const itemCrossSize = itemRatio * crossDim;
    const aspect = rowMainSize > 0 && itemCrossSize > 0
      ? Math.max(rowMainSize / itemCrossSize, itemCrossSize / rowMainSize)
      : Infinity;
    worst = Math.max(worst, aspect);
  }
  return worst;
}

function layoutRow(
  row: { size: number; id: number }[],
  rowSize: number,
  total: number,
  x: number,
  y: number,
  width: number,
  height: number,
  depth: number,
  blocks: TreemapBlock[]
): { usedWidth: number; usedHeight: number } {
  if (row.length === 0) return { usedWidth: 0, usedHeight: 0 };

  const isHorizontal = width >= height;
  const rowRatio = rowSize / total;

  let usedWidth: number, usedHeight: number;

  if (isHorizontal) {
    usedWidth = width * rowRatio;
    usedHeight = height;

    let currentY = y;
    for (const item of row) {
      const itemHeight = height * (item.size / rowSize);
      blocks.push({
        x,
        y: currentY,
        width: usedWidth,
        height: itemHeight,
        color: sizeToColor(item.size, total),
        depth,
        id: item.id,
      });
      currentY += itemHeight;
    }
  } else {
    usedWidth = width;
    usedHeight = height * rowRatio;

    let currentX = x;
    for (const item of row) {
      const itemWidth = width * (item.size / rowSize);
      blocks.push({
        x: currentX,
        y,
        width: itemWidth,
        height: usedHeight,
        color: sizeToColor(item.size, total),
        depth,
        id: item.id,
      });
      currentX += itemWidth;
    }
  }

  return { usedWidth, usedHeight };
}
