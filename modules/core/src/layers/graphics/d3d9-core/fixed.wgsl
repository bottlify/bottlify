/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

struct Light {
    diffuse: vec4f,
    specular: vec4f,
    ambient: vec4f,
    position: vec4f,
    direction: vec4f,
    attenuation: vec4f,
    cone: vec4f,
}
struct Globals {
    wvp: mat4x4f,
    offset: vec2f,
    scale: vec2f,
    // Bits 0..2 clamp depth, encode sRGB and replicate luminance. Bits 3 and 4
    // keep the non-sampling parts of stages zero and one active.
    outputFlags: u32,
    alphaFunc: u32,
    alphaRef: f32,
    flags: u32,
    diffuse: vec4f,
    ambient: vec4f,
    emissive: vec4f,
    scene: vec4f,
    world: mat4x4f,
    fogRange: vec3f,
    fogMode: u32,
    fogColor: vec4f,
    worldView: mat4x4f,
    stage: vec4u,
    options: vec4u,
    sampling: vec4u,
    bump: vec4f,
    luminance: vec4f,
    second: vec4u,
    options1: vec4u,
    sampling1: vec4u,
    point: vec3f,
    sprite: u32,
    pointScale: vec4f,
    materialSpecular: vec4f,
    eye: vec4f,
    // TEXCOORDINDEX, input width, valid transform count, PROJECTED bit.
    coordinates: array<vec4u, 8>,
    textureMatrix: array<mat4x4f, 8>,
    /*clip planes: array<vec4f, 6>, */
// @long-chain
    // COLOROP, ALPHAOP, CONSTANT, RESULTARG plus physical sample index.
    combiners: array<vec4u, 8>,
// @many
    // Three rows per physical sampler, in the order of the packed bindings.
    readState: array<vec4u, 24>,
// @end-many
// @end-chain
    lights: array<Light, 32>,
}
@group(0) @binding(0) var<uniform> g: Globals;
struct Out {
    @builtin(position) @invariant position: vec4f,
    /*flat*/@location(0) color: vec4f,
    @location(1) amount: f32,
    /*flat*/@location(3) highlight: vec4f,
    /*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */
}

fn fogFactor(distance: f32, vertex: bool) -> f32 {
    let factors = g.fogRange;
    let scaled = distance * factors.z;
    switch (g.fogMode & 3u) {
        case 1u: { return saturate(exp(-scaled)); }
        case 2u: { return saturate(exp(-scaled * scaled)); }
        case 3u: {
            if (factors.x == factors.y) {
                return select(1.0, 0.0, vertex || distance >= factors.y);
            }
            return saturate((factors.y - distance) / (factors.y - factors.x));
        }
        default: { return 1.0; }
    }
}

fn fogged(value: Out, pos: vec3f, spec: f32, screenPos: bool) -> Out {
    var result = value;
    if ((g.flags & 64u) == 0u) { return result; }
    if ((g.flags & 128u) != 0u) {
        result.amount = select(value.position.z, pos.z, screenPos) * value.position.w;
    } else if (screenPos || (g.fogMode & 3u) == 0u) {
        result.amount = spec;
    } else {
        let view = (g.worldView * vec4f(pos, 1.0)).xyz;
        let dist = select(abs(view.z), length(view), (g.fogMode & 8u) != 0u);
        result.amount = fogFactor(dist, true);
    }
    return result;
}

override rgbaDiffuse: bool = false;
override rgbaSpecular: bool = false;
fn diffuseColor(c: vec4f) -> vec4f {
    return select(c.bgra, c, rgbaDiffuse);
}

fn finish(p: vec4f, c: vec4f) -> Out {
    // D3D9 samples at integer pixel centres. D3DCOLOR has blue first in memory.
    return Out(vec4f(p.xy + p.w * g.scale * 0.5, p.zw), diffuseColor(c), 1.0, vec4f(0.0)
        /*clip , vec4f(0.0), vec2f(0.0) */);
}

fn positioned(pos: vec4f, color: vec4f) -> Out {
    let xy = (pos.xy + g.offset) * g.scale;
    let clipW = select(1.0, 1.0 / pos.w, pos.w > 0.0);
    let z = select(pos.z, clamp(pos.z, 0.0, 1.0), (g.outputFlags & 1u) != 0u);
    return finish(vec4f(xy.x - 1.0, xy.y + 1.0, z, 1.0) * clipW, color);
}

fn expand(value: Out, index: u32) -> Out {
    if ((g.flags & 32u) == 0u) { return value; }
    let corners = array<vec2f,6>(vec2f(-1,-1),vec2f(1,-1),vec2f(-1,1),
        vec2f(-1,1),vec2f(1,-1),vec2f(1,1));
    let p = value.position;
    return Out(vec4f(p.xy + corners[index] * g.scene.w * 0.5 * p.w * g.scale, p.zw), value.color, value.amount, value.highlight
        /*clip , value.clip0, value.clip1 */);
}

@vertex fn screen(@builtin(vertex_index) n:u32, @location(0) pos: vec4f, @location(1) color: vec4f) -> Out {
    let out = positioned(pos, color);
    return expand(fogged(out, pos.xyz, 1.0, true), n);
}

@vertex fn screenSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec4f, @location(1) color: vec4f,
        @location(3) spec: vec4f) -> Out {
    var out = positioned(pos, color);
    out.highlight = specularColor(spec);
    return expand(fogged(out, pos.xyz, spec.a, true), n);
}

@vertex fn screenPlain(@builtin(vertex_index) n:u32, @location(0) pos: vec4f) -> Out {
    let out = positioned(pos, vec4f(1.0));
    return expand(fogged(out, pos.xyz, 1.0, true), n);
}

@vertex fn screenPlainSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec4f,
        @location(3) spec: vec4f) -> Out {
    var out = positioned(pos, vec4f(1.0));
    out.highlight = specularColor(spec);
    return expand(fogged(out, pos.xyz, spec.a, true), n);
}

fn direction(v: vec3f) -> vec3f {
    let magnitude = length(v);
    return select(vec3f(0.0), v / magnitude, magnitude > 0.0);
}

fn specularColor(c: vec4f) -> vec4f {
    return select(c.bgra, c, rgbaSpecular);
}

fn term(material: vec4f, first: vec4f, second: vec4f, shift: u32) -> vec4f {
    let source = (g.flags >> shift) & 3u;
    return select(select(material, first, source == 1u), second, source == 2u);
}

