//! GPU-accelerated treemap renderer using wgpu (Metal backend on macOS)
//!
//! Renders thousands of blocks at 60fps with smooth animations.

use bytemuck::{Pod, Zeroable};
use wgpu::util::DeviceExt;

/// A single block in the treemap
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
pub struct TreemapBlock {
    /// Position (x, y) in normalized coordinates (-1 to 1)
    pub position: [f32; 2],
    /// Size (width, height) in normalized coordinates
    pub size: [f32; 2],
    /// Color (r, g, b, a)
    pub color: [f32; 4],
    /// Target position for animation
    pub target_position: [f32; 2],
    /// Target size for animation
    pub target_size: [f32; 2],
    /// Depth level (0 = root, 1 = child, etc.)
    pub depth: f32,
    /// Padding for alignment
    pub _padding: f32,
}

impl TreemapBlock {
    pub fn new(x: f32, y: f32, w: f32, h: f32, r: f32, g: f32, b: f32, depth: u32) -> Self {
        Self {
            position: [x, y],
            size: [w, h],
            color: [r, g, b, 1.0],
            target_position: [x, y],
            target_size: [w, h],
            depth: depth as f32,
            _padding: 0.0,
        }
    }

    /// Interpolate color based on size (cool to hot)
    pub fn color_from_size(size: u64, total: u64) -> [f32; 4] {
        let ratio = if total > 0 {
            (size as f64 / total as f64).min(1.0)
        } else {
            0.0
        };

        // Color stops: blue -> green -> yellow -> orange -> red
        let (r, g, b) = if ratio < 0.001 {
            (0.23, 0.51, 0.96) // Blue
        } else if ratio < 0.01 {
            let t = (ratio - 0.001) / 0.009;
            lerp_color((0.23, 0.51, 0.96), (0.13, 0.77, 0.37), t) // Blue -> Green
        } else if ratio < 0.05 {
            let t = (ratio - 0.01) / 0.04;
            lerp_color((0.13, 0.77, 0.37), (0.92, 0.70, 0.03), t) // Green -> Yellow
        } else if ratio < 0.15 {
            let t = (ratio - 0.05) / 0.10;
            lerp_color((0.92, 0.70, 0.03), (0.98, 0.45, 0.09), t) // Yellow -> Orange
        } else {
            let t = ((ratio - 0.15) / 0.85).min(1.0);
            lerp_color((0.98, 0.45, 0.09), (0.94, 0.27, 0.27), t) // Orange -> Red
        };

        [r as f32, g as f32, b as f32, 1.0]
    }
}

fn lerp_color(a: (f64, f64, f64), b: (f64, f64, f64), t: f64) -> (f64, f64, f64) {
    (
        a.0 + (b.0 - a.0) * t,
        a.1 + (b.1 - a.1) * t,
        a.2 + (b.2 - a.2) * t,
    )
}

/// GPU Treemap Renderer
pub struct GpuTreemap {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    vertex_buffer: wgpu::Buffer,
    instance_buffer: wgpu::Buffer,
    num_instances: u32,
    max_instances: u32,
}

impl GpuTreemap {
    /// Create a new GPU treemap renderer (headless, for testing)
    pub async fn new() -> Result<Self, String> {
        Self::new_headless().await
    }

