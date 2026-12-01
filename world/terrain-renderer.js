import {
  depthFragment, outlineFragment, pickingFragment, pickingVertex,
  positionVertex, terrainFragment, terrainVertex,
} from './terrain-shaders.js';

const lightEye = [-62, 150, 81];
const shadowSize = 1536;
const skyColor = [0.043, 0.078, 0.118, 1];

function viewMatrix(eye, target) {
  const backward = eye.map((position, axis) => position - target[axis]);
  const distance = Math.hypot(...backward);
  const [x, y, z] = backward.map(value => value / distance);
  const horizontal = Math.hypot(x, z);
  const right = [z / horizontal, 0, -x / horizontal];
  const up = [y * right[2], z * right[0] - x * right[2], -y * right[0]];
  const offset = axis => -axis.reduce((sum, value, index) => sum + value * eye[index], 0);
  return new Float32Array([
    right[0], up[0], x, 0,
    right[1], up[1], y, 0,
    right[2], up[2], z, 0,
    offset(right), offset(up), offset([x, y, z]), 1,
  ]);
}

function multiply(left, right) {
  const output = new Float32Array(16);
  for (let column = 0; column < 16; column += 4) {
    for (let row = 0; row < 4; row++) {
      output[column + row] = left[row] * right[column] + left[row + 4] * right[column + 1]
        + left[row + 8] * right[column + 2] + left[row + 12] * right[column + 3];
    }
  }
  return output;
}

function perspective(aspect) {
  const focal = 1 / Math.tan(19 * Math.PI / 180);
  const near = 1.4, far = 1450;
  return new Float32Array([
    focal / aspect, 0, 0, 0,
    0, focal, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, 2 * near * far / (near - far), 0,
  ]);
}

const lightMatrix = multiply(new Float32Array([
  1 / 90, 0, 0, 0,
  0, 1 / 78, 0, 0,
  0, 0, -2 / 295, 0,
  0, 0, -305 / 295, 1,
]), viewMatrix(lightEye, [0, 0, 0]));

function makeProgram(gl, vertex, fragment, uniforms) {
  const program = gl.createProgram();
  const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, source]) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    return shader;
  });
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = [gl.getProgramInfoLog(program), ...shaders.map(shader => gl.getShaderInfoLog(shader))]
      .filter(Boolean).join('\n');
    throw new Error(message || 'Terrain shader compilation failed.');
  }
  for (const shader of shaders) gl.deleteShader(shader);
  return {program, ...Object.fromEntries(uniforms.map(name => [name, gl.getUniformLocation(program, name)]))};
}

function makeMesh(gl, sizes) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffers = sizes.map((size, location) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    return buffer;
  });
  return {vao, buffers, count: 0};
}

function upload(gl, mesh, arrays, usage = gl.STATIC_DRAW) {
  for (const [index, array] of arrays.entries()) {
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffers[index]);
    gl.bufferData(gl.ARRAY_BUFFER, array, usage);
  }
  mesh.count = arrays[0].length / 3;
}

function requireFramebuffer(gl) {
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error('The terrain framebuffer is incomplete (0x' + status.toString(16) + ').');
  }
}

function makeShadowMap(gl) {
  const framebuffer = gl.createFramebuffer();
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, shadowSize, shadowSize);
  for (const property of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
    gl.texParameteri(gl.TEXTURE_2D, property, gl.LINEAR);
  }
  for (const property of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
    gl.texParameteri(gl.TEXTURE_2D, property, gl.CLAMP_TO_EDGE);
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
  gl.drawBuffers([gl.NONE]);
  gl.readBuffer(gl.NONE);
  requireFramebuffer(gl);
  return {framebuffer, texture};
}

function makePickBuffer(gl) {
  const framebuffer = gl.createFramebuffer();
  const color = gl.createRenderbuffer();
  const depth = gl.createRenderbuffer();
  return {
    framebuffer,
    resize(width, height) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, color);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      requireFramebuffer(gl);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    },
  };
}