fn illuminate(pos: vec3f, normal: vec3f, color: vec4f, spec: vec4f) -> Out {
    var result = finish(g.wvp * vec4f(pos, 1.0), color);
    /*clip let vertexPos = vec4f(pos, 1.0); */
    /*clip
    result.clip0 = clipFirst(vertexPos, g.planes);
    result.clip1 = clipLast(vertexPos, g.planes);
    */
    if ((g.flags & 1u) == 0u) {
        result.highlight = spec;
        return result;
    }
    var n = transformNormal(g.world, normal);
    if ((g.flags & 8u) != 0u) { n = (g.world * vec4f(normal,0.0)).xyz; }
    if ((g.flags & 16u) != 0u) { n = direction(n); }
    let world = (g.world * vec4f(pos,1.0)).xyz;
    var ambient = vec3f(0.0);
    var diffuse = vec3f(0.0);
    var specular = vec3f(0.0);
    var toEye = vec3f(0.0);
    let enabled = (g.flags >> 8u) & 63u;
    if ((g.flags & 2u) != 0u) {
        toEye = g.eye.xyz;
        if ((g.flags & 4u) != 0u) { toEye = direction(toEye - world); }
    }
    for (var i = 0u; i < enabled; i++) {
        let l = g.lights[i];
        let axis = direction(l.direction.xyz);
        var toward = -axis;
        var scale = 1.0;
        if (l.direction.w != 3.0) {
            let delta = l.position.xyz - world;
            let dist = length(delta);
            if (dist > l.position.w) { continue; }
            toward = delta / max(dist, 1e-8);
            let d = l.attenuation.x + l.attenuation.y * dist + l.attenuation.z * dist * dist;
            if (d > 0.0) { scale = 1.0/d; }
            if (l.direction.w == 2.0) {
                let rho = dot(axis,-toward);
                let cone = cos(l.cone.xy * 0.5);
                if (rho <= cone.y) { continue; }
                if (rho <= cone.x) { scale *= pow((rho-cone.y)/(cone.x-cone.y), l.cone.z); }
            }
        }
        ambient += l.ambient.rgb * scale;
        let ndotl = max(dot(n,toward),0.0);
        diffuse += l.diffuse.rgb * (ndotl * scale);
        if ((g.flags & 2u) != 0u && ndotl > 0.0) {
            let halfway = toward + toEye;
            let unit = halfway / max(length(halfway), 1e-8);
            let power = pow(max(dot(n,unit),0.0), g.eye.w);
            specular += l.specular.rgb * (power * scale);
        }
    }
    let rgba = diffuseColor(color);
    let base = term(g.diffuse, rgba, spec, 14u);
    let reflectance = term(g.ambient, rgba, spec, 16u).rgb;
    let emission = term(g.emissive, rgba, spec, 18u).rgb;
    if ((g.flags & 2u) != 0u) {
        let factor = term(g.materialSpecular, rgba, spec, 20u);
        result.highlight = vec4f(saturate(factor.rgb * specular), 0.0);
    }
    result.color = vec4f(saturate(emission + reflectance * (g.scene.rgb + ambient)
        + base.rgb * diffuse), base.a);
    return result;
}

@vertex fn model(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(1) color: vec4f) -> Out {
    let out = illuminate(pos, vec3f(0.0), color, vec4f(0.0));
    return expand(fogged(out, pos.xyz, 1.0, false), n);
}

@vertex fn modelSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(1) color: vec4f,
        @location(3) spec: vec4f) -> Out {
    let out = illuminate(pos, vec3f(0.0), color, specularColor(spec));
    return expand(fogged(out, pos.xyz, spec.a, false), n);
}

@vertex fn modelNormal(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(1) color: vec4f,
        @location(2) normal: vec3f) -> Out {
    let out = illuminate(pos, normal, color, vec4f(0.0));
    return expand(fogged(out, pos.xyz, 1.0, false), n);
}

@vertex fn modelNormalSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(1) color: vec4f,
        @location(2) normal: vec3f,
        @location(3) spec: vec4f) -> Out {
    let out = illuminate(pos, normal, color, specularColor(spec));
    return expand(fogged(out, pos.xyz, spec.a, false), n);
}

@vertex fn plainNormal(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(2) normal: vec3f) -> Out {
    let out = illuminate(pos, normal, vec4f(1.0), vec4f(0.0));
    return expand(fogged(out, pos.xyz, 1.0, false), n);
}

@vertex fn plainNormalSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec3f, @location(2) normal: vec3f,
        @location(3) spec: vec4f) -> Out {
    let out = illuminate(pos, normal, vec4f(1.0), specularColor(spec));
    return expand(fogged(out, pos.xyz, spec.a, false), n);
}

fn testAlpha(color: vec4f, func: u32, b: f32) -> vec4f {
    /*tested if (func != 8u) {
        let a = saturate(color.a);
        let passAlpha = array<bool,8>(false, (a < b), (a == b), (a <= b),
            (a > b), (a != b), (a >= b), true);
        if (!passAlpha[func-1u]) { discard; }
    } */
    return color;
}

fn finishColor(input: Out) -> vec4f {
    /*clip clipFragment(input.clip0, input.clip1); */
    return encodeOutput(fogColor(input), (g.outputFlags >> 1u) & 3u);
}

fn fogColor(input: Out) -> vec4f {
    var color = testAlpha(input.color, g.alphaFunc, g.alphaRef);
    if ((g.flags & 2u) != 0u) {
        color = vec4f(color.rgb + input.highlight.rgb, color.a);
    }
    if ((g.flags & 64u) == 0u) { return color; }
    var factor = input.amount;
    if ((g.flags & 128u) != 0u) {
        let dist = select(1.0 / input.position.w, input.amount * input.position.w,
            (g.fogMode & 4u) != 0u);
        factor = fogFactor(dist, false);
    }
    return vec4f(mix(g.fogColor.rgb, color.rgb, saturate(factor)), color.a);
}

struct PixelState {
    alpha: vec4f,
    curve: vec4f,
    tint: vec4f,
}
@group(1) @binding(0) var<uniform> pixelState: PixelState;
// Only pipelines with a constant bias need to write fragment depth.
struct PixelResult {
    @location(0) color: vec4f,
    /*bias @builtin(frag_depth) depth: f32, */
}
fn fixedDepth(z: f32) -> f32 {
    var depth = z;
    /*bias depth = biasedDepth(z); */
    return depth;
}
var<private> keyedOut: bool = false;
fn fixedResult(z: f32, color: vec4f) -> PixelResult {
    /*tested if (keyedOut) { discard; } */
    var result: PixelResult;
    result.color = color;
    /*bias result.depth = z; */
    return result;
}

@fragment fn diffuse(@builtin(position) pos: vec4f, /*flat*/@location(0) color: vec4f
        /*clip , @location(12) clip0:vec4f, @location(13) clip1:vec2f */) -> PixelResult {
    let z = fixedDepth(pos.z);
    /*clip clipFragment(clip0, clip1); */
    let alpha = pixelState.alpha;
    return fixedResult(z, encodeOutput(testAlpha(color, u32(alpha.x), alpha.y), u32(alpha.z)));
}
@fragment fn diffuseFog(/*flat*/@location(0) color: vec4f, @location(10) amount: vec4f,
        @builtin(position) pos: vec4f
        /*clip , @location(12) clip0:vec4f, @location(13) clip1:vec2f */) -> PixelResult {
    let z = fixedDepth(pos.z);
    /*clip clipFragment(clip0, clip1); */
    let alpha = pixelState.alpha;
    let tested = testAlpha(color, u32(alpha.x), alpha.y);
    return fixedResult(z, encodeOutput(legacyFog(tested, amount, pos.w, pixelState.curve, pixelState.tint),
        u32(alpha.z)));
}

@vertex fn plain(@builtin(vertex_index) n:u32, @location(0) pos: vec3f) -> Out {
    let out = illuminate(pos, vec3f(0.0), vec4f(1.0), vec4f(0.0));
    return expand(fogged(out, pos.xyz, 1.0, false), n);
}

@vertex fn plainSpec(@builtin(vertex_index) n:u32, @location(0) pos: vec3f,
        @location(3) spec: vec4f) -> Out {
    let out = illuminate(pos, vec3f(0.0), vec4f(1.0), specularColor(spec));
    return expand(fogged(out, pos.xyz, spec.a, false), n);
}