    /// Create headless renderer (no window surface)
    pub async fn new_headless() -> Result<Self, String> {
        // Request GPU adapter
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::METAL,
            ..Default::default()
        });

        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                compatible_surface: None,
                force_fallback_adapter: false,
            })
            .await
            .ok_or("Failed to find GPU adapter")?;

        let (device, queue) = adapter
            .request_device(
                &wgpu::DeviceDescriptor {
                    label: Some("Treemap Device"),
                    required_features: wgpu::Features::empty(),
                    required_limits: wgpu::Limits::default(),
                    memory_hints: wgpu::MemoryHints::Performance,
                },
                None,
            )
            .await
            .map_err(|e| format!("Failed to create device: {}", e))?;

        // Create shader module
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Treemap Shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER_SOURCE.into()),
        });

        // Vertex buffer layout (quad corners)
        let vertex_buffer_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<[f32; 2]>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &[wgpu::VertexAttribute {
                offset: 0,
                shader_location: 0,
                format: wgpu::VertexFormat::Float32x2,
            }],
        };

        // Instance buffer layout (per-block data)
        let instance_buffer_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<TreemapBlock>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &[
                // position
                wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 1,
                    format: wgpu::VertexFormat::Float32x2,
                },
                // size
                wgpu::VertexAttribute {
                    offset: 8,
                    shader_location: 2,
                    format: wgpu::VertexFormat::Float32x2,
                },
                // color
                wgpu::VertexAttribute {
                    offset: 16,
                    shader_location: 3,
                    format: wgpu::VertexFormat::Float32x4,
                },
                // target_position
                wgpu::VertexAttribute {
                    offset: 32,
                    shader_location: 4,
                    format: wgpu::VertexFormat::Float32x2,
                },
                // target_size
                wgpu::VertexAttribute {
                    offset: 40,
                    shader_location: 5,
                    format: wgpu::VertexFormat::Float32x2,
                },
                // depth
                wgpu::VertexAttribute {
                    offset: 48,
                    shader_location: 6,
                    format: wgpu::VertexFormat::Float32,
                },
            ],
        };

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Treemap Pipeline Layout"),
            bind_group_layouts: &[],
            push_constant_ranges: &[],
        });

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("Treemap Pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                buffers: &[vertex_buffer_layout, instance_buffer_layout],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Bgra8UnormSrgb,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                strip_index_format: None,
                front_face: wgpu::FrontFace::Ccw,
                cull_mode: None,
                polygon_mode: wgpu::PolygonMode::Fill,
                unclipped_depth: false,
                conservative: false,
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview: None,
            cache: None,
        });

        // Create vertex buffer for a unit quad
        let vertices: [[f32; 2]; 6] = [
            [0.0, 0.0],
            [1.0, 0.0],
            [1.0, 1.0],
            [0.0, 0.0],
            [1.0, 1.0],
            [0.0, 1.0],
        ];

        let vertex_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("Vertex Buffer"),
            contents: bytemuck::cast_slice(&vertices),
            usage: wgpu::BufferUsages::VERTEX,
        });

        // Create instance buffer (will hold block data)
        let max_instances = 10000u32;
        let instance_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Instance Buffer"),
            size: (std::mem::size_of::<TreemapBlock>() * max_instances as usize) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Ok(Self {
            device,
            queue,
            pipeline,
            vertex_buffer,
            instance_buffer,
            num_instances: 0,
            max_instances,
        })
    }

    /// Update blocks data
    pub fn update_blocks(&mut self, blocks: &[TreemapBlock]) {
        let count = blocks.len().min(self.max_instances as usize);
        self.num_instances = count as u32;

        if count > 0 {
            self.queue.write_buffer(
                &self.instance_buffer,
                0,
                bytemuck::cast_slice(&blocks[..count]),
            );
        }
    }

    /// Get device info for debugging
    pub fn device_info(&self) -> String {
        format!("GPU Treemap: {} instances capacity", self.max_instances)
    }

    /// Render to a texture and return RGBA bytes
    pub fn render_to_texture(&self, width: u32, height: u32) -> Vec<u8> {
        // Create output texture
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Output Texture"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Bgra8UnormSrgb,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });

        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());

        // Create command encoder
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("Render Encoder"),
        });

        // Render pass
        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Treemap Render Pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 0.1,
                            g: 0.1,
                            b: 0.15,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
            });

            render_pass.set_pipeline(&self.pipeline);
            render_pass.set_vertex_buffer(0, self.vertex_buffer.slice(..));
            render_pass.set_vertex_buffer(1, self.instance_buffer.slice(..));
            render_pass.draw(0..6, 0..self.num_instances);
        }

        // Copy texture to buffer
        let bytes_per_row = 4 * width;
        let padded_bytes_per_row = (bytes_per_row + 255) & !255; // Align to 256

        let output_buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Output Buffer"),
            size: (padded_bytes_per_row * height) as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        encoder.copy_texture_to_buffer(
            wgpu::ImageCopyTexture {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::ImageCopyBuffer {
                buffer: &output_buffer,
                layout: wgpu::ImageDataLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
        );

        self.queue.submit(std::iter::once(encoder.finish()));

        // Read back the buffer
        let buffer_slice = output_buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        buffer_slice.map_async(wgpu::MapMode::Read, move |result| {
            tx.send(result).unwrap();
        });
        self.device.poll(wgpu::Maintain::Wait);
        rx.recv().unwrap().unwrap();

        let data = buffer_slice.get_mapped_range();

        // Remove padding and convert BGRA to RGBA
        let mut result = Vec::with_capacity((width * height * 4) as usize);
        for row in 0..height {
            let row_start = (row * padded_bytes_per_row) as usize;
            let row_end = row_start + (width * 4) as usize;
            for chunk in data[row_start..row_end].chunks(4) {
                result.push(chunk[2]); // R (from B)
                result.push(chunk[1]); // G
                result.push(chunk[0]); // B (from R)
                result.push(chunk[3]); // A
            }
        }

        result
    }
}

