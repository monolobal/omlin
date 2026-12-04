// WebGL2 gaussian splat viewer. One textured quad per gaussian, blended
// back to front. Covariance comes from the O4D quaternion and per-slot scale.

const VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in uint aIndex;
uniform sampler2D uPos;
uniform sampler2D uQuat;
uniform sampler2D uColor;
uniform sampler2D uScale;
uniform mat4 uView;
uniform vec2 uFocal;
uniform vec2 uHalf;
uniform float uLift;
out vec2 vDelta;
out vec3 vConic;
out vec4 vColor;
ivec2 at(uint index) {
  int i = int(index);
  return ivec2(i & 511, i >> 9);
}
void main() {
  ivec2 uv = at(aIndex);
  vec3 world = texelFetch(uPos, uv, 0).xyz;
  vec4 q = texelFetch(uQuat, uv, 0);
  vec4 color = texelFetch(uColor, uv, 0);
  vec3 scale = texelFetch(uScale, uv, 0).xyz;
  vColor = color;
  vec4 cam = uView * vec4(world, 1.0);
  float depth = -cam.z;
  if (color.a < 0.004 || depth < 0.02) {
    vDelta = vec2(0.0);
    vConic = vec3(0.0);
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  float x = q.x, y = q.y, z = q.z, w = q.w;
  vec3 c0 = vec3(1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y));
  vec3 c1 = vec3(2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x));
  vec3 c2 = vec3(2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y));
  mat3 M = mat3(c0 * scale.x, c1 * scale.y, c2 * scale.z);
  mat3 V = mat3(uView);
  mat3 Sigma = V * M * transpose(V * M);
  float inv = 1.0 / depth;
  float jx = uFocal.x * inv;
  float jy = uFocal.y * inv;
  float jx2 = -uFocal.x * cam.x * inv * inv;
  float jy2 = -uFocal.y * cam.y * inv * inv;
  float s00 = Sigma[0][0], s01 = Sigma[1][0], s02 = Sigma[2][0];
  float s11 = Sigma[1][1], s12 = Sigma[2][1], s22 = Sigma[2][2];
  float r0c0 = jx * s00 + jx2 * s02;
  float r0c1 = jx * s01 + jx2 * s12;
  float r0c2 = jx * s02 + jx2 * s22;
  float r1c0 = jy * s01 + jy2 * s02;
  float r1c1 = jy * s11 + jy2 * s12;
  float r1c2 = jy * s12 + jy2 * s22;
  float a = r0c0 * jx + r0c2 * jx2 + 0.3;
  float b = r0c1 * jy + r0c2 * jy2;
  float c = r1c1 * jy + r1c2 * jy2 + 0.3;
  float det = a * c - b * b;
  if (det <= 1e-6) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  float mid = 0.5 * (a + c);
  float disc = max(0.0, mid * mid - det);
  float root = sqrt(disc);
  float l1 = max(mid + root, 0.0);
  float l2 = max(mid - root, 0.0);
  vec2 e1 = abs(b) < 1e-5 ? (a >= c ? vec2(1.0, 0.0) : vec2(0.0, 1.0)) : normalize(vec2(b, l1 - a));
  vec2 e2 = vec2(e1.y, -e1.x);
  float r1 = min(sqrt(l1) * 3.0, 384.0);
  float r2 = min(sqrt(l2) * 3.0, 384.0);
  vec2 center = vec2(cam.x * uFocal.x * inv, cam.y * uFocal.y * inv);
  vec2 delta = e1 * aCorner.x * r1 + e2 * aCorner.y * r2;
  vec2 pix = center + delta;
  gl_Position = vec4(pix.x / uHalf.x, pix.y / uHalf.y + uLift, 0.0, 1.0);
  float invDet = 1.0 / det;
  vConic = vec3(c, -b, a) * invDet;
  vDelta = delta;
}
`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vDelta;
in vec3 vConic;
in vec4 vColor;
out vec4 outColor;
void main() {
  float power = -0.5 * (vConic.x * vDelta.x * vDelta.x + vConic.z * vDelta.y * vDelta.y) - vConic.y * vDelta.x * vDelta.y;
  if (power > 0.0) discard;
  float alpha = vColor.a * exp(power);
  if (alpha < 0.004) discard;
  outColor = vec4(vColor.rgb * alpha, alpha);
}
`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(log);
  }
  return shader;
}