@fragment fn shade(input: Out) -> PixelResult {
    let z = fixedDepth(input.position.z);
    if ((g.outputFlags & 8u) != 0u) {
        let v = TexturedOut(input.position, input.color, input.amount,
            vec4f(0.0), input.highlight, vec4f(0.0) /*clip , input.clip0, input.clip1 */);
        return fixedResult(z, combine(v, vec4f(0.0)));
    }
    return fixedResult(z, finishColor(input));
}

struct TexturedOut {
    @builtin(position) @invariant position: vec4f,
    /*flat*/@location(0) color: vec4f,
    @location(1) amount: f32,
    @location(2) uv: vec4f,
    /*flat*/@location(3) specular: vec4f,
    @location(4) uv1: vec4f,
    /*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */
}

// Upper 3x3 of the inverse transpose. As in the JS reference a singular
// matrix leaves the cofactors unscaled. Matrices arrive in column order.
fn transformNormal(m: mat4x4f, normal: vec3f) -> vec3f {
    let a = m[0]; let b = m[1]; let c = m[2]; let d = m[3];
    let cofactors = mat3x3f(
        cross(b.xyz,c.xyz) * d.w + cross(c.xyz,d.xyz) * b.w + cross(d.xyz,b.xyz) * c.w,
        cross(c.xyz,a.xyz) * d.w + cross(a.xyz,d.xyz) * c.w + cross(d.xyz,c.xyz) * a.w,
        cross(a.xyz,b.xyz) * d.w + cross(b.xyz,d.xyz) * a.w + cross(d.xyz,a.xyz) * b.w);
    let det = determinant(m);
    return cofactors * normal / select(det, 1.0, det == 0.0);
}

fn cameraNormal(normal: vec3f, mixed: bool) -> vec3f {
    let absent = (g.stage.x & 16u) == 0u;
    let fallback = vec3f(0.0, 0.0, 1.0);
    if (absent && !mixed) { return fallback; }
    let value = transformNormal(g.worldView, select(normal, fallback, absent));
    if ((g.flags & 16u) != 0u) { return direction(value); }
    return value;
}

fn generatedCoord(mode: u32, pos: vec3f, normal: vec3f, mixed: bool) -> vec3f {
    let camera = (g.worldView * vec4f(pos, 1.0)).xyz;
    if (mode == 2u) { return camera; }
    let axis = cameraNormal(normal, mixed);
    if (mode == 1u) { return axis; }
    let r = reflect(direction(camera), axis);
    if (mode == 3u) { return r; }
    let radius = length(vec3f(r.xy, r.z - 1.0));
    return vec3f(r.xy / (2.0 * radius) + 0.5, 0.0);
}

// Fixed vertex processing places the divisor in w before interpolation.
// The D3D matrix rows are the columns of the WGSL matrix.
fn carried(stage: u32, sets: array<vec4f, 8>, pos: vec3f, normal: vec3f, mixed: bool) -> vec4f {
    let desc = g.coordinates[stage];
    if (desc.y == 0u) { return vec4f(0.0); }
    let mode = desc.x >> 16u;
    let screen = (g.stage.x & 4u) != 0u;
    var raw: vec4f;
    if (mode == 0u) {
        raw = sets[desc.x];
        if (screen) { return raw; }
    } else {
        if (screen) { return select(vec4f(0.0,0.0,1.0,1.0), vec4f(0.0), mixed); }
        raw = vec4f(generatedCoord(mode, pos, normal, mixed), 0.0);
    }
    let axes = vec4u(0, 1, 2, 3);
    var value = select(vec4f(0.0), raw, axes < vec4u(desc.y));
    var width = desc.y;
    if (desc.z != 0u) {
        let padded = select(value, vec4f(1.0), axes == vec4u(width));
        width = desc.z;
        value = select(vec4f(0.0), g.textureMatrix[stage] * padded, axes < vec4u(width));
    }
    if (desc.w != 0u) { value.w = value[width - 1u]; }
    return value;
}

fn fixedStage(n: u32, pos: vec4f, color: vec4f, normal: vec3f,
        spec: vec4f, sets: array<vec4f, 8>, pointSize: f32, mixed: bool) -> TexturedOut {
    let fvf = g.stage.x;
    let base = select(vec4f(1.0), color, (fvf & 64u) != 0u);
    let s = select(vec4f(0.0,0.0,0.0,1.0), select(spec.bgra, spec, rgbaSpecular), (fvf & 128u) != 0u);
    let screenPos = (fvf & 4u) != 0u;
    var out: Out;
    if (screenPos) {
        out = positioned(pos, base);
    } else {
        out = illuminate(pos.xyz, select(vec3f(0.0), normal, (fvf & 16u) != 0u), base, s);
    }
    out = fogged(out, pos.xyz, s.a, screenPos);
    var a = carried(0u, sets, pos.xyz, normal, mixed);
    var b = carried(1u, sets, pos.xyz, normal, mixed);
    if ((g.flags & 32u) != 0u) {
        let corners = array<vec2f,6>(vec2f(-1,-1),vec2f(1,-1),vec2f(-1,1),
            vec2f(-1,1),vec2f(1,-1),vec2f(1,1));
        let corner = corners[n];
        var pixels = select(g.point.x, pointSize, (fvf & 32u) != 0u);
        let k = g.pointScale;
        if (k.w > 0.0) {
            let d = length((g.worldView * vec4f(pos.xyz,1.0)).xyz);
            pixels = k.w * sqrt(1.0 / (k.x + k.y*d + k.z*d*d)) * pixels;
        }
        pixels = min(max(pixels, g.point.y), g.point.z);
        let p = out.position;
        out.position = vec4f(p.xy + corner * pixels * 0.5 * g.scale * p.w, p.zw);
        if (g.sprite != 0u) {
            a = vec4f(corner * 0.5 + 0.5, 0.0, 1.0);
            b = a;
        }
    }
    // A programmable pixel stage consumes COLOR1, including the vertex fog
    // factor in alpha. The fixed combiner uses the computed highlight instead.
    var secondary = s;
    if ((g.flags & 1u) != 0u) {
        secondary = out.highlight;
    }
    return TexturedOut(out.position, out.color, out.amount, a, secondary, b /*clip , out.clip0, out.clip1 */);
}

@vertex fn textured(@builtin(vertex_index) n: u32, @location(0) pos: vec4f,
        @location(1) color: vec4f, @location(2) normal: vec3f,
        @location(3) spec: vec4f, @location(4) uv: vec4f, @location(5) uv1: vec4f,
        @location(6) pointSize: f32,
        @location(7) uv2: vec4f, @location(8) uv3: vec4f, @location(9) uv4: vec4f,
        @location(10) uv5: vec4f, @location(11) uv6: vec4f, @location(12) uv7: vec4f) -> TexturedOut {
    let sets = array(uv, uv1, uv2, uv3, uv4, uv5, uv6, uv7);
    return fixedStage(n, pos, color, normal, spec, sets, pointSize, false);
}

