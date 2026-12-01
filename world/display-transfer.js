// FMVision/runtime/engine/vfactory/display-transfer-glsl/transfer.glsl (V61).
export const displayTransfer = `
// @purpose Apply the V61 normalized power transfer to an RGB value.
// @owns Pure GLSL value and raw admission. Caller owns tone mapping.
bool vf_display_transfer_rgb_valid(vec3 linearRgb, float gamma) {
    uvec3 bits = floatBitsToUint(linearRgb);
    uvec3 magnitude = bits & uvec3(0x7fffffffu);
    uint gammaBits = floatBitsToUint(gamma);
    uvec3 signBits = bits & uvec3(0x80000000u);
    for (int channel = 0; channel < 3; ++channel) {
        if (magnitude[channel] != 0u && signBits[channel] != 0u) return false;
    }
    return all(lessThanEqual(magnitude, uvec3(0x3f800000u)))
        && gammaBits >= 0x3f800000u && gammaBits <= 0x40400000u;
}

vec3 vf_display_transfer_rgb(vec3 linearRgb, float gamma) {
    return pow(linearRgb, vec3(1.0 / gamma));
}
`;