export function createRenderer(canvas) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!gl) return null;
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 0);

  const orderBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, orderBuf);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
  gl.vertexAttribDivisor(1, 1);

  const locs = {
    view: gl.getUniformLocation(program, "uView"),
    focal: gl.getUniformLocation(program, "uFocal"),
    half: gl.getUniformLocation(program, "uHalf"),
    lift: gl.getUniformLocation(program, "uLift"),
  };
  ["uPos", "uQuat", "uColor", "uScale"].forEach((name, unit) => {
    gl.uniform1i(gl.getUniformLocation(program, name), unit);
  });

  function makeTexture(internal, format, type) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { tex, internal, format, type, width: 0, height: 0 };
  }
  const textures = {
    pos: makeTexture(gl.RGBA32F, gl.RGBA, gl.FLOAT),
    quat: makeTexture(gl.RGBA32F, gl.RGBA, gl.FLOAT),
    color: makeTexture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE),
    scale: makeTexture(gl.RGBA32F, gl.RGBA, gl.FLOAT),
  };

  let slots = 0;
  let width = 512;
  let height = 1;
  let posData = new Float32Array(4);
  let quatData = new Float32Array(4);
  let colorData = new Uint8Array(4);
  let order = new Uint32Array(1);
  let keys = new Float32Array(1);
  let fitted = false;
  let fittedCompact = false;
  let fittedAspect = 0;
  let scaleKey = null;
  const target = [0, -0.04, 0];
  let distance = 1.7;
  const view = new Float32Array(16);

  function alloc(count) {
    slots = count;
    height = Math.max(1, Math.ceil(count / width));
    const texels = width * height;
    posData = new Float32Array(texels * 4);
    quatData = new Float32Array(texels * 4);
    colorData = new Uint8Array(texels * 4);
    order = new Uint32Array(count);
    keys = new Float32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    for (const item of Object.values(textures)) {
      gl.bindTexture(gl.TEXTURE_2D, item.tex);
      const type = item.type;
      const blank = type === gl.FLOAT ? new Float32Array(texels * 4) : new Uint8Array(texels * 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, item.internal, width, height, 0, item.format, type, blank);
      item.width = width;
      item.height = height;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, orderBuf);
    gl.bufferData(gl.ARRAY_BUFFER, order.byteLength, gl.DYNAMIC_DRAW);
    fitted = false;
    scaleKey = null;
  }

  function upload(item, data) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, item.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, item.width, item.height, item.format, item.type, data);
  }

  function bindTextures() {
    [textures.pos, textures.quat, textures.color, textures.scale].forEach((item, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, item.tex);
    });
  }

  function look(eye) {
    const zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    let len = Math.hypot(zx, zy, zz) || 1;
    const z0 = zx / len, z1 = zy / len, z2 = zz / len;
    let x0 = z2, x1 = 0, x2 = -z0; // cross(up, z) with up = (0,1,0)
    len = Math.hypot(x0, x1, x2) || 1;
    x0 /= len; x1 /= len; x2 /= len;
    const y0 = z1 * x2 - z2 * x1;
    const y1 = z2 * x0 - z0 * x2;
    const y2 = z0 * x1 - z1 * x0;
    view[0] = x0; view[4] = x1; view[8] = x2; view[12] = -(x0 * eye[0] + x1 * eye[1] + x2 * eye[2]);
    view[1] = y0; view[5] = y1; view[9] = y2; view[13] = -(y0 * eye[0] + y1 * eye[1] + y2 * eye[2]);
    view[2] = z0; view[6] = z1; view[10] = z2; view[14] = -(z0 * eye[0] + z1 * eye[1] + z2 * eye[2]);
    view[3] = 0; view[7] = 0; view[11] = 0; view[15] = 1;
    return [z0, z1, z2];
  }

  function compactLayout() {
    return window.matchMedia("(max-width: 800px)").matches;
  }

  function fit() {
    const aspect = gl.drawingBufferWidth / Math.max(1, gl.drawingBufferHeight);
    const compact = compactLayout();
    if (fitted && fittedCompact === compact && Math.abs(aspect - fittedAspect) < 0.08) return;
    // The silk word is about 0.9 m wide and 0.3 m tall.
    const fovY = 26 * Math.PI / 180;
    const tanY = Math.tan(fovY * 0.5);
    const tanX = tanY * aspect;
    const halfW = compact ? 0.56 : 0.95;
    const halfH = compact ? 0.24 : 0.34;
    distance = Math.max(halfW / Math.max(tanX, 0.05), halfH / tanY);
    target[0] = compact ? 0 : -0.12;
    target[1] = compact ? -0.03 : 0;
    fitted = true;
    fittedCompact = compact;
    fittedAspect = aspect;
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.6);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  // `frame` is {pos, quat, rgba}. `scale` is slots*3. yaw/pitch orbit the fitted target.
  function draw(frame, scale, yaw, pitch) {
    if (!frame) return;
    if (slots !== frame.pos.length / 3) alloc(frame.pos.length / 3);
    resize();
    fit();
    const cosP = Math.cos(pitch);
    const eye = [
      target[0] + Math.sin(yaw) * cosP * distance,
      target[1] + Math.sin(pitch) * distance,
      target[2] + Math.cos(yaw) * cosP * distance,
    ];
    const back = look(eye);
    const lookDir = [-back[0], -back[1], -back[2]];
    for (let i = 0; i < slots; i++) {
      const p = i * 4;
      const q = i * 3;
      posData[p] = frame.pos[q];
      posData[p + 1] = frame.pos[q + 1];
      posData[p + 2] = frame.pos[q + 2];
      quatData[p] = frame.quat[i * 4];
      quatData[p + 1] = frame.quat[i * 4 + 1];
      quatData[p + 2] = frame.quat[i * 4 + 2];
      quatData[p + 3] = frame.quat[i * 4 + 3];
      colorData[p] = frame.rgba[i * 4];
      colorData[p + 1] = frame.rgba[i * 4 + 1];
      colorData[p + 2] = frame.rgba[i * 4 + 2];
      colorData[p + 3] = frame.rgba[i * 4 + 3];
      keys[i] = (frame.pos[q] - eye[0]) * lookDir[0] + (frame.pos[q + 1] - eye[1]) * lookDir[1] + (frame.pos[q + 2] - eye[2]) * lookDir[2];
    }
    order.sort((a, b) => keys[b] - keys[a]);
    upload(textures.pos, posData);
    upload(textures.quat, quatData);
    upload(textures.color, colorData);
    if (scale && scale !== scaleKey) {
      const packed = new Float32Array(width * height * 4);
      for (let i = 0; i < slots; i++) {
        packed[i * 4] = scale[i * 3];
        packed[i * 4 + 1] = scale[i * 3 + 1];
        packed[i * 4 + 2] = scale[i * 3 + 2];
        packed[i * 4 + 3] = 1;
      }
      upload(textures.scale, packed);
      scaleKey = scale;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, orderBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, order);
    const fovY = 26 * Math.PI / 180;
    const fy = (canvas.height * 0.5) / Math.tan(fovY * 0.5);
    gl.uniformMatrix4fv(locs.view, false, view);
    gl.uniform2f(locs.focal, fy, fy);
    gl.uniform2f(locs.half, canvas.width * 0.5, canvas.height * 0.5);
    gl.uniform1f(locs.lift, compactLayout() ? 0 : 0.3);
    bindTextures();
    gl.clearColor(0.027, 0.031, 0.043, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, slots);
  }

  function zoom(factor) {
    distance = Math.min(6, Math.max(0.45, distance * factor));
  }

  return { draw, zoom, resize, get distance() { return distance; } };
}