// The pixel translator assigns COLOR0..1, TEXCOORD0..7, FOG and PSIZE
// to locations 0..11.
struct MixedOut {
    @builtin(position) @invariant position: vec4f,
    /*flat*/@location(0) color: vec4f,
    /*flat*/@location(1) spec: vec4f,
    @location(2) uv: vec4f,
    @location(3) uv1: vec4f,
    @location(4) uv2: vec4f,
    @location(5) uv3: vec4f,
    @location(6) uv4: vec4f,
    @location(7) uv5: vec4f,
    @location(8) uv6: vec4f,
    @location(9) uv7: vec4f,
    @location(10) fog: vec4f,
    @location(11) size: vec4f,
    /*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */
}

@vertex fn fixedForPixel(@builtin(vertex_index) n: u32, @location(0) pos: vec4f,
        @location(1) color: vec4f, @location(2) normal: vec3f,
        @location(3) spec: vec4f, @location(4) uv: vec4f, @location(5) uv1: vec4f,
        @location(6) pointSize: f32,
        @location(7) uv2: vec4f, @location(8) uv3: vec4f, @location(9) uv4: vec4f,
        @location(10) uv5: vec4f, @location(11) uv6: vec4f, @location(12) uv7: vec4f) -> MixedOut {
    let sets = array(uv, uv1, uv2, uv3, uv4, uv5, uv6, uv7);
    let v = fixedStage(n, pos, color, normal, spec, sets, pointSize, true);
    let size = select(1.0, g.scene.w, (g.flags & 32u) != 0u);
    var secondary = v.specular;
    if ((g.flags & 1u) != 0u) {
        let a = select(1.0, spec.a, (g.stage.x & 128u) != 0u);
        let rgb = select(vec3f(0.0), specularColor(spec).rgb, (g.stage.x & 128u) != 0u);
        secondary = vec4f(select(rgb, v.specular.rgb, (g.flags & 2u) != 0u), a);
    }
    if ((g.flags & 32u) != 0u && g.sprite != 0u) {
        let c = v.uv;
        return MixedOut(v.position, v.color, secondary, c,c,c,c,c,c,c,c,
            vec4f(v.amount), vec4f(size) /*clip , v.clip0, v.clip1 */);
    }
    return MixedOut(v.position, v.color, secondary,
        v.uv, v.uv1, carried(2u, sets, pos.xyz, normal, true), carried(3u, sets, pos.xyz, normal, true), carried(4u, sets, pos.xyz, normal, true),
        carried(5u, sets, pos.xyz, normal, true), carried(6u, sets, pos.xyz, normal, true), carried(7u, sets, pos.xyz, normal, true),
        vec4f(v.amount), vec4f(size) /*clip , v.clip0, v.clip1 */);
}

// Each fixed entry point statically uses one binding type per stage.
@group(1) @binding(1) var shadowImage: texture_depth_2d;
@group(1) @binding(2) var shadowSampler: sampler_comparison;
@group(1) @binding(3) var shadowNext: texture_depth_2d;
@group(1) @binding(4) var shadowSamplerNext: sampler_comparison;
@group(1) @binding(1) var image2d: texture_2d<f32>;
@group(1) @binding(2) var sampler2d: sampler;
@group(1) @binding(3) var cubeImage: texture_cube<f32>;
@group(1) @binding(4) var cubeSampler: sampler;
@group(1) @binding(5) var volumeImage: texture_3d<f32>;
@group(1) @binding(6) var volumeSampler: sampler;

// As with shadowImage and image2d, each entry reads exactly one of
// the typed views for each slot.
@group(1) @binding(1) var cubeStart: texture_cube<f32>;
@group(1) @binding(1) var volumeStart: texture_3d<f32>;
@group(1) @binding(3) var volumeNext: texture_3d<f32>;
@group(1) @binding(3) var imageNext: texture_2d<f32>;
@group(1) @binding(4) var samplerNext: sampler;
struct Registers {
    current: vec4f,
    temp: vec4f,
    constant: u32,
}
fn stageArg(arg: u32, input: TexturedOut, tex: vec4f, regs: Registers) -> vec4f {
    var v = input.color;
    switch arg & 15u {
        case 1u: { v = regs.current; }
        case 2u: { v = tex; }
        case 3u: { v = unpack4x8unorm(g.stage.w).bgra; }
        case 4u: { v = input.specular; }
        case 5u: { v = regs.temp; }
        case 6u: { v = unpack4x8unorm(regs.constant).bgra; }
        default: {}
    }
    if ((arg & 16u) != 0u) { v = vec4f(1.0) - v; }
    return select(v, v.aaaa, (arg & 32u) != 0u);
}

fn stageOp(bits: u32, input: TexturedOut, tex: vec4f, regs: Registers) -> vec4f {
    let a = stageArg(bits >> 8u, input, tex, regs);
    let b = stageArg(bits >> 16u, input, tex, regs);
    let c = stageArg(bits >> 24u, input, tex, regs);
    switch bits & 255u {
        case 2u: { return a; }
        case 3u: { return b; }
        case 4u: { return a * b; }
        case 5u: { return 2.0 * a * b; }
        case 6u: { return 4.0 * a * b; }
        case 7u: { return a + b; }
        // Bias the first operand before adding the second. Rounding the sum
        // first changes the side of a half-LSB tie on normalized targets.
        case 8u: { return fma(a,vec4f(1.0),vec4f(-0.5)) + b; }
        case 9u: { return (fma(a,vec4f(1.0),vec4f(-0.5)) + b) * 2.0; }
        case 10u: { return a - b; }
        case 11u: { return a + b - a*b; }
        case 12u: { return mix(b,a,input.color.a); }
        case 16u: { return mix(b,a,regs.current.a); }
        case 13u: { return mix(b,a,tex.a); }
        case 14u: { return mix(b,a,unpack4x8unorm(g.stage.w).a); }
        case 15u: { return a + (1.0-tex.a)*b; }
        case 18u: { return a + a.a*b; }
        case 19u: { return a.aaaa + a*b; }
        case 20u: { return a + (1.0-a.a)*b; }
        case 21u: { return a.aaaa + (1.0-a)*b; }
        case 24u: { return vec4f(saturate(4.0*dot(a.rgb-vec3f(0.5),b.rgb-vec3f(0.5)))); }
        case 25u: { return c + a*b; }
        case 26u: { return mix(b,a,c); }
        default: { return regs.current; }
    }
}

fn stepColor(ops: vec2u, input: TexturedOut, tex: vec4f, regs: Registers) -> vec4f {
    if ((ops.x & 255u) == 1u) { return regs.current; }
    let color = saturate(stageOp(ops.x,input,tex,regs));
    // DOTPRODUCT3 owns the alpha channel too, irrespective of ALPHAOP.
    if ((ops.x & 255u) == 24u) { return color; }
    return vec4f(color.rgb, saturate(stageOp(ops.y,input,tex,regs).a));
}

// @long-chain
// Keep the variable-length loop free of nested switches. In particular,
// software Vulkan compilers spend disproportionate time lowering divergent
// control flow when several stageArg switches appear inside a loop.
fn chainArg(arg: u32, input: TexturedOut, tex: vec4f, regs: Registers) -> vec4f {
    let args = array<vec4f,8>(input.color, regs.current, tex, unpack4x8unorm(g.stage.w).bgra,
        input.specular, regs.temp, unpack4x8unorm(regs.constant).bgra, input.color);
    let base = args[min(arg & 15u, 7u)];
    let v = select(base, vec4f(1.0) - base, (arg & 16u) != 0u);
    return select(v, v.aaaa, (arg & 32u) != 0u);
}