export function createTerrainRenderer(canvas) {
  const gl = canvas.getContext('webgl2', {antialias: true, alpha: false, powerPreference: 'high-performance'});
  if (!gl) throw new Error('WebGL2 is unavailable.');
  const surface = makeProgram(gl, terrainVertex, terrainFragment,
    ['uCamera', 'uLight', 'uShadow', 'uEye', 'uGround', 'uSelected']);
  const outline = makeProgram(gl, positionVertex, outlineFragment, ['uCamera']);
  const depth = makeProgram(gl, positionVertex, depthFragment, ['uCamera']);
  const picker = makeProgram(gl, pickingVertex, pickingFragment, ['uCamera']);
  const city = makeMesh(gl, [3, 3, 3, 1]);
  const ground = makeMesh(gl, [3, 3, 3, 1]);
  const box = makeMesh(gl, [3]);
  const shadow = makeShadowMap(gl);
  const picking = makePickBuffer(gl);
  const [maxWidth, maxHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
  const maxBuffer = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
  const pixel = new Uint8Array(4);
  let projection, camera, eye, selectedId = 0;
  let backingWidth = 0, backingHeight = 0;
  let shadowDirty = true, pickingDirty = true;

  const reach = 1400, y = -4.26;
  const positions = new Float32Array([
    -reach, y, -reach, -reach, y, reach, reach, y, reach,
    -reach, y, -reach, reach, y, reach, reach, y, -reach,
  ]);
  const normals = new Float32Array(positions.length);
  for (let index = 1; index < normals.length; index += 3) normals[index] = 1;
  upload(gl, ground, [positions, normals, new Float32Array(positions.length), new Float32Array(6)]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);

  function draw(mesh, mode = gl.TRIANGLES) {
    if (!mesh.count) return;
    gl.bindVertexArray(mesh.vao);
    gl.drawArrays(mode, 0, mesh.count);
  }

  function frame(framebuffer, width, height, clearColor) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, width, height);
    if (clearColor) gl.clearColor(...clearColor);
    gl.clear(gl.DEPTH_BUFFER_BIT | (clearColor ? gl.COLOR_BUFFER_BIT : 0));
  }

  function use(program, matrix) {
    gl.useProgram(program.program);
    gl.uniformMatrix4fv(program.uCamera, false, matrix);
  }

  return {
    resize(width, height, pixelRatio) {
      projection = perspective(width / height);
      const scale = Math.min(pixelRatio, maxBuffer / Math.max(width, height), maxWidth / width, maxHeight / height);
      const nextWidth = Math.max(1, Math.round(width * scale));
      const nextHeight = Math.max(1, Math.round(height * scale));
      if (backingWidth !== nextWidth || backingHeight !== nextHeight) {
        canvas.width = nextWidth;
        canvas.height = nextHeight;
        picking.resize(nextWidth, nextHeight);
        backingWidth = nextWidth;
        backingHeight = nextHeight;
      }
      pickingDirty = true;
    },
    setCamera(position, target) {
      eye = position;
      camera = multiply(projection, viewMatrix(position, target));
      pickingDirty = true;
    },
    setWorld({positions, normals, colors, ids}) {
      upload(gl, city, [positions, normals, colors, ids]);
      shadowDirty = pickingDirty = true;
    },
    highlight(id, bounds) {
      selectedId = id;
      if (!bounds) {
        box.count = 0;
        return;
      }
      const low = bounds.min.map(value => value - 0.14);
      const high = bounds.max.map(value => value + 0.14);
      const corners = Array.from({length: 8}, (_, index) =>
        low.map((value, axis) => (index & (1 << axis)) ? high[axis] : value));
      const segments = [];
      for (let axis = 0; axis < 3; axis++) {
        const bit = 1 << axis;
        for (let index = 0; index < corners.length; index++) {
          if ((index & bit) === 0) segments.push(...corners[index], ...corners[index | bit]);
        }
      }
      upload(gl, box, [new Float32Array(segments)], gl.DYNAMIC_DRAW);
    },
    pick(localX, localY) {
      if (!camera || localX < 0 || localX >= 1 || localY < 0 || localY >= 1) return 0;
      if (pickingDirty) {
        gl.disable(gl.DITHER);
        frame(picking.framebuffer, canvas.width, canvas.height, [0, 0, 0, 0]);
        use(picker, camera);
        draw(ground);
        draw(city);
        gl.enable(gl.DITHER);
        pickingDirty = false;
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, picking.framebuffer);
      }
      const x = Math.floor(localX * canvas.width);
      const y = canvas.height - 1 - Math.floor(localY * canvas.height);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return pixel[0] | pixel[1] << 8 | pixel[2] << 16;
    },
    render() {
      if (!camera) return;
      if (shadowDirty) {
        // The sun and the geometry stay fixed while the viewpoint moves.
        frame(shadow.framebuffer, shadowSize, shadowSize);
        use(depth, lightMatrix);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
        draw(city);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        shadowDirty = false;
      }
      frame(null, canvas.width, canvas.height, skyColor);
      use(surface, camera);
      gl.uniformMatrix4fv(surface.uLight, false, lightMatrix);
      gl.uniform3fv(surface.uEye, eye);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, shadow.texture);
      gl.uniform1i(surface.uShadow, 0);
      gl.uniform1i(surface.uSelected, selectedId);
      gl.uniform1i(surface.uGround, 1);
      draw(ground);
      gl.uniform1i(surface.uGround, 0);
      draw(city);
      use(outline, camera);
      draw(box, gl.LINES);
    },
  };
}