export function mixFrame(a, b, u, fullLife, first, last, f, out) {
  const slots = a.pos.length / 3;
  if (!out.pos || out.pos.length !== a.pos.length) {
    out.pos = new Float32Array(a.pos.length);
    out.quat = new Float32Array(a.quat.length);
    out.rgba = new Uint8Array(a.rgba.length);
  }
  const v = 1 - u;
  for (let i = 0; i < slots; i++) {
    const p = i * 3;
    out.pos[p] = a.pos[p] * v + b.pos[p] * u;
    out.pos[p + 1] = a.pos[p + 1] * v + b.pos[p + 1] * u;
    out.pos[p + 2] = a.pos[p + 2] * v + b.pos[p + 2] * u;
    const q = i * 4;
    let bx = b.quat[q], by = b.quat[q + 1], bz = b.quat[q + 2], bw = b.quat[q + 3];
    const dot = a.quat[q] * bx + a.quat[q + 1] * by + a.quat[q + 2] * bz + a.quat[q + 3] * bw;
    if (dot < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; }
    let x = a.quat[q] * v + bx * u;
    let y = a.quat[q + 1] * v + by * u;
    let z = a.quat[q + 2] * v + bz * u;
    let w = a.quat[q + 3] * v + bw * u;
    const len = Math.hypot(x, y, z, w) || 1;
    out.quat[q] = x / len; out.quat[q + 1] = y / len; out.quat[q + 2] = z / len; out.quat[q + 3] = w / len;
    let alphaScale = 1;
    if (!fullLife) {
      const visible = f >= first[i] && f < last[i];
      alphaScale = visible ? 1 : 0;
    }
    out.rgba[q] = Math.round(a.rgba[q] * v + b.rgba[q] * u);
    out.rgba[q + 1] = Math.round(a.rgba[q + 1] * v + b.rgba[q + 1] * u);
    out.rgba[q + 2] = Math.round(a.rgba[q + 2] * v + b.rgba[q + 2] * u);
    out.rgba[q + 3] = Math.round((a.rgba[q + 3] * v + b.rgba[q + 3] * u) * alphaScale);
  }
  return out;
}