fn chainOp(bits: u32, input: TexturedOut, tex: vec4f, regs: Registers) -> vec4f {
    let a = chainArg(bits >> 8u, input, tex, regs);
    let b = chainArg(bits >> 16u, input, tex, regs);
    let c = chainArg(bits >> 24u, input, tex, regs);
    let current = regs.current;
    let signedSum = fma(a,vec4f(1.0),vec4f(-0.5)) + b;
    let dot3 = vec4f(4.0*dot(a.rgb-vec3f(0.5),b.rgb-vec3f(0.5)));
    let values = array<vec4f,27>(
        current, current, a, b, a*b, 2.0*a*b, 4.0*a*b, a+b, signedSum, signedSum*2.0, a-b,
        a+b-a*b, mix(b,a,input.color.a), mix(b,a,tex.a), mix(b,a,unpack4x8unorm(g.stage.w).a),
        a+(1.0-tex.a)*b, mix(b,a,regs.current.a), current, a+a.a*b, a.aaaa+a*b,
        a+(1.0-a.a)*b, a.aaaa+(1.0-a)*b, current, current, dot3, c+a*b, mix(b,a,c));
    let op = bits & 255u;
    return saturate(values[select(0u, op, op < 27u)]);
}

fn chainStep(input: TexturedOut, stage: vec4u, tex: vec4f, initial: Registers) -> Registers {
    var regs = initial;
    let op = stage.x & 255u;
    let bump = op == 22u || op == 23u;
    regs.constant = stage.z;
    let color = chainOp(stage.x,input,tex,regs);
    let alpha = chainOp(stage.y,input,tex,regs).a;
    let value = vec4f(color.rgb, select(alpha, color.a, op == 24u));
    let temp = (stage.w & 15u) == 5u;
    regs.temp = select(regs.temp, value, !bump && temp);
    regs.current = select(regs.current, value, !bump && !temp);
    return regs;
}

fn combineChain(input: TexturedOut, first: vec4f, second: vec4f) -> vec4f {
    var regs = Registers(input.color,vec4f(0.0),0u);
    let count = (g.outputFlags >> 8u) & 15u;
    for (var i = 0u; i < count; i++) {
        let stage = g.combiners[i];
        let slot = stage.w >> 8u;
        let tex = select(select(vec4f(0.0), first, slot == 1u), second, slot == 2u);
        regs = chainStep(input,stage,tex,regs);
    }
    return finishColor(Out(input.position,regs.current,input.amount,input.specular
        /*clip , input.clip0, input.clip1 */));
}

// @end-chain
fn combine(input: TexturedOut, tex: vec4f) -> vec4f {
// @long-chain
    if ((g.outputFlags >> 8u) != 0u) { return combineChain(input,tex,vec4f(0.0)); }
// @end-chain
    var regs = Registers(input.color,vec4f(0.0),g.options.x);
    let result = stepColor(g.stage.yz,input,tex,regs);
    if ((g.sampling.w & 15u) == 5u) { regs.temp = result; } else { regs.current = result; }
    if ((g.outputFlags & 16u) != 0u && (g.options1.z & 15u) != 5u) {
        regs.constant = g.second.z;
        regs.current = stepColor(g.second.xy,input,vec4f(0.0),regs);
    }
    return finishColor(Out(input.position, regs.current, input.amount, input.specular
        /*clip , input.clip0, input.clip1 */));
}

fn coordinate(value: f32, mode: u32, texels: f32, mirrorOnce: bool) -> f32 {
    if (mode == 1u) { return value; }
    var t = select(value, abs(value), mirrorOnce);
    if (mode == 2u) { t = 1.0 - abs(fract(t * 0.5) * 2.0 - 1.0); }
    let halfTexel = 0.5 / texels;
    return clamp(t, halfTexel, 1.0 - halfTexel);
}

fn readStage(image: texture_2d<f32>, samp: sampler, coords: vec2f,
        bits: u32, borderColor: u32, sampling: vec4u) -> vec4f {
    let size = vec2f(textureDimensions(image, 0));
    let dx = dpdx(coords * size);
    let dy = dpdy(coords * size);
    let base = f32(sampling.x);
    let bias = bitcast<f32>(sampling.y);
    let minLevel = max(0.0, f32(bits >> 24u) - base);
    let maxLevel = f32(textureNumLevels(image) - 1u);
    let lod = clamp(0.5 * log2(max(max(dot(dx,dx),dot(dy,dy)),1e-12)) + bias,
        min(minLevel,maxLevel), maxLevel);
    let mip = (bits >> 10u) & 3u;
    var level = 0.0;
    if (mip == 1u) { level = round(lod); }
    if (mip == 2u) { level = lod; }
    let dim = max(floor(size / exp2(floor(level))),vec2f(1.0));
    let mirror = sampling.z;
    var uv = vec2f(coordinate(coords.x,bits & 3u,dim.x,(mirror & 1u) != 0u),
        coordinate(coords.y,(bits >> 2u) & 3u,dim.y,(mirror & 2u) != 0u));
    let filterBits = bits >> select(6u,8u,lod + base > 0.0);
    if ((filterBits & 3u) < 2u) { uv = (floor(uv * dim) + 0.5) / dim; }
    if ((mirror & 8u) != 0u) {
        let texel = textureLoad(image, vec2i(clamp(floor(uv * size), vec2f(0.0), size - 1.0)), 0);
        let key = unpack4x8unorm(mirror >> 8u).bgr;
        keyedOut = keyedOut || all(abs(texel.rgb - key) < vec3f(0.5 / 255.0));
    }
    var pixel = textureSampleLevel(image, samp, uv, level);
    let style = (bits >> 17u) & 127u;
    if ((style & 32u) != 0u) { pixel = vec4f(pixel.yx,1.0,1.0); }
    if ((style & 3u) == 2u) { pixel = vec4f(pixel.x,1.0,1.0,1.0); }
    if ((style & 3u) == 3u) { pixel = vec4f(pixel.xy,1.0,1.0); }
    let border = ((bits & 3u) == 0u && (coords.x < 0.0 || coords.x > 1.0))
        || ((bits & 12u) == 0u && (coords.y < 0.0 || coords.y > 1.0));
    return select(pixel, unpack4x8unorm(borderColor).bgra, border);
}

fn projectedUV(stage: u32, uv: vec4f) -> vec2f {
    if (g.coordinates[stage].w == 0u) { return uv.xy; }
    return select(uv.xy / uv.w, vec2f(0.0), uv.w == 0.0);
}
fn projectedXYZ(stage: u32, uv: vec4f) -> vec3f {
    return select(uv.xyz, uv.xyz / uv.w, g.coordinates[stage].w != 0u);
}
fn run_shade2d(input: TexturedOut) -> vec4f {
    let tex = readStage(image2d,sampler2d,projectedUV(0u,input.uv),g.options.z,g.options.y,g.sampling);
    return combine(input, tex);
}

fn readShadow(image: texture_depth_2d, samp: sampler_comparison, stage: u32, uv: vec4f) -> vec4f {
    // Match the fixed reference. Projection divides the comparison value
    // as well as UV. Filtering blends comparison results, not raw depths.
    var value = uv.xyz;
    if (g.coordinates[stage].w != 0u) {
        value = select(uv.xyz / uv.w, vec3f(0.0), uv.w == 0.0);
    }
    return vec4f(textureSampleCompareLevel(image, samp, value.xy, saturate(value.z)));
}