/// Initialize GPU renderer - call this from Tauri
pub fn init_gpu() -> Result<GpuTreemap, String> {
    pollster::block_on(GpuTreemap::new())
}

/// Test GPU rendering with sample blocks
pub fn test_gpu_render() -> Result<(u32, u32, Vec<u8>), String> {
    let mut gpu = init_gpu()?;

    // Create sample blocks
    let blocks = vec![
        TreemapBlock::new(0.05, 0.05, 0.4, 0.4, 0.2, 0.6, 0.9, 0),  // Blue
        TreemapBlock::new(0.5, 0.05, 0.45, 0.3, 0.1, 0.8, 0.3, 0),   // Green
        TreemapBlock::new(0.5, 0.4, 0.45, 0.55, 0.9, 0.3, 0.3, 0),   // Red
        TreemapBlock::new(0.05, 0.5, 0.4, 0.45, 0.9, 0.7, 0.1, 0),   // Yellow
    ];

    gpu.update_blocks(&blocks);

    let width = 800;
    let height = 600;
    let data = gpu.render_to_texture(width, height);

    Ok((width, height, data))
}

/// WGSL Shader for treemap rendering
const SHADER_SOURCE: &str = r#"
struct VertexInput {
    @location(0) vertex_pos: vec2<f32>,
}

struct InstanceInput {
    @location(1) position: vec2<f32>,
    @location(2) size: vec2<f32>,
    @location(3) color: vec4<f32>,
    @location(4) target_position: vec2<f32>,
    @location(5) target_size: vec2<f32>,
    @location(6) depth: f32,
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
    // Add subtle border effect
    let border = 0.02;
    let edge_x = min(in.uv.x, 1.0 - in.uv.x);
    let edge_y = min(in.uv.y, 1.0 - in.uv.y);
    let edge = min(edge_x, edge_y);

    // Darken edges for depth effect
    let edge_factor = smoothstep(0.0, border, edge);
    let depth_darken = 1.0 - in.depth * 0.15;

    var color = in.color;
    color.r *= edge_factor * depth_darken;
    color.g *= edge_factor * depth_darken;
    color.b *= edge_factor * depth_darken;

    // Add slight highlight at top
    let highlight = smoothstep(0.8, 1.0, in.uv.y) * 0.1;
    color.r += highlight;
    color.g += highlight;
    color.b += highlight;

    return color;
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_color_from_size() {
        let color = TreemapBlock::color_from_size(1000, 1000000);
        assert!(color[0] >= 0.0 && color[0] <= 1.0);
        assert!(color[3] == 1.0); // Alpha should be 1
    }
}
