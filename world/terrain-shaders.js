import { displayTransfer } from './display-transfer.js';

const header = `#version 300 es
precision highp float;
precision highp int;
`;

export const terrainVertex = header + `
layout(location=0) in vec3 aPosition;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 aColor;
layout(location=3) in float aId;
uniform mat4 uCamera;
uniform mat4 uLight;
out vec3 vPosition;
out vec3 vNormal;
out vec3 vColor;
out vec3 vLight;
flat out int vId;

void main() {
    gl_Position = uCamera * vec4(aPosition, 1.0);
    vPosition = aPosition;
    vNormal = aNormal;
    vColor = aColor;
    vLight = (uLight * vec4(aPosition, 1.0)).xyz * 0.5 + 0.5;
    vId = int(aId);
}
`;

export const terrainFragment = header + displayTransfer + `
in vec3 vPosition;
in vec3 vNormal;
in vec3 vColor;
in vec3 vLight;
flat in int vId;
uniform vec3 uEye;
uniform highp sampler2DShadow uShadow;
uniform bool uGround;
uniform int uSelected;
out vec4 color;

// V60's scalar knee from FMVision/runtime/engine/vfactory/tonemap.metal,
// ported to GLSL ES. The caller supplies finite, nonnegative light.
float vf_tonemap(float value, float knee) {
    return value / (value + knee);
}

vec3 linearize(vec3 encoded) {
    return pow(clamp(encoded, 0.0, 1.0), vec3(2.2));
}

float sunVisibility(float diffuse) {
    if (any(lessThan(vLight, vec3(0.0))) || any(greaterThan(vLight, vec3(1.0)))) return 1.0;
    vec2 stepSize = 1.65 / vec2(textureSize(uShadow, 0));
    float bias = mix(0.0011, 0.00028, diffuse);
    float visibility = 0.0;
    for (int y = -1; y <= 1; ++y) {
        for (int x = -1; x <= 1; ++x) {
            visibility += texture(uShadow, vec3(vLight.xy + vec2(x, y) * stepSize, vLight.z - bias));
        }
    }
    return visibility / 9.0;
}

void main() {
    const vec3 backdrop = vec3(0.043, 0.078, 0.118);
    vec3 normal = normalize(vNormal);
    vec3 sun = normalize(vec3(-62.0, 150.0, 81.0));
    vec3 fill = normalize(vec3(60.0, 57.0, -80.0));
    float light = max(dot(normal, sun), 0.0);
    float reflected = max(dot(normal, fill), 0.0);
    float shade = sunVisibility(light);
    float depth = distance(vPosition, uEye) * 0.0026;
    float air = exp(-depth * depth);
    vec3 lit;
    if (uGround) {
        vec2 grid = vPosition.xz / 8.0;
        vec2 lineDistance = abs(fract(grid - 0.5) - 0.5);
        vec2 line = 1.0 - smoothstep(vec2(0.0), max(fwidth(grid) * 1.25, vec2(0.003)), lineDistance);
        vec3 base = mix(vec3(0.062, 0.102, 0.143), vec3(0.096, 0.15, 0.19), max(line.x, line.y) * 0.7);
        lit = linearize(base) * mix(0.48, 1.0, shade);
    } else {
        vec3 ambient = vec3(0.41, 0.47, 0.56) * (0.85 + 0.15 * normal.y);
        vec3 direct = vec3(1.28, 1.16, 1.00) * light * mix(0.21, 1.0, shade);
        vec3 rim = vec3(0.24, 0.36, 0.53) * reflected;
        vec3 radiance = linearize(vColor) * (ambient + direct + rim);
        if (vId != 0 && vId == uSelected) radiance += vec3(0.022, 0.012, 0.002);
        lit = vec3(vf_tonemap(radiance.r, 0.76), vf_tonemap(radiance.g, 0.76), vf_tonemap(radiance.b, 0.76));
    }
    vec3 displayLinear = clamp(mix(linearize(backdrop), lit, air), 0.0, 1.0);
    color = vec4(vf_display_transfer_rgb(displayLinear, 2.2), 1.0);
}
`;

export const pickingVertex = header + `
layout(location=0) in vec3 aPosition;
layout(location=3) in float aId;
uniform mat4 uCamera;
flat out int vId;
void main() {
    gl_Position = uCamera * vec4(aPosition, 1.0);
    vId = int(aId);
}
`;

export const pickingFragment = header + `
flat in int vId;
out vec4 color;
void main() {
    ivec3 bytes = ivec3(vId, vId >> 8, vId >> 16) & 255;
    color = vec4(vec3(bytes) / 255.0, 1.0);
}
`;

export const positionVertex = header + `
layout(location=0) in vec3 aPosition;
uniform mat4 uCamera;
void main() {
    gl_Position = uCamera * vec4(aPosition, 1.0);
}
`;

export const depthFragment = header + `void main() {}`;

export const outlineFragment = header + `
out vec4 color;
void main() {
    color = vec4(1.0, 0.86, 0.56, 1.0);
}
`;