fn run_shadeShadow(input: TexturedOut) -> vec4f {
    return combine(input, readShadow(shadowImage, shadowSampler, 0u, input.uv));
}

struct NextStage {
    regs: Registers,
    coord: vec4f,
    luminance: f32,
}

fn nextStage(input: TexturedOut, first: vec4f) -> NextStage {
    var regs = Registers(input.color,vec4f(0.0),g.options.x);
    var coord = input.uv1;
    let op = g.stage.y & 255u;
    var luminance = 1.0;
    if (op == 22u || op == 23u) {
        coord += vec4f(g.bump.xy * first.x + g.bump.zw * first.y,0.0,0.0);
        if (op == 23u) { luminance = saturate(first.b * g.luminance.x + g.luminance.y); }
    } else {
        let v = stepColor(g.stage.yz,input,first,regs);
        if ((g.sampling.w & 15u) == 5u) { regs.temp = v; } else { regs.current = v; }
    }
    return NextStage(regs, coord, luminance);
}

fn finishPair(input: TexturedOut, stage: NextStage, second: vec4f) -> vec4f {
    var regs = stage.regs;
    let tex = vec4f(second.rgb * stage.luminance,second.a);
    regs.constant = g.second.z;
    if ((g.stage.y & 255u) != 1u && (g.options1.z & 15u) != 5u) {
        regs.current = stepColor(g.second.xy,input,tex,regs);
    }
    return finishColor(Out(input.position,regs.current,input.amount, input.specular
        /*clip , input.clip0, input.clip1 */));
}

fn colorFirst(input: TexturedOut) -> NextStage {
    return nextStage(input, readStage(image2d,sampler2d,projectedUV(0u,input.uv),
        g.options.z,g.options.y,g.sampling));
}
fn shadowFirst(input: TexturedOut) -> NextStage {
    return nextStage(input, readShadow(shadowImage,shadowSampler,0u,input.uv));
}
fn colorSecond(input: TexturedOut, stage: NextStage) -> vec4f {
    return finishPair(input, stage, readStage(imageNext,samplerNext,projectedUV(1u,stage.coord),
        g.options1.y,g.options1.x,g.sampling1));
}
fn shadowSecond(input: TexturedOut, stage: NextStage) -> vec4f {
    return finishPair(input, stage, readShadow(shadowNext,shadowSamplerNext,1u,stage.coord));
}
fn run_shadePair(input: TexturedOut) -> vec4f {
// @long-chain
    if ((g.outputFlags >> 8u) != 0u) {
        let first = readStage(image2d,sampler2d,projectedUV(0u,input.uv),g.options.z,g.options.y,g.sampling);
        var coord = input.uv1;
        var luminance = 1.0;
        let op = g.stage.y & 255u;
        if (op == 22u || op == 23u) {
            coord += vec4f(g.bump.xy * first.x + g.bump.zw * first.y,0.0,0.0);
            if (op == 23u) { luminance = saturate(first.b * g.luminance.x + g.luminance.y); }
        }
        let second = readStage(imageNext,samplerNext,projectedUV(1u,coord),g.options1.y,g.options1.x,g.sampling1);
        return combineChain(input,first,vec4f(second.rgb * luminance,second.a));
    }
// @end-chain
    return colorSecond(input, colorFirst(input));
}
fn run_shadeShadowColor(input: TexturedOut) -> vec4f {
    return colorSecond(input, shadowFirst(input));
}
fn run_shadeColorShadow(input: TexturedOut) -> vec4f {
    return shadowSecond(input, colorFirst(input));
}
fn run_shadeShadowPair(input: TexturedOut) -> vec4f {
    return shadowSecond(input, shadowFirst(input));
}

// A cube sampled at a texel boundary needs the D3D face tie-break
// (X, then Y, then Z) and that face's own orientation for point filtering.
fn readCube(image: texture_cube<f32>, samp: sampler, direction: vec3f, bits: u32, sampling: vec4u) -> vec4f {
    let pointMag = ((bits >> 6u) & 3u) < 2u;
    let pointMin = ((bits >> 8u) & 3u) < 2u;
    if (!pointMag && !pointMin) {
        return textureSample(image,samp,direction);
    }

    let axes = abs(direction);
    let major = max(max(max(axes.x,axes.y),axes.z),1e-12);
    let edge = textureDimensions(image,0).x;
    let size = f32(edge);
    let base = f32(sampling.x);
    let bias = bitcast<f32>(sampling.y);
    let top = base + f32(textureNumLevels(image) - 1u);
    let dx = dpdx(direction) / major * size * 0.5;
    let dy = dpdy(direction) / major * size * 0.5;
    let lod = clamp(0.5 * log2(max(max(dot(dx,dx),dot(dy,dy)),1e-12)) + bias,
        min(f32(bits >> 24u),top),top);
    if (pointMag != pointMin) {
        // Keep implicit gradients for the unmodified linear branch.
        let linear = textureSample(image,samp,direction);
        if (!select(pointMag,pointMin,lod > 0.0)) { return linear; }
    }
    let mip = (bits >> 10u) & 3u;
    var level = 0.0;
    if (mip == 1u) { level = max(round(lod) - base,0.0); }
    if (mip == 2u) { level = max(lod - base,0.0); }
    // An approximate exp2 can round a power-of-two mip edge down by a texel.
    let texels = f32(max(edge >> u32(floor(level)),1u));
    let face = direction / major;
    let xMajor = axes.x >= axes.y && axes.x >= axes.z;
    let yMajor = !xMajor && axes.y >= axes.z;
    var signs = vec3f(select(-1.0,1.0,face.z >= 0.0),-1.0,1.0);
    if (xMajor) {
        signs = vec3f(1.0,-1.0,select(1.0,-1.0,face.x >= 0.0));
    } else if (yMajor) {
        signs = vec3f(1.0,1.0,select(-1.0,1.0,face.y >= 0.0));
    }
    let index = min(floor((signs * face * 0.5 + 0.5) * texels),vec3f(texels - 1.0));
    let center = signs * ((index + 0.5) / texels * 2.0 - 1.0);
    let towards = select(center,face,vec3<bool>(xMajor,yMajor,!xMajor && !yMajor));
    return textureSampleLevel(image,samp,towards,level);
}

fn cubeColor(image: texture_cube<f32>, samp: sampler, dir: vec3f, bits: u32, sampling: vec4u) -> vec4f {
    let c = readCube(image,samp,dir,bits,sampling);
    return select(c,vec4f(c.yx,1.0,1.0),(bits & (32u << 17u)) != 0u);
}
fn run_shadeCube(input: TexturedOut) -> vec4f {
    return combine(input,cubeColor(cubeImage,cubeSampler,projectedXYZ(0u,input.uv),g.options.z,g.sampling));
}
fn cubeFirst(input: TexturedOut) -> NextStage {
    return nextStage(input,cubeColor(cubeStart,sampler2d,projectedXYZ(0u,input.uv),g.options.z,g.sampling));
}
fn cubeSecond(input: TexturedOut, stage: NextStage) -> vec4f {
    return finishPair(input,stage,cubeColor(cubeImage,cubeSampler,projectedXYZ(1u,stage.coord),
        g.options1.y,g.sampling1));
}
fn readVolume(image: texture_3d<f32>, samp: sampler, raw: vec3f,
        bits: u32, borderColor: u32, sampling: vec4u) -> vec4f {
    // A volume has three addressed axes. Compute the level before folding
    // coordinates so seams and borders do not introduce false gradients.
    let extent = textureDimensions(image,0);
    let size = vec3f(extent);
    let dx = dpdx(raw * size);
    let dy = dpdy(raw * size);
    let base = f32(sampling.x);
    let top = base + f32(textureNumLevels(image) - 1u);
    let bias = bitcast<f32>(sampling.y);
    let lod = clamp(0.5 * log2(max(max(dot(dx,dx),dot(dy,dy)),1e-12)) + bias,
        min(f32(bits >> 24u),top),top);
    let mip = (bits >> 10u) & 3u;
    var level = 0.0;
    if (mip == 1u) { level = max(round(lod) - base,0.0); }
    if (mip == 2u) { level = max(lod - base,0.0); }
    let dim = vec3f(max(extent >> vec3u(u32(floor(level))),vec3u(1u)));
    let mirror = sampling.z;
    var uvw = vec3f(coordinate(raw.x,bits & 3u,dim.x,(mirror & 1u) != 0u),
        coordinate(raw.y,(bits >> 2u) & 3u,dim.y,(mirror & 2u) != 0u),
        coordinate(raw.z,(bits >> 4u) & 3u,dim.z,(mirror & 4u) != 0u));
    let filterBits = bits >> select(6u,8u,lod > 0.0);
    if ((filterBits & 3u) < 2u) { uvw = (floor(uvw * dim) + 0.5) / dim; }
    let c = textureSampleLevel(image,samp,uvw,level);
    let pixel = select(c,vec4f(c.yx,1.0,1.0),(bits & (32u << 17u)) != 0u);
    let border = ((bits & 3u) == 0u && (raw.x < 0.0 || raw.x > 1.0))
        || ((bits & 12u) == 0u && (raw.y < 0.0 || raw.y > 1.0))
        || ((bits & 48u) == 0u && (raw.z < 0.0 || raw.z > 1.0));
    return select(pixel,unpack4x8unorm(borderColor).bgra,border);
}

fn run_shadeVolume(input: TexturedOut) -> vec4f {
    return combine(input,readVolume(volumeImage,volumeSampler,projectedXYZ(0u,input.uv),
        g.options.z,g.options.y,g.sampling));
}
fn volumeFirst(input: TexturedOut) -> NextStage {
    return nextStage(input,readVolume(volumeStart,sampler2d,projectedXYZ(0u,input.uv),
        g.options.z,g.options.y,g.sampling));
}
fn volumeSecond(input: TexturedOut, stage: NextStage) -> vec4f {
    return finishPair(input,stage,readVolume(volumeNext,samplerNext,projectedXYZ(1u,stage.coord),
        g.options1.y,g.options1.x,g.sampling1));
}

// A programmable VS writes vec4 varyings. Adapt its interface to the
// existing fixed stages without regenerating the sampler or TSS logic.
struct ProgramOut {
    @builtin(position) position: vec4f,
    /*flat*/@location(0) color: vec4f,
    /*flat*/@location(1) spec: vec4f,
    @location(2) uv: vec4f,
    @location(3) uv1: vec4f,
// @many
    @location(4) uv2: vec4f,
    @location(5) uv3: vec4f,
    @location(6) uv4: vec4f,
    @location(7) uv5: vec4f,
    @location(8) uv6: vec4f,
    @location(9) uv7: vec4f,
// @end-many
    @location(10) amount: vec4f,
    /*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */
}
fn postInput(i: ProgramOut) -> TexturedOut {
    let factor = select(i.amount.x, i.amount.y, (g.flags & 128u) != 0u);
    return TexturedOut(i.position,i.color,factor,i.uv,i.spec,i.uv1 /*clip , i.clip0, i.clip1 */);
}
@fragment fn shade2d(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shade2d(input));
}
@fragment fn post_constant(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, combine(postInput(input), vec4f(0.0)));
}
@fragment fn post_shade2d(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shade2d(postInput(input)));
}
@fragment fn shadePair(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadePair(input));
}
@fragment fn post_shadePair(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadePair(postInput(input)));
}
@fragment fn shadeShadow(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadow(input));
}
@fragment fn post_shadeShadow(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadow(postInput(input)));
}
@fragment fn shadeShadowColor(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadowColor(input));
}
@fragment fn post_shadeShadowColor(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadowColor(postInput(input)));
}
@fragment fn shadeColorShadow(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeColorShadow(input));
}
@fragment fn post_shadeColorShadow(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeColorShadow(postInput(input)));
}
@fragment fn shadeShadowPair(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadowPair(input));
}
@fragment fn post_shadeShadowPair(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeShadowPair(postInput(input)));
}
@fragment fn shadeCube(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeCube(input));
}
@fragment fn post_shadeCube(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeCube(postInput(input)));
}
@fragment fn shadeVolume(input: TexturedOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeVolume(input));
}
@fragment fn post_shadeVolume(input: ProgramOut) -> PixelResult {
    let z = fixedDepth(input.position.z);
    return fixedResult(z, run_shadeVolume(postInput(input)));
}

// @many
// Additional slots share the same group as the first two 2D reads.
// Only resources statically used by each entry point enter its layout.
@group(1) @binding(5) var image2: texture_2d<f32>;
@group(1) @binding(6) var samp2: sampler;
@group(1) @binding(7) var image3: texture_2d<f32>;
@group(1) @binding(8) var samp3: sampler;
@group(1) @binding(9) var image4: texture_2d<f32>;
@group(1) @binding(10) var samp4: sampler;
@group(1) @binding(11) var image5: texture_2d<f32>;
@group(1) @binding(12) var samp5: sampler;
@group(1) @binding(13) var image6: texture_2d<f32>;
@group(1) @binding(14) var samp6: sampler;
@group(1) @binding(15) var image7: texture_2d<f32>;
@group(1) @binding(16) var samp7: sampler;

@vertex fn texturedMany(@builtin(vertex_index) n: u32, @location(0) pos: vec4f,
        @location(1) color: vec4f, @location(2) normal: vec3f,
        @location(3) spec: vec4f, @location(4) uv: vec4f, @location(5) uv1: vec4f,
        @location(6) pointSize: f32,
        @location(7) uv2: vec4f, @location(8) uv3: vec4f, @location(9) uv4: vec4f,
        @location(10) uv5: vec4f, @location(11) uv6: vec4f, @location(12) uv7: vec4f) -> MixedOut {
    let sets = array(uv, uv1, uv2, uv3, uv4, uv5, uv6, uv7);
    let v = fixedStage(n, pos, color, normal, spec, sets, pointSize, false);
    let sprite = (g.flags & 32u) != 0u && g.sprite != 0u;
    return MixedOut(v.position, v.color, v.specular, v.uv, v.uv1,
        select(carried(2u,sets,pos.xyz,normal,false),v.uv,sprite),
        select(carried(3u,sets,pos.xyz,normal,false),v.uv,sprite),
        select(carried(4u,sets,pos.xyz,normal,false),v.uv,sprite),
        select(carried(5u,sets,pos.xyz,normal,false),v.uv,sprite),
        select(carried(6u,sets,pos.xyz,normal,false),v.uv,sprite),
        select(carried(7u,sets,pos.xyz,normal,false),v.uv,sprite),
        vec4f(v.amount),vec4f(0.0) /*clip , v.clip0, v.clip1 */);
}

// A preceding bump offsets only flat coordinates. Luminance applies
// to the sampled RGB even when the next stage is a cube or a volume.
fn movedAt(index: u32, uv: vec4f, previous: vec4f) -> vec4f {
    let op = g.readState[3u * index + 1u].y;
    if (op != 22u && op != 23u) { return uv; }
    let bump = bitcast<vec4f>(g.readState[3u * index + 2u]);
    return uv + vec4f(bump.xy * previous.x + bump.zw * previous.y,0.0,0.0);
}
fn litAt(index: u32, tex: vec4f, previous: vec4f) -> vec4f {
    let params = g.readState[3u * index + 1u];
    if (params.y != 23u) { return tex; }
    let luminance = saturate(previous.b * bitcast<f32>(params.z) + bitcast<f32>(params.w));
    return vec4f(tex.rgb * luminance,tex.a);
}
fn readAt(image: texture_2d<f32>, samp: sampler, index: u32, uv: vec4f, previous: vec4f) -> vec4f {
    let state = g.readState[3u * index];
    let sampling = vec4u(state.zw,g.readState[3u * index + 1u].x,0u);
    let coords = projectedUV(index,movedAt(index,uv,previous));
    return litAt(index,readStage(image,samp,coords,state.x,state.y,sampling),previous);
}
fn cubeAt(image: texture_cube<f32>, samp: sampler, index: u32, uv: vec4f, previous: vec4f) -> vec4f {
    let state = g.readState[3u * index];
    let sampling = vec4u(state.zw,0u,0u);
    return litAt(index,cubeColor(image,samp,projectedXYZ(index,uv),state.x,sampling),previous);
}
fn volumeAt(image: texture_3d<f32>, samp: sampler, index: u32, uv: vec4f, previous: vec4f) -> vec4f {
    let state = g.readState[3u * index];
    let sampling = vec4u(state.zw,g.readState[3u * index + 1u].x,0u);
    return litAt(index,readVolume(image,samp,projectedXYZ(index,uv),state.x,state.y,sampling),previous);
}
// INTZ exposes the stored depth itself, replicated to RGBA just like
// a programmable TEXLD. The depth binding uses a non-filtering sampler.
fn depthAt(image: texture_depth_2d, samp: sampler, index: u32, uv: vec4f,
        previous: vec4f) -> vec4f {
    let coords = projectedUV(index,movedAt(index,uv,previous));
    return litAt(index,vec4f(textureSampleLevel(image,samp,coords,0)),previous);
}
fn compareAt(image: texture_depth_2d, samp: sampler_comparison, index: u32, uv: vec4f,
        previous: vec4f) -> vec4f {
    return litAt(index,readShadow(image,samp,index,movedAt(index,uv,previous)),previous);
}

// All derivatives are taken before the dynamic combiner loop. Slot zero
// supplies the untextured stages. Slots 1..8 contain the compacted reads.
alias Samples = array<vec4f,9>;

fn samples1(v: MixedOut) -> Samples {
    var tex: Samples;
    tex[1] = readAt(image2d,sampler2d,0u,v.uv,tex[0]);
    return tex;
}
fn samples2(v: MixedOut) -> Samples {
    var tex = samples1(v);
    tex[2] = readAt(imageNext,samplerNext,1u,v.uv1,tex[1]);
    return tex;
}
fn samples3(v: MixedOut) -> Samples {
    var tex = samples2(v);
    tex[3] = readAt(image2,samp2,2u,v.uv2,tex[2]);
    return tex;
}
fn samples4(v: MixedOut) -> Samples {
    var tex = samples3(v);
    tex[4] = readAt(image3,samp3,3u,v.uv3,tex[3]);
    return tex;
}
fn samples5(v: MixedOut) -> Samples {
    var tex = samples4(v);
    tex[5] = readAt(image4,samp4,4u,v.uv4,tex[4]);
    return tex;
}
fn samples6(v: MixedOut) -> Samples {
    var tex = samples5(v);
    tex[6] = readAt(image5,samp5,5u,v.uv5,tex[5]);
    return tex;
}
fn samples7(v: MixedOut) -> Samples {
    var tex = samples6(v);
    tex[7] = readAt(image6,samp6,6u,v.uv6,tex[6]);
    return tex;
}
fn samples8(v: MixedOut) -> Samples {
    var tex = samples7(v);
    tex[8] = readAt(image7,samp7,7u,v.uv7,tex[7]);
    return tex;
}

fn combineMany(v: MixedOut, tex: Samples) -> vec4f {
    let input = TexturedOut(v.position,v.color,v.fog.x,v.uv,v.spec,v.uv1 /*clip , v.clip0, v.clip1 */);
    var regs = Registers(input.color,vec4f(0.0),0u);
    let count = (g.outputFlags >> 8u) & 15u;
    for (var i = 0u; i < count; i++) {
        let stage = g.combiners[i];
        regs = chainStep(input,stage,tex[stage.w >> 8u],regs);
    }
    return finishColor(Out(input.position,regs.current,input.amount,input.specular
        /*clip , input.clip0, input.clip1 */));
}

@fragment fn shadeMany3(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples3(v)));
}
@fragment fn shadeMany4(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples4(v)));
}
@fragment fn shadeMany5(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples5(v)));
}
@fragment fn shadeMany6(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples6(v)));
}
@fragment fn shadeMany7(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples7(v)));
}
@fragment fn shadeMany8(v: MixedOut) -> PixelResult {
    let z = fixedDepth(v.position.z);
    return fixedResult(z,combineMany(v,samples8(v)));
}

// Preserve the logical stage number of each compacted texture. A programmable
// VS owns its output coordinates, including the divisor of a projected stage.
fn postMany(i: ProgramOut) -> MixedOut {
    let v = postInput(i);
    let uv = array(i.uv,i.uv1,i.uv2,i.uv3,i.uv4,i.uv5,i.uv6,i.uv7);
    return MixedOut(v.position,v.color,v.specular,
        uv[g.coordinates[0].x],uv[g.coordinates[1].x],uv[g.coordinates[2].x],uv[g.coordinates[3].x],
        uv[g.coordinates[4].x],uv[g.coordinates[5].x],uv[g.coordinates[6].x],uv[g.coordinates[7].x],
        vec4f(v.amount),vec4f(0.0) /*clip , v.clip0, v.clip1 */);
}

@fragment fn post_shadeMany1(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples1(v)));
}
@fragment fn post_shadeMany2(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples2(v)));
}
@fragment fn post_shadeMany3(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples3(v)));
}
@fragment fn post_shadeMany4(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples4(v)));
}
@fragment fn post_shadeMany5(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples5(v)));
}
@fragment fn post_shadeMany6(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples6(v)));
}
@fragment fn post_shadeMany7(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples7(v)));
}
@fragment fn post_shadeMany8(i: ProgramOut) -> PixelResult {
    let z = fixedDepth(i.position.z);
    let v = postMany(i);
    return fixedResult(z,combineMany(v,samples8(v)));
}
// @end-many
