/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The fixed-function GL pipeline, as a shader pair and a pipeline descriptor.
 *
 * Everything a draw's picture depends on is folded into one `DrawState`, and
 * that state is the cache key: every field read on the way to the shader or
 * the descriptor is a field the key names, written side by side so that one
 * cannot grow without the other. A key that folds less than the pipeline
 * reads hands two different draws one pipeline, and the second renders with
 * the first's blend or texture environment and reports nothing.
 *
 * The arithmetic is the specification's and the same as the processor
 * pipeline's (`pipeline.js`, `texture.js`), which is what the byte-exact tests
 * hold to: this file writes the formula in WGSL, that one in JavaScript, and
 * they agree by construction of both from the same tables. What only a device
 * can show is that the compiled shader computes what the text says.
 *
 * Two conventions cross here and are decided once:
 *
 * - **Clip space.** GL's depth runs from -w to w and WebGPU's from 0 to w, so
 *   the vertex stage remaps z; x and y and the y direction are the same in
 *   both, and so is the winding a front face is judged by, so nothing is
 *   flipped on the way through.
 * - **Texture coordinates are projective.** A unit samples at s/q, t/q, which
 *   is what a light projection through texture generation relies on; a plain
 *   coordinate carries q = 1 and the division is an identity.
 */

import { GL } from './constants.js';
import {
    CLIP_REMAP, FRAGMENT_PROGRAM_GROUP, VARYING_TEXCOORDS, emitFragment, emitVertex, needsOf,
    vertexOutStruct,
    samplerBinding,
} from './arb-wgsl.js';
import {
    blockDeclaration, emitStage, feedbackLeaves, geometryDrawStage, geometryInputRegisters,
    interfaceStruct, registersOf,
    samplerTypeOf, samplerVarTypeOf, textureTypeOf,
} from './glsl-wgsl.js';
import {
    controlEntry, evaluationComputeEntry, evaluationEntry, tessRegisters,
} from './glsl-wgsl-tess.js';
import { swizzledTexel } from './objects.js';

/**
 * @typedef {Object} UnitState
 *     One enabled, complete texture unit, reduced to what the formula reads.
 * @property {number} index         the unit, and the coordinate set it reads
 * @property {boolean} cube
 * @property {number} mode          GL_TEXTURE_ENV_MODE
 * @property {import('./texture.js').CombineState} combine
 * @property {boolean} hasColour    the base format carries colour
 * @property {boolean} hasAlpha     the base format carries alpha
 * @property {boolean} intensity    GL_INTENSITY, which is both at once
 * @property {boolean} rgbOnly      GL_RGB, where DECAL is a plain replace
 * @property {(number | null)[]} generation   per coordinate: the texgen mode, or null
 * @property {boolean} [rectangle]  a rectangle texture (3.1), read at texel coordinates
 * @property {string} [swizzle]  the texture's swizzle (`objects.js` swizzleCode), empty for none
 */

/**
 * @typedef {Object} DrawState
 *     Everything a pipeline depends on. Every field here is in the key.
 * @property {import('./gpu-layout.js').DrawAttribute[]} attributes
 * @property {number[]} strides         per slot
 * @property {string} [steps]   per slot, `i` where it steps by instance and `v` by
 *           vertex; empty or absent when every slot steps by vertex
 * @property {'point-list' | 'line-list' | 'triangle-list'} topology
 * @property {string} targetFormat
 * @property {string} depthFormat
 * @property {UnitState[]} units
 * @property {boolean} colourSum
 * @property {{ mode: number, fromCoordinate: boolean } | null} fog
 * @property {boolean} [fogCoordinate]  with fog off, whether a fragment program is given the
 *           fog coordinate rather than the distance from the eye
 * @property {number | null} alphaFunc  null when the alpha test is off
 * @property {string} [stipple]  the polygon stipple's words in hex, its bottom row
 *           first, for filled primitives drawn under one (`context-legacy.js`);
 *           empty or absent otherwise
 * @property {boolean} flat
 * @property {import('./pipeline.js').SceneBlend | null} blend
 * @property {{ test: boolean, func: number, write: boolean }} depth
 * @property {{ func: number, fail: number, zfail: number, zpass: number,
 *              readMask: number, writeMask: number } | null} stencil
 * @property {{ func: number, fail: number, zfail: number, zpass: number,
 *              readMask: number, writeMask: number } | null} [stencilBack]
 *           GL_EXT_stencil_two_side's back-face ops. A state with no back
 *           record is one-sided: both faces get the front's ops. Optional
 *           only for this file's own pre-extension test fixtures -- every
 *           production caller (`gpu.js`) always supplies it, present exactly
 *           when `stencil` is.
 * @property {'none' | 'front' | 'back'} cull
 * @property {boolean} frontIsCcw
 * @property {number} viewportHeight  the render target's rows; fragment.position reads it
 * @property {number} colourMask     bits: red 1, green 2, blue 4, alpha 8
 * @property {boolean} [depthClamp]  depth clamped to the range rather than clipped (GL_DEPTH_CLAMP)
 * @property {{ factor: number, units: number, clamp: number } | null} polygonOffset
 * @property {import('./pipeline.js').SceneProgram | null} vertexProgram
 *           the enabled, loaded vertex program; null draws the fixed stage
 * @property {import('./pipeline.js').SceneProgram | null} fragmentProgram
 * @property {LightingState | null} [lighting]
 *           the fixed pipeline's lighting, when it is on and no vertex
 *           program takes its place; absent or null draws unlit
 * @property {import('./arb-wgsl.js').ClipState | null} [clip]
 *           the enabled user clip planes, in the uniform block's order, and
 *           whether the device clips by the distances a vertex stage writes
 *           (`clip-distances`) or the fragment stage discards what they cut
 * @property {{ format: string, mask: number,
 *     blend?: boolean | import('./pipeline.js').SceneBlend }[]} [targets]  the colour
 *           targets, `blend` false for a draw buffer blending is disabled for
 *           (glDisablei) where `blend` is on for another, or its own factors
 *           and equations (glBlendFunci),
 *           when there is more than `targetFormat` with `colourMask`: a
 *           framebuffer object's draw buffers, each with the channels it is
 *           written in (an RGB attachment's alpha is not)
 * @property {{ id: number, program: import('./glsl-link.js').LinkedProgram,
 *     subroutines?: { key: string, chosen: Map<string, Map<string, string>> } | null }
 *     | null} [glsl]  a GLSL program, with the functions its subroutine uniforms name
 *           the GLSL program in use: its link, by a number unique to it
 * @property {boolean} [twoSide]  GL_VERTEX_PROGRAM_TWO_SIDE, for a vertex program or a
 *           GLSL one
 * @property {string} [samplerSwizzles]  the swizzles (3.3) of the textures a GLSL
 *           program's samplers or an ARB fragment program's units read, `index:code` apart by
 *           commas; empty for none
 */

/**
 * @typedef {Object} LightingState
 *     What of the lighting is the shader's text; the values are the uniforms'.
 * @property {number} lights        how many enabled lights, in order
 * @property {boolean} localViewer
 * @property {boolean} normalise    GL_NORMALIZE or GL_RESCALE_NORMAL
 * @property {boolean} separateSpecular
 * @property {number} colourMaterial  the properties the vertex colour stands
 *           for: ambient 1, diffuse 2, specular 4, emission 8
 */

/** How many texture units the uniform block and the layouts allow for. */
export const UNITS = 4;

/** How many lights the uniform block carries: GL_MAX_LIGHTS. */
export const LIGHTS = 8;

/** How many user clip planes it carries: GL_MAX_CLIP_PLANES. */
export const CLIP_PLANES = 6;

/** Floats per light in the uniform block, and where each part lies. */
const LIGHT_FLOATS = 24;
const LIGHT = Object.freeze({ ambient: 0, diffuse: 4, specular: 8, position: 12,
    spot: 16, params: 20 });

/**
 * The uniform block's fields in order, each with its WGSL type and its floats: the layout the
 * renderer fills and the struct a shader declares are both made from these. One block per draw,
 * so what is here is only what changes per draw. The rarer a field is read the later it lies: a
 * draw is given the block up to the last field its shader reads (`uniformReads`).
 */
const FIELDS = /** @type {const} */ ([
    // What any stage may read, a program's too: with the least a block takes, 256 bytes.
    ['modelViewProjection', 'mat4x4f', 16],
    // CLIP_REMAP's: y's sign, then z's scale and w's into z
    ['clipControl', 'vec4f', 4],
    // alpha reference, -, the target's row order, its height
    ['misc', 'vec4f', 4],
    ['color', 'vec4f', 4],
    ['secondary', 'vec4f', 4],
    ['fogColor', 'vec4f', 4],
    // density, start, end, coordinate
    ['fogParams', 'vec4f', 4],
    // What every fixed vertex stage reads, then what a texture unit adds.
    ['modelView', 'mat4x4f', 16],
    ['textureMatrix', `array<mat4x4f, ${UNITS}>`, UNITS * 16],
    ['envColor', `array<vec4f, ${UNITS}>`, UNITS * 4],
    // Current values that stand in for an array a draw has nearly always.
    ['normal', 'vec4f', 4],
    // Every set the varyings carry: a program stage reads those the fixed pipeline never does.
    ['texCoord', `array<vec4f, ${VARYING_TEXCOORDS}>`, VARYING_TEXCOORDS * 4],
    // the viewport and the layer of a draw repeated for each (`geometryDrawStage`)
    ['route', 'vec4f', 4],
    // What few draws turn on: generated coordinates (object or eye plane per coordinate),
    // clip planes, and the lights last, the longest.
    ['planes', `array<vec4f, ${UNITS * 4}>`, UNITS * 16],
    ['normalMatrix', 'mat4x4f', 16],
    // eye space, the enabled ones first
    ['clipPlanes', `array<vec4f, ${CLIP_PLANES}>`, CLIP_PLANES * 4],
    ['lightModelAmbient', 'vec4f', 4],
    // emission, ambient, diffuse, specular, then shininess
    ['material', 'array<vec4f, 5>', 20],
    ['lights', `array<GlLight, ${LIGHTS}>`, LIGHTS * LIGHT_FLOATS],
]);

/**
 * Where each field lies in the block, in floats, and `floats`, those of the whole.
 *
 * @type {Readonly<Record<typeof FIELDS[number][0] | 'floats', number>>}
 */
export const UNIFORM = (()=>{
    /** @type {any} */
    const at = {};
    let floats = 0;
    for (const [name, , length] of FIELDS)
    {
        at[name] = floats;
        floats += length;
    }
    at.floats = floats;
    return Object.freeze(at);
})();

/** Each field's bit in what a draw reads (`UniformReads`). */
const FIELD_BIT = /** @type {Readonly<Record<typeof FIELDS[number][0], number>>} */ (
    Object.freeze(Object.fromEntries(FIELDS.map(([name], k)=>[name, 1 << k]))));

/**
 * What a draw reads of the uniform block.
 *
 * @typedef {Object} UniformReads
 * @property {number} floats  how much of the block it is given: to the end of the last field
 * @property {number} fields  the fields, a bit each: only they are compared with a block's
 */

/** The whole block, for the passes and shaders whose text is not looked at. */
export const READS_ALL = Object.freeze({ floats: UNIFORM.floats, fields: -1 });

/** The bits of the fields that change together. */
export const READS = Object.freeze({
    product: FIELD_BIT.modelViewProjection,
    current: FIELD_BIT.color | FIELD_BIT.secondary | FIELD_BIT.normal | FIELD_BIT.texCoord
        | FIELD_BIT.fogParams,
    fog: FIELD_BIT.fogColor | FIELD_BIT.fogParams,
    alpha: FIELD_BIT.misc,
    matrices: FIELD_BIT.modelView | FIELD_BIT.textureMatrix | FIELD_BIT.normalMatrix,
    units: FIELD_BIT.textureMatrix | FIELD_BIT.envColor | FIELD_BIT.planes,
    colours: FIELD_BIT.envColor,
    clipPlanes: FIELD_BIT.clipPlanes,
    lighting: FIELD_BIT.lightModelAmbient | FIELD_BIT.material | FIELD_BIT.lights,
});

/** The struct a shader given `floats` of the block declares. @param {number} floats */
const uniformStruct = floats=>`${floats > UNIFORM.lights ? `struct GlLight {
    ambient: vec4f,
    diffuse: vec4f,
    specular: vec4f,
    position: vec4f,
    spot: vec4f,
    params: vec4f,
};
` : ''}struct Uniforms {
${FIELDS.filter(([name])=>UNIFORM[name] < floats)
        .map(([name, type])=>`    ${name}: ${type},`).join('\n')}
};
@group(0) @binding(0) var<uniform> uniforms: Uniforms;
`;

export const UNIFORM_STRUCT = uniformStruct(UNIFORM.floats);

/**
 * What a shader reads of the block, found in its text: a draw is never given less.
 *
 * @param {string} code @returns {UniformReads}
 */
const uniformReads = code=>{
    // The least takes no more room than less would: blocks are laid at 256 bytes.
    let floats = UNIFORM.modelView;
    let fields = 0;
    for (const [name, , length] of FIELDS)
    {
        if (new RegExp(`\\buniforms\\.${name}\\b`).test(code))
        {
            floats = Math.max(floats, UNIFORM[name] + length);
            fields |= FIELD_BIT[name];
        }
    }
    return { floats, fields };
};

/** The colour-material bits, by the property they stand for. */
const COLOUR_MATERIAL_BIT = Object.freeze({ ambient: 1, diffuse: 2, specular: 4, emission: 8 });

/**
 * The lighting a draw's shader is generated for: the parts of the scene's
 * lighting that change its text. Null when the draw is unlit.
 *
 * @param {import('./pipeline.js').SceneLighting | null} lighting
 * @param {LightingState} [into]  the record filled: a draw's own, kept
 * @returns {LightingState | null}
 */
export function lightingStateOf(lighting, into = { lights: 0, localViewer: false,
    normalise: false, separateSpecular: false, colourMaterial: 0 })
{
    if (!lighting)
    {
        return null;
    }
    let colourMaterial = 0;
    for (let k = 0; k < (lighting.colourMaterial?.length ?? 0); k++)
    {
        colourMaterial |= COLOUR_MATERIAL_BIT[
            /** @type {NonNullable<typeof lighting.colourMaterial>} */ (lighting.colourMaterial)[k]];
    }
    into.lights = Math.min(lighting.lights.length, LIGHTS);
    into.localViewer = lighting.model.localViewer;
    into.normalise = lighting.normalise;
    into.separateSpecular = lighting.model.separateSpecular;
    into.colourMaterial = colourMaterial;
    return into;
}

/**
 * The lighting's values into a uniform block: the light model's ambient, the front material
 * and every enabled light. A spot direction goes in unit length, and a light without a cone
 * with a cosine of -2, which no angle reaches, and an exponent of zero, so the shader's one
 * formula gives it the full light the specification does.
 *
 * @param {Float32Array} block @param {import('./pipeline.js').SceneLighting} lighting
 * @param {number} [o]  where the block begins in `block`
 */
export function writeLighting(block, lighting, o = 0){
    block.set(lighting.model.ambient, o + UNIFORM.lightModelAmbient);
    const m = lighting.material;
    block.set(m.emission, o + UNIFORM.material);
    block.set(m.ambient, o + UNIFORM.material + 4);
    block.set(m.diffuse, o + UNIFORM.material + 8);
    block.set(m.specular, o + UNIFORM.material + 12);
    block[o + UNIFORM.material + 16] = m.shininess;
    const count = Math.min(lighting.lights.length, LIGHTS);
    for (let i = 0; i < count; i++)
    {
        const light = lighting.lights[i];
        const at = o + UNIFORM.lights + i * LIGHT_FLOATS;
        block.set(light.ambient, at + LIGHT.ambient);
        block.set(light.diffuse, at + LIGHT.diffuse);
        block.set(light.specular, at + LIGHT.specular);
        block.set(light.position, at + LIGHT.position);
        const cone = light.spotCutoff !== 180;
        const d = light.spotDirection;
        const length = Math.hypot(d[0], d[1], d[2]);
        block[at + LIGHT.spot] = length === 0 ? 0 : d[0] / length;
        block[at + LIGHT.spot + 1] = length === 0 ? 0 : d[1] / length;
        block[at + LIGHT.spot + 2] = length === 0 ? 0 : d[2] / length;
        block[at + LIGHT.spot + 3] = cone ? light.spotExponent : 0;
        block[at + LIGHT.params] = cone ? Math.cos(light.spotCutoff * Math.PI / 180) : -2;
        block[at + LIGHT.params + 1] = light.constantAttenuation;
        block[at + LIGHT.params + 2] = light.linearAttenuation;
        block[at + LIGHT.params + 3] = light.quadraticAttenuation;
    }
}

/**
 * The fixed pipeline's lighting equation as a WGSL function of the eye
 * position, the object normal and the vertex colour, returning the lit
 * primary colour: `lightVertex` (`lighting.js`) term for term, with the
 * specular term left out where the light model separates it -- as the
 * processor's path leaves it out -- and the vertex's secondary colour its
 * own. WGSL's pow is undefined at a zero base and its normalize at a zero
 * vector, where the specification has answers; those cases are spelled out.
 *
 * @param {LightingState} lighting
 * @returns {string}
 */
export function lightingFunction(lighting){
    /** @param {'ambient' | 'diffuse' | 'specular' | 'emission'} name @param {number} index */
    const property = (name, index)=>((lighting.colourMaterial & COLOUR_MATERIAL_BIT[name]) !== 0
        ? 'colour' : `uniforms.material[${index}]`);
    const normalise = lighting.normalise ? '    n = glSafeNormalize(n);\n' : '';
    const toEye = lighting.localViewer ? 'glSafeNormalize(-v)' : 'vec3f(0.0, 0.0, 1.0)';
    const sum = lighting.separateSpecular ? 'lit' : 'lit + highlight';
    return `fn glSafeNormalize(v: vec3f) -> vec3f {
    let l = length(v);
    return select(vec3f(0.0), v / l, l > 0.0);
}
fn glPow(base: f32, exponent: f32) -> f32 {
    if (exponent == 0.0) { return 1.0; }
    if (base <= 0.0) { return 0.0; }
    return pow(base, exponent);
}
fn glLit(eye: vec4f, objectNormal: vec3f, colour: vec4f) -> vec4f {
    var n = (uniforms.normalMatrix * vec4f(objectNormal, 0.0)).xyz;
${normalise}    let emission = ${property('emission', 0)};
    let ambient = ${property('ambient', 1)};
    let diffuse = ${property('diffuse', 2)};
    let specular = ${property('specular', 3)};
    let v = eye.xyz / select(eye.w, 1.0, eye.w == 0.0);
    var lit = emission.rgb + uniforms.lightModelAmbient.rgb * ambient.rgb;
    var highlight = vec3f(0.0);
    for (var i = 0u; i < ${lighting.lights}u; i++) {
        let light = uniforms.lights[i];
        var toLight = glSafeNormalize(light.position.xyz);
        var attenuation = 1.0;
        if (light.position.w != 0.0) {
            let delta = light.position.xyz / light.position.w - v;
            let distance = length(delta);
            toLight = glSafeNormalize(delta);
            attenuation = 1.0 / (light.params.y + light.params.z * distance
                + light.params.w * distance * distance);
        }
        var spot = 1.0;
        if (light.params.x > -1.5) {
            let cosine = -dot(toLight, light.spot.xyz);
            spot = select(glPow(max(cosine, 0.0), light.spot.w), 0.0, cosine < light.params.x);
        }
        let diffuseDot = max(0.0, dot(n, toLight));
        let scale = attenuation * spot;
        lit += scale * (light.ambient.rgb * ambient.rgb
            + diffuseDot * light.diffuse.rgb * diffuse.rgb);
        if (diffuseDot > 0.0) {
            let toEye = ${toEye};
            let halfway = glSafeNormalize(toLight + toEye);
            let specularDot = max(0.0, dot(n, halfway));
            highlight += scale * glPow(specularDot, uniforms.material[4].x)
                * light.specular.rgb * specular.rgb;
        }
    }
    return vec4f(clamp(${sum}, vec3f(0.0), vec3f(1.0)), clamp(diffuse.a, 0.0, 1.0));
}`;
}

/** GL comparison -> WebGPU compare function. */
const COMPARE = Object.freeze({
    [GL.NEVER]: 'never',
    [GL.LESS]: 'less',
    [GL.EQUAL]: 'equal',
    [GL.LEQUAL]: 'less-equal',
    [GL.GREATER]: 'greater',
    [GL.NOTEQUAL]: 'not-equal',
    [GL.GEQUAL]: 'greater-equal',
    [GL.ALWAYS]: 'always',
});

/** GL blend factor -> WebGPU blend factor. */
const BLEND_FACTOR = Object.freeze({
    [GL.ZERO]: 'zero',
    [GL.ONE]: 'one',
    [GL.SRC_COLOR]: 'src',
    [GL.ONE_MINUS_SRC_COLOR]: 'one-minus-src',
    [GL.SRC_ALPHA]: 'src-alpha',
    [GL.ONE_MINUS_SRC_ALPHA]: 'one-minus-src-alpha',
    [GL.DST_ALPHA]: 'dst-alpha',
    [GL.ONE_MINUS_DST_ALPHA]: 'one-minus-dst-alpha',
    [GL.DST_COLOR]: 'dst',
    [GL.ONE_MINUS_DST_COLOR]: 'one-minus-dst',
    [GL.SRC_ALPHA_SATURATE]: 'src-alpha-saturated',
    [GL.CONSTANT_COLOR]: 'constant',
    [GL.ONE_MINUS_CONSTANT_COLOR]: 'one-minus-constant',
    // WebGPU has one constant, which a factor takes whole: a constant-alpha
    // factor is the constant's grey, which `gpu.js` sets it to when the
    // blend uses no constant colour (`blendConstantOf`).
    [GL.CONSTANT_ALPHA]: 'constant',
    [GL.ONE_MINUS_CONSTANT_ALPHA]: 'one-minus-constant',
    // The fragment shader's second output at location 0 (index 1, 3.3).
    [GL.SRC1_COLOR]: 'src1',
    [GL.SRC1_ALPHA]: 'src1-alpha',
    [GL.ONE_MINUS_SRC1_COLOR]: 'one-minus-src1',
    [GL.ONE_MINUS_SRC1_ALPHA]: 'one-minus-src1-alpha',
});

/** The factors that blend by the fragment shader's second output (index 1, 3.3). */
/** @type {ReadonlySet<number>} */
const SECOND_SOURCE_FACTORS = new Set([GL.SRC1_COLOR, GL.SRC1_ALPHA, GL.ONE_MINUS_SRC1_COLOR,
    GL.ONE_MINUS_SRC1_ALPHA]);

/**
 * Whether a draw blends by the fragment shader's second output: a factor of
 * its blend, or of any draw buffer's, is one of GL_SRC1_*.
 *
 * @param {DrawState} state
 * @returns {boolean}
 */
export function blendsBySecondSource(state){
    // Loops, not a list of the blends: this runs on every draw. A draw
    // buffer's `true` is the draw's own blend.
    if (blendBySecondSource(state.blend))
    {
        return true;
    }
    const targets = state.targets ?? NO_TARGETS;
    for (let i = 0; i < targets.length; i++)
    {
        if (blendBySecondSource(targets[i].blend))
        {
            return true;
        }
    }
    return false;
}

/** A state's draw buffers when it names none. @type {readonly any[]} */
const NO_TARGETS = Object.freeze([]);

/** @param {unknown} blend  a state's or a draw buffer's */
const blendBySecondSource = blend=>{
    if (typeof blend !== 'object' || blend === null)
    {
        return false;
    }
    const { src, dst, srcAlpha, dstAlpha } = /** @type {Record<string, number | undefined>} */ (
        blend);
    return SECOND_SOURCE_FACTORS.has(/** @type {number} */ (src))
        || SECOND_SOURCE_FACTORS.has(/** @type {number} */ (dst))
        || SECOND_SOURCE_FACTORS.has(/** @type {number} */ (srcAlpha))
        || SECOND_SOURCE_FACTORS.has(/** @type {number} */ (dstAlpha));
};

/** GL blend equation -> WebGPU blend operation. */
const BLEND_OPERATION = Object.freeze({
    [GL.FUNC_ADD]: 'add',
    [GL.FUNC_SUBTRACT]: 'subtract',
    [GL.FUNC_REVERSE_SUBTRACT]: 'reverse-subtract',
    [GL.MIN]: 'min',
    [GL.MAX]: 'max',
});

/** GL stencil operation -> WebGPU stencil operation. */
const STENCIL_OP = Object.freeze({
    [GL.KEEP]: 'keep',
    [GL.ZERO]: 'zero',
    [GL.REPLACE]: 'replace',
    [GL.INCR]: 'increment-clamp',
    [GL.DECR]: 'decrement-clamp',
    [GL.INVERT]: 'invert',
    [GL.INCR_WRAP]: 'increment-wrap',
    [GL.DECR_WRAP]: 'decrement-wrap',
});

/** @param {Record<number, string>} table @param {number} value @param {string} what */
function lookUp(table, value, what){
    const found = table[value];
    if (found === undefined)
    {
        throw new Error(`Unsupported ${what}: 0x${value.toString(16)}`);
    }
    return found;
}

/**
 * The key a pipeline is cached under. A string, compared by value on every
 * draw and readable in a diagnostic.
 *
 * Built with plain loops and `+=` rather than `.map().join()`: this runs on
 * every draw regardless of whether the pipeline it names is already cached
 * (the key is what the cache is looked up by), so the array `.map()` would
 * have allocated for `attributes` and `units` -- thrown away the instant
 * `.join()` read it -- is real per-draw garbage a state that repeats a
 * hundred times a frame pays for nothing.
 *
 * @param {DrawState} state
 * @returns {string}
 */
export function drawKey(state){
    let attributes = '';
    for (let i = 0; i < state.attributes.length; i++)
    {
        if (i > 0)
        {
            attributes += ',';
        }
        const a = state.attributes[i];
        attributes += `${a.name}:${a.slot}:${a.offset}:${a.format}`;
    }
    let units = '';
    for (let i = 0; i < state.units.length; i++)
    {
        if (i > 0)
        {
            units += ';';
        }
        const unit = state.units[i];
        const c = unit.combine;
        const combined = unit.mode === GL.COMBINE
            ? `${c.rgb},${c.alpha},${c.sourceRgb.join('.')},${c.sourceAlpha.join('.')},`
                + `${c.operandRgb.join('.')},${c.operandAlpha.join('.')},${c.rgbScale},`
                + `${c.alphaScale}`
            : '';
        let generation = '';
        for (let k = 0; k < unit.generation.length; k++)
        {
            if (k > 0)
            {
                generation += '.';
            }
            generation += unit.generation[k] === null ? '-' : String(unit.generation[k]);
        }
        units += `${unit.index}${unit.cube ? 'c' : ''}:${unit.mode}:${combined}:`
            + `${unit.hasColour ? 1 : 0}${unit.hasAlpha ? 1 : 0}${unit.intensity ? 1 : 0}`
            + `${unit.rgbOnly ? 1 : 0}:${generation}:${unit.swizzle ?? ''}`
            + `${unit.rectangle ? 'r' : ''}`;
    }
    /** @param {DrawState['stencil']} face */
    const stencilFace = face=>(face
        ? `${face.func},${face.fail},${face.zfail},${face.zpass},${face.readMask},`
            + `${face.writeMask}`
        : '-');
    /** @param {DrawState['stencil']} face the back's own ops, without the masks WebGPU
     *  never applies to it (they are the shared, front-only ones `stencil` already keys) */
    const stencilBackFace = face=>(face
        ? `${face.func},${face.fail},${face.zfail},${face.zpass}`
        : '-');
    const stencil = stencilFace(state.stencil);
    const stencilBack = stencilBackFace(state.stencilBack ?? state.stencil);
    return [
        attributes,
        state.strides.join(','),
        state.steps ?? '',
        state.topology,
        state.targetFormat,
        state.depthFormat,
        `[${units}]`,
        state.colourSum ? 1 : 0,
        state.fog ? `${state.fog.mode}${state.fog.fromCoordinate ? 'c' : ''}`
            : state.fogCoordinate ? 'c' : '-',
        state.alphaFunc === null ? '-' : state.alphaFunc,
        state.flat ? 1 : 0,
        state.blend ? blendKey(state.blend) : '-',
        `${state.depth.test ? 1 : 0}${state.depth.write ? 1 : 0},${state.depth.func}`,
        stencil,
        stencilBack,
        state.cull,
        state.frontIsCcw ? 'ccw' : 'cw',
        state.depthClamp ? 'z' : '',
        state.colourMask,
        state.polygonOffset
            ? [state.polygonOffset.factor, state.polygonOffset.units, state.polygonOffset.clamp]
                .join(',')
            : '-',
        state.vertexProgram
            ? `vp${state.vertexProgram.name}.${state.vertexProgram.version}${
                state.twoSide ? 't' : ''}`
            : '-',
        lightingKey(state.lighting),
        state.clip ? `C${state.clip.count}${state.clip.distances ? 'd' : ''}${
            state.clip.written ? `w${state.clip.written.join('')}` : ''}` : '-',
        state.fragmentProgram
            ? `fp${state.fragmentProgram.name}.${state.fragmentProgram.version}.`
                + `${state.viewportHeight ?? 0}${state.samplerSwizzles
                    ? `s${state.samplerSwizzles}` : ''}`
            : '-',
        targetsKey(state.targets),
        state.glsl ? `g${state.glsl.id}${state.twoSide ? 't' : ''}${state.samplerSwizzles
            ? `s${state.samplerSwizzles}` : ''}${state.glsl.subroutines
            ? `r${state.glsl.subroutines.key}` : ''}` : '-',
        state.stipple || '-',
    ].join('|');
}

/**
 * @param {NonNullable<DrawState['blend']>} blend
 * @returns {string}
 */
const blendKey = blend=>`${blend.src},${blend.dst}`
    + `${blend.srcAlpha === undefined ? '' : `,${blend.srcAlpha},${blend.dstAlpha},`
        + `${blend.equation},${blend.equationAlpha}`}`;

/** @param {DrawState['targets']} targets */
const targetsKey = targets=>{
    if (!targets)
    {
        return '-';
    }
    let key = '';
    for (const target of targets)
    {
        key += `${target.format}/${target.mask}${target.blend === false ? '/n'
            : typeof target.blend === 'object' ? `/${blendKey(target.blend)}` : ''};`;
    }
    return key;
};

/** @param {LightingState | null | undefined} lighting */
const lightingKey = lighting=>(lighting
    ? `L${lighting.lights}${lighting.localViewer ? 'v' : ''}${lighting.normalise ? 'n' : ''}`
        + `${lighting.separateSpecular ? 's' : ''}${lighting.colourMaterial}`
    : '-');

/** @param {ArrayLike<any>} a @param {ArrayLike<any>} b */
const sameItems = (a, b)=>{
    if (a.length !== b.length)
    {
        return false;
    }
    for (let i = 0; i < a.length; i++)
    {
        if (a[i] !== b[i])
        {
            return false;
        }
    }
    return true;
};

/**
 * @param {DrawState['stencil']} a @param {DrawState['stencil']} b
 * @param {boolean} masks
 */
const sameStencil = (a, b, masks)=>a === b || (!!a && !!b && a.func === b.func
    && a.fail === b.fail && a.zfail === b.zfail && a.zpass === b.zpass
    && (!masks || (a.readMask === b.readMask && a.writeMask === b.writeMask)));

/**
 * Whether two combiners print the same in `drawKey`.
 *
 * @param {import('./texture.js').CombineState} a @param {import('./texture.js').CombineState} b
 */
function sameCombine(a, b){
    return a.rgb === b.rgb && a.alpha === b.alpha && a.rgbScale === b.rgbScale
        && a.alphaScale === b.alphaScale && sameItems(a.sourceRgb, b.sourceRgb)
        && sameItems(a.sourceAlpha, b.sourceAlpha) && sameItems(a.operandRgb, b.operandRgb)
        && sameItems(a.operandAlpha, b.operandAlpha);
}

/** Whether two blendings print the same. @param {any} a @param {any} b */
const sameBlend = (a, b)=>a === b || (!!a && !!b && a.src === b.src && a.dst === b.dst
    && a.srcAlpha === b.srcAlpha && a.dstAlpha === b.dstAlpha
    && a.equation === b.equation && a.equationAlpha === b.equationAlpha);

/**
 * Whether two lists of targets print the same in `drawKey`.
 *
 * @param {DrawState['targets']} a @param {DrawState['targets']} b
 */
function sameTargets(a, b){
    if (a === b || !a || !b)
    {
        return !a === !b;
    }
    if (a.length !== b.length)
    {
        return false;
    }
    for (let k = 0; k < a.length; k++)
    {
        const x = a[k];
        const y = b[k];
        if (x.format !== y.format || x.mask !== y.mask || !sameBlend(x.blend, y.blend))
        {
            return false;
        }
    }
    return true;
}

/**
 * Whether two states have the same `drawKey`, without building either: every
 * value the key prints, compared as it is printed or more strictly, so a true
 * answer always means equal keys and a false one at worst builds a key that
 * turns out the same. Most draws keep the state of the draw before them, and
 * the key is a string of a hundred-odd characters made on every one. Every
 * object a state holds is made for that state and not changed after, but a
 * unit's combiner, which a state kept to compare with holds a copy of.
 *
 * @param {DrawState} a @param {DrawState} b
 * @returns {boolean}
 */
export function sameKeyInputs(a, b){
    if (a.topology !== b.topology || a.targetFormat !== b.targetFormat
        || a.depthFormat !== b.depthFormat || !a.colourSum !== !b.colourSum
        || a.alphaFunc !== b.alphaFunc || !a.flat !== !b.flat || a.cull !== b.cull
        || !a.frontIsCcw !== !b.frontIsCcw || a.colourMask !== b.colourMask
        || !a.depthClamp !== !b.depthClamp
        || (a.samplerSwizzles ?? '') !== (b.samplerSwizzles ?? '')
        || (a.stipple ?? '') !== (b.stipple ?? '')
        || !sameItems(a.strides, b.strides) || (a.steps ?? '') !== (b.steps ?? '')
        || a.attributes.length !== b.attributes.length || a.units.length !== b.units.length)
    {
        return false;
    }
    for (let i = 0; i < a.attributes.length; i++)
    {
        const x = a.attributes[i];
        const y = b.attributes[i];
        if (x !== y && (x.name !== y.name || x.slot !== y.slot || x.offset !== y.offset
            || x.format !== y.format))
        {
            return false;
        }
    }
    for (let i = 0; i < a.units.length; i++)
    {
        const x = a.units[i];
        const y = b.units[i];
        if (x.index !== y.index || !x.cube !== !y.cube || x.mode !== y.mode
            || !x.hasColour !== !y.hasColour || !x.hasAlpha !== !y.hasAlpha
            || !x.intensity !== !y.intensity || !x.rgbOnly !== !y.rgbOnly
            || (x.swizzle ?? '') !== (y.swizzle ?? '') || !x.rectangle !== !y.rectangle
            || !sameItems(x.generation, y.generation))
        {
            return false;
        }
        // A unit's combiner is the context's own record, changed in place by glTexEnv:
        // compared by value, against the copy a kept state holds (`keyOf` in gpu.js).
        if (x.mode === GL.COMBINE && !sameCombine(x.combine, y.combine))
        {
            return false;
        }
    }
    const fa = a.fog;
    const fb = b.fog;
    if (fa !== fb
        && (!fa || !fb || fa.mode !== fb.mode || !fa.fromCoordinate !== !fb.fromCoordinate))
    {
        return false;
    }
    if (!sameBlend(a.blend, b.blend) || !sameTargets(a.targets, b.targets)
        || (a.glsl?.id ?? 0) !== (b.glsl?.id ?? 0)
        || (a.glsl?.subroutines?.key ?? '') !== (b.glsl?.subroutines?.key ?? '')
        || !a.twoSide !== !b.twoSide || !a.fogCoordinate !== !b.fogCoordinate)
    {
        return false;
    }
    if (!a.depth.test !== !b.depth.test || !a.depth.write !== !b.depth.write
        || a.depth.func !== b.depth.func)
    {
        return false;
    }
    if (!sameStencil(a.stencil, b.stencil, true)
        || !sameStencil(a.stencilBack ?? a.stencil, b.stencilBack ?? b.stencil, false))
    {
        return false;
    }
    const pa = a.polygonOffset;
    const pb = b.polygonOffset;
    if (pa !== pb && (!pa || !pb || pa.factor !== pb.factor || pa.units !== pb.units
        || pa.clamp !== pb.clamp))
    {
        return false;
    }
    const ca = a.clip ?? null;
    const cb = b.clip ?? null;
    if (ca !== cb && (!ca || !cb || ca.count !== cb.count || ca.distances !== cb.distances
        || String(ca.written ?? '') !== String(cb.written ?? '')))
    {
        return false;
    }
    const la = a.lighting ?? null;
    const lb = b.lighting ?? null;
    if (la !== lb && (!la || !lb || la.lights !== lb.lights || la.localViewer !== lb.localViewer
        || la.normalise !== lb.normalise || la.separateSpecular !== lb.separateSpecular
        || la.colourMaterial !== lb.colourMaterial))
    {
        return false;
    }
    const va = a.vertexProgram;
    const vb = b.vertexProgram;
    if (va !== vb && (!va || !vb || va.name !== vb.name || va.version !== vb.version))
    {
        return false;
    }
    const ga = a.fragmentProgram;
    const gb = b.fragmentProgram;
    return ga === gb ? !ga || (a.viewportHeight ?? 0) === (b.viewportHeight ?? 0)
        : !!ga && !!gb && ga.name === gb.name && ga.version === gb.version
            && (a.viewportHeight ?? 0) === (b.viewportHeight ?? 0);
}

/**
 * The WGSL type an attribute arrives as.
 *
 * @param {import('./gpu-layout.js').DrawAttribute} attribute
 */
function attributeType(attribute){
    const scalar = attribute.scalar;
    return attribute.components === 1 ? scalar : `vec${attribute.components}<${scalar}>`;
}

/**
 * An attribute widened to a vec4f with the given fill for the components it
 * lacks, the integer kinds converted.
 *
 * @param {import('./gpu-layout.js').DrawAttribute} attribute
 * @param {number[]} fill   four defaults; the last components that are missing
 */
function widen(attribute, fill){
    const source = attribute.scalar === 'f32'
        ? `vertex.${attribute.name}`
        : `${attribute.components === 1 ? 'f32' : `vec${attribute.components}f`}`
            + `(vertex.${attribute.name})`;
    if (attribute.components === 4)
    {
        return source;
    }
    const missing = fill.slice(attribute.components).map(value=>value.toFixed(1));
    return `vec4f(${source}, ${missing.join(', ')})`;
}

/**
 * The texture coordinates of one unit, generated where the unit says so and
 * put through its matrix. `objectPosition`, `eyePosition` and `eyeNormal`
 * are in scope.
 *
 * @param {UnitState} unit
 * @param {string} given   a vec4f expression: the attribute or the current value
 */
function textureCoordinates(unit, given){
    const lines = [`    var tc${unit.index} = ${given};`];
    const swizzle = ['x', 'y', 'z', 'w'];
    let reflection = false;
    unit.generation.forEach((mode, k)=>{
        if (mode === null)
        {
            return;
        }
        const plane = `uniforms.planes[${unit.index * 4 + k}]`;
        if (mode === GL.OBJECT_LINEAR)
        {
            lines.push(`    tc${unit.index}.${swizzle[k]} = dot(objectPosition, ${plane});`);
        }
        else if (mode === GL.EYE_LINEAR)
        {
            lines.push(`    tc${unit.index}.${swizzle[k]} = dot(eyePosition, ${plane});`);
        }
        else if (mode === GL.SPHERE_MAP && k < 2)
        {
            if (!reflection)
            {
                lines.push(`    let r${unit.index} = reflect(eyeDirection, eyeNormal);`);
                reflection = true;
            }
            lines.push(`    tc${unit.index}.${swizzle[k]} = sphereMap(r${unit.index})`
                + `.${swizzle[k]};`);
        }
        else if (mode === GL.REFLECTION_MAP && k < 3)
        {
            if (!reflection)
            {
                lines.push(`    let r${unit.index} = reflect(eyeDirection, eyeNormal);`);
                reflection = true;
            }
            lines.push(`    tc${unit.index}.${swizzle[k]} = r${unit.index}.${swizzle[k]};`);
        }
        else if (mode === GL.NORMAL_MAP && k < 3)
        {
            lines.push(`    tc${unit.index}.${swizzle[k]} = eyeNormal.${swizzle[k]};`);
        }
    });
    lines.push(`    out.tc${unit.index} = uniforms.textureMatrix[${unit.index}]`
        + ` * tc${unit.index};`);
    return lines.join('\n');
}

/**
 * The fog factor of a fog coordinate, as the specification's three curves.
 *
 * @param {{ mode: number }} fog
 */
function fogFactorOf(fog){
    switch (fog.mode)
    {
        case GL.LINEAR:
            return '(uniforms.fogParams.z - c)'
                + ' / max(uniforms.fogParams.z - uniforms.fogParams.y, 1e-6)';
        case GL.EXP2:
            return 'exp(-(uniforms.fogParams.x * c) * (uniforms.fogParams.x * c))';
        default:
            return 'exp(-uniforms.fogParams.x * c)';
    }
}

/**
 * @param {number} func
 * @param {string} value
 * @param {string} reference
 */
function compareExpression(func, value, reference){
    switch (func)
    {
        case GL.NEVER:
            return 'false';
        case GL.LESS:
            return `${value} < ${reference}`;
        case GL.EQUAL:
            return `${value} == ${reference}`;
        case GL.LEQUAL:
            return `${value} <= ${reference}`;
        case GL.GREATER:
            return `${value} > ${reference}`;
        case GL.NOTEQUAL:
            return `${value} != ${reference}`;
        case GL.GEQUAL:
            return `${value} >= ${reference}`;
        default:
            return 'true';
    }
}

/**
 * @param {number} source
 * @param {UnitState} unit
 * @returns {string} a vec4f expression
 */
function combineSource(source, unit){
    switch (source)
    {
        case GL.TEXTURE:
            return `t${unit.index}`;
        case GL.CONSTANT:
            return `uniforms.envColor[${unit.index}]`;
        case GL.PRIMARY_COLOR:
            return 'primary';
        default:
            return 'current';
    }
}

/**
 * @param {number} operand
 * @param {string} colour  a vec4f expression
 * @returns {string} a vec3f expression
 */
function combineOperandRgb(operand, colour){
    switch (operand)
    {
        case GL.ONE_MINUS_SRC_COLOR:
            return `(vec3f(1.0) - (${colour}).rgb)`;
        case GL.SRC_ALPHA:
            return `vec3f((${colour}).a)`;
        case GL.ONE_MINUS_SRC_ALPHA:
            return `vec3f(1.0 - (${colour}).a)`;
        default:
            return `(${colour}).rgb`;
    }
}

/**
 * @param {number} operand
 * @param {string} colour
 * @returns {string} an f32 expression
 */
function combineOperandAlpha(operand, colour){
    return operand === GL.ONE_MINUS_SRC_ALPHA || operand === GL.ONE_MINUS_SRC_COLOR
        ? `(1.0 - (${colour}).a)`
        : `(${colour}).a`;
}

/**
 * @param {number} function_
 * @param {string} a0 @param {string} a1 @param {string} a2   vec3f or f32 expressions
 * @param {boolean} rgb
 */
function combineFunction(function_, a0, a1, a2, rgb){
    switch (function_)
    {
        case GL.MODULATE:
            return `${a0} * ${a1}`;
        case GL.ADD:
            return `${a0} + ${a1}`;
        case GL.ADD_SIGNED:
            return `${a0} + ${a1} - 0.5`;
        case GL.INTERPOLATE:
            return `${a0} * ${a2} + ${a1} * (1.0 - ${a2})`;
        case GL.SUBTRACT:
            return `${a0} - ${a1}`;
        case GL.DOT3_RGB:
        case GL.DOT3_RGBA:
            return rgb
                ? `vec3f(4.0 * dot(${a0} - vec3f(0.5), ${a1} - vec3f(0.5)))`
                : a0;
        default:
            return a0;
    }
}

/**
 * GL_COMBINE for one unit: the new `current`.
 *
 * @param {UnitState} unit
 */
function combine(unit){
    const c = unit.combine;
    const rgbArgs = [0, 1, 2].map(i=>combineOperandRgb(c.operandRgb[i],
        combineSource(c.sourceRgb[i], unit)));
    const alphaArgs = [0, 1, 2].map(i=>combineOperandAlpha(c.operandAlpha[i],
        combineSource(c.sourceAlpha[i], unit)));
    const rgb = `clamp((${combineFunction(c.rgb, rgbArgs[0], rgbArgs[1], rgbArgs[2], true)})`
        + ` * ${c.rgbScale.toFixed(1)}, vec3f(0.0), vec3f(1.0))`;
    const alpha = c.rgb === GL.DOT3_RGBA
        ? 'rgb.x'
        : `clamp((${combineFunction(c.alpha, alphaArgs[0], alphaArgs[1], alphaArgs[2], false)})`
            + ` * ${c.alphaScale.toFixed(1)}, 0.0, 1.0)`;
    return `    {\n        let rgb = ${rgb};\n        current = vec4f(rgb, ${alpha});\n    }`;
}

/**
 * The texture environment of one unit applied to `current`, per the
 * specification's table for the unit's base format.
 *
 * @param {UnitState} unit
 */
function environment(unit){
    const t = `t${unit.index}`;
    const colour = (/** @type {string} */ rgb)=>(unit.hasColour ? rgb : 'current.rgb');
    switch (unit.mode)
    {
        case GL.REPLACE:
            return `    current = vec4f(${colour(`${t}.rgb`)}, `
                + `${unit.hasAlpha ? `${t}.a` : 'current.a'});`;
        case GL.MODULATE:
            return `    current = vec4f(${colour(`current.rgb * ${t}.rgb`)}, `
                + `${unit.hasAlpha ? `current.a * ${t}.a` : 'current.a'});`;
        case GL.DECAL:
            return unit.rgbOnly
                ? `    current = vec4f(${t}.rgb, current.a);`
                : `    current = vec4f(mix(current.rgb, ${t}.rgb, ${t}.a), current.a);`;
        case GL.BLEND:
        {
            const cc = `uniforms.envColor[${unit.index}]`;
            const alpha = unit.intensity
                ? `mix(current.a, ${cc}.a, ${t}.a)`
                : unit.hasAlpha ? `current.a * ${t}.a` : 'current.a';
            return `    current = vec4f(${colour(`mix(current.rgb, ${cc}.rgb, ${t}.rgb)`)}, `
                + `${alpha});`;
        }
        case GL.ADD:
        {
            const alpha = unit.intensity
                ? `min(current.a + ${t}.a, 1.0)`
                : unit.hasAlpha ? `current.a * ${t}.a` : 'current.a';
            return `    current = vec4f(${colour(`min(current.rgb + ${t}.rgb, vec3f(1.0))`)}, `
                + `${alpha});`;
        }
        case GL.COMBINE:
            return combine(unit);
        default:
            return `    // unit ${unit.index}: environment mode 0x${unit.mode.toString(16)}`
                + ' left the colour alone';
    }
}

/** @param {DrawState} state */
function fixedVertexIn(state){
    const inputs = state.attributes
        .map((attribute, location)=>
            `    @location(${location}) ${attribute.name}: ${attributeType(attribute)},`)
        .join('\n');
    return `struct VertexIn {
${inputs}
};`;
}

/**
 * The lines that pass on a vertex's distances to the user clip planes (2.1 section 2.12).
 *
 * @param {import('./arb-wgsl.js').ClipState} clip @param {(plane: number) => string} distance
 */
function clipDistances(clip, distance){
    if (clip.distances)
    {
        return Array.from({ length: clip.count }, (_, plane)=>
            `    out.clipDistances[${plane}] = ${distance(plane)};`);
    }
    const four = (/** @type {number} */ from)=>[0, 1, 2, 3].map(k=>(from + k < clip.count
        ? distance(from + k) : '1.0')).join(', ');
    return [`    out.clipLow = vec4f(${four(0)});`,
        ...(clip.count > 4 ? [`    out.clipHigh = vec4f(${four(4)});`] : [])];
}

/**
 * How every vertex stage ends, the fixed one or a program (2.1 section 2.15.4): its colours
 * clamped (2.14.6), the fog factor of its fog coordinate (3.10) and its distances to the user
 * clip planes (2.12).
 *
 * @param {DrawState} state @param {import('./arb-wgsl.js').StageVaryings} varyings
 * @param {string | null} fogCoordinate  null where a program wrote none
 * @returns {string[]}
 */
function vertexEnd(state, varyings, fogCoordinate){
    const lines = ['color', 'secondary', ...(varyings.back ? ['backColor', 'backSecondary'] : [])]
        .map(name=>`    out.${name} = clamp(out.${name}, vec4f(0.0), vec4f(1.0));`);
    if (fogCoordinate !== null && (state.fog || varyings.fogCoord))
    {
        lines.push(`    let c = ${fogCoordinate};`);
        if (state.fog)
        {
            lines.push(`    out.fog = clamp(${fogFactorOf(state.fog)}, 0.0, 1.0);`);
        }
        if (varyings.fogCoord)
        {
            lines.push('    out.fogCoord = c;');
        }
    }
    return lines.concat(state.clip ? clipDistances(state.clip, plane=>
        `dot(eyePosition, uniforms.clipPlanes[${plane}])`) : []);
}

/**
 * The fixed-function vertex stage, generating the varyings it was told to:
 * the enabled units' sets on the fixed path, and every set plus the raw fog
 * coordinate when a fragment program is the one reading them.
 *
 * @param {DrawState} state
 * @param {import('./arb-wgsl.js').StageVaryings} varyings
 */
function fixedVertexMain(state, varyings){
    const has = (/** @type {string} */ name)=>state.attributes.find(a=>a.name === name);
    const position = has('position');
    const colour = has('color');
    const secondary = has('secondary');
    const normal = has('normal');
    const fogCoordAttribute = has('fogCoord');
    const needsNormal = state.units.some(unit=>unit.generation.some(mode=>
        mode === GL.SPHERE_MAP || mode === GL.REFLECTION_MAP || mode === GL.NORMAL_MAP));

    const vertexBody = [
        `    let objectPosition = ${position
            ? widen(position, [0, 0, 0, 1])
            : 'vec4f(0.0, 0.0, 0.0, 1.0)'};`,
        '    let eyePosition = uniforms.modelView * objectPosition;',
        '    let clip = uniforms.modelViewProjection * objectPosition;',
        // GL's near plane is z = -w; WebGPU's is z = 0. The direction is -1
        // for a depth range run backwards, which the viewport cannot express.
        `    out.position = ${CLIP_REMAP};`,
        `    out.color = ${colour ? widen(colour, [0, 0, 0, 1]) : 'uniforms.color'};`,
        `    out.secondary = ${secondary ? widen(secondary, [0, 0, 0, 1]) : 'uniforms.secondary'};`,
    ];
    if (state.lighting)
    {
        vertexBody.push(`    out.color = glLit(eyePosition, ${normal
            ? widen(normal, [0, 0, 1, 0])
            : 'uniforms.normal'}.xyz, out.color);`);
    }
    if (needsNormal)
    {
        vertexBody.push(
            `    let objectNormal = ${normal
                ? widen(normal, [0, 0, 1, 0])
                : 'uniforms.normal'};`,
            '    let eyeNormal = normalize('
                + '(uniforms.normalMatrix * vec4f(objectNormal.xyz, 0.0)).xyz);',
            '    let eyeDirection = normalize('
                + 'eyePosition.xyz / select(eyePosition.w, 1.0, eyePosition.w == 0.0));');
    }
    if (!state.fog)
    {
        vertexBody.push('    out.fog = 1.0;');
    }
    for (const set of varyings.texcoords)
    {
        const attribute = has(`texCoord${set}`);
        const given = attribute
            ? widen(attribute, [0, 0, 0, 1])
            : `uniforms.texCoord[${set}]`;
        const unit = state.units.find(candidate=>candidate.index === set);
        if (unit)
        {
            vertexBody.push(textureCoordinates(unit, given));
        }
        else
        {
            // A set the fixed pipeline is not running carries its coordinate
            // through as it is, for the program stage that reads it.
            vertexBody.push(`    out.tc${set} = ${given};`);
        }
    }
    vertexBody.push(...vertexEnd(state, varyings, state.fog?.fromCoordinate || state.fogCoordinate
        ? (fogCoordAttribute ? 'vertex.fogCoord' : 'uniforms.fogParams.w')
        : 'abs(eyePosition.z / select(eyePosition.w, 1.0, eyePosition.w == 0.0))'));
    const output = state.clip?.distances ? 'VertexOutClipped' : 'VertexOut';
    return `@vertex
fn vertexMain(vertex: VertexIn) -> ${output} {
    var out: ${output};
${vertexBody.join('\n')}
    return out;
}`;
}

/** The fixed-function fragment stage: its texture bindings and its entry. */
const SPHERE_MAP_FN = `fn sphereMap(r: vec3f) -> vec2f {
    let m = 2.0 * sqrt(r.x * r.x + r.y * r.y + (r.z + 1.0) * (r.z + 1.0));
    return select(r.xy / m + vec2f(0.5), vec2f(0.5), m == 0.0);
}`;

/**
 * The alpha test at a fragment stage's end (2.1 section 4.1.4), the fixed one's or a program's.
 * Discarded rather than written transparent: a discarded fragment writes no depth and no
 * stencil, and one written at zero alpha does.
 *
 * @param {number | null} func  null when the test is off @param {string} alpha
 */
const alphaTest = (func, alpha)=>(func === null ? []
    : [`    if (!(${compareExpression(func, alpha, 'uniforms.misc.x')}))`,
        '    {', '        discard;', '    }']);

/**
 * @param {DrawState} state
 * @returns {{ bindings: string, main: string }}
 */
function fixedFragment(state){
    const bindings = state.units.map((unit, i)=>
        `@group(0) @binding(${samplerBinding(i)}) var t${unit.index}Texture: `
        + `${unit.cube ? 'texture_cube<f32>' : 'texture_2d<f32>'};\n`
        + `@group(0) @binding(${samplerBinding(i) + 1}) var t${unit.index}Sampler: sampler;`)
        .join('\n');

    const fragmentBody = [
        '    let primary = input.color;',
        '    var current = primary;',
    ];
    for (const unit of state.units)
    {
        const tc = `input.tc${unit.index}`;
        // A swizzled texture (3.3) is read under another name, the unit's
        // value its components remapped.
        const read = unit.swizzle ? `t${unit.index}Read` : `t${unit.index}`;
        fragmentBody.push(unit.cube
            ? `    let ${read} = textureSample(t${unit.index}Texture,`
                + ` t${unit.index}Sampler, ${tc}.xyz);`
            : `    let ${read} = textureSample(t${unit.index}Texture,`
                + ` t${unit.index}Sampler, ${tc}.xy / ${tc}.w${unit.rectangle
                    ? ` / vec2f(textureDimensions(t${unit.index}Texture))` : ''});`);
        if (unit.swizzle)
        {
            fragmentBody.push(`    let t${unit.index} = `
                + `${swizzledTexel(read, unit.swizzle, 'f32')};`);
        }
        fragmentBody.push(environment(unit));
    }
    if (state.colourSum)
    {
        // Clamped before the fog (2.1 section 3.9).
        fragmentBody.push('    current = vec4f(clamp(current.rgb'
            + ' + input.secondary.rgb, vec3f(0.0), vec3f(1.0)), current.a);');
    }
    if (state.fog)
    {
        fragmentBody.push(
            '    current = vec4f(mix(uniforms.fogColor.rgb, current.rgb, input.fog), current.a);');
    }
    fragmentBody.push(...alphaTest(state.alphaFunc, 'current.a'));
    fragmentBody.push('    return current;');
    const main = `@fragment
fn fragmentMain(input: VertexOut) -> @location(0) vec4f {
${fragmentBody.join('\n')}
}`;
    return { bindings, main };
}

/** A WebGPU format of integer channels: a colour buffer no blend reaches. */
const INTEGER_FORMAT = /[su]int$/;

/**
 * The shader pair for a draw state, as one module with both entry points,
 * and -- when a program stage runs -- what its uniform block has to carry.
 *
 * @param {DrawState} state
 * @returns {{ code: string, label: string, uniforms: UniformReads,
 *             programs: ProgramStages | null, glsl?: GlslStages }}  `uniforms`: what it reads
 *     of the uniform block
 */
export function generateDraw(state){
    const generated = state.glsl ? generateGlslDraw(state)
        : state.vertexProgram || state.fragmentProgram ? generateProgramDraw(state)
            : generateFixedDraw(state);
    const whole = cut(generated.code);
    const made = { ...generated, code: state.stipple && whole !== ''
        ? stippled(whole, state.stipple) : whole };
    const targets = state.targets?.length ?? 1;
    // The passes before a draw are texts of their own, and read the block as well.
    const glsl = /** @type {GlslStages | undefined} */ (/** @type {any} */ (made).glsl);
    const passes = glsl?.geometry || glsl?.tessellation || glsl?.capture;
    const uniforms = passes ? READS_ALL : uniformReads(made.code);
    const code = made.code.replace(UNIFORM_STRUCT, uniformStruct(uniforms.floats));
    return { ...made, uniforms, code: sided(targets > 1 && !state.glsl && code !== ''
        ? broadcast(code, targets) : code) };
}

/**
 * A fragment stage given the colours of a polygon's back where it sees one (2.1 section
 * 2.14.1), for a vertex stage that passes them on beside the front's.
 *
 * @param {string} code
 */
const sided = code=>(!/ backColor: vec4f/.test(code) ? code
    : code.replace(/fn fragmentMain\(input: VertexOut\)([^{]*)\{\n/,
        `fn fragmentMain(given: VertexOut, @builtin(front_facing) facing: bool)$1{
    var input = given;
    if (!facing)
    {
        input.color = given.backColor;
        input.secondary = given.backSecondary;
    }
`));

/**
 * A fragment stage that discards what the user clip planes cut, where the vertex stage passes
 * it the distances because the device clips by none.
 *
 * @param {string} code
 */
const cut = code=>(!/ clipLow: vec4f/.test(code) ? code : code.replace(FRAGMENT_ENTRY, entry=>
    `${entry}    if (any(input.clipLow < vec4f(0.0))${/ clipHigh: vec4f/.test(code)
        ? ' || any(input.clipHigh < vec4f(0.0))' : ''})
    {
        discard;
    }
`));

/** Where every draw's fragment stage starts: the fixed one's, a program's, a GLSL one's. */
const FRAGMENT_ENTRY = /fn fragmentMain\(input: VertexOut[^{]*\{\n/;

/**
 * A fragment stage cut by the polygon stipple: the fragment whose window
 * position's bit of the pattern is clear is discarded before anything else
 * runs (OpenGL 2.1 section 3.5.2). The window's rows run up from the bottom
 * one, as `uniforms.misc` turns the target's into.
 *
 * @param {string} code @param {string} pattern  `DrawState.stipple`
 * @returns {string}
 */
export function stippled(code, pattern){
    const words = pattern.match(/.{8}/g) ?? [];
    const test = `    let glStippleX = u32(input.position.x) & 31u;
    let glStippleY = u32(select(input.position.y, uniforms.misc.w - input.position.y,
        uniforms.misc.z > 0.0)) & 31u;
    if (((glStipple[glStippleY] >> glStippleX) & 1u) == 0u)
    {
        discard;
    }
`;
    return `${code.replace(FRAGMENT_ENTRY, entry=>`${entry}${test}`)}
var<private> glStipple: array<u32, 32> = array<u32, 32>(${words.map(word=>`0x${word}u`)
        .join(', ')});
`;
}

/**
 * A fragment stage that writes one colour, made to write it to every
 * target: what the fixed pipeline and an assembly program do with several
 * draw buffers.
 *
 * @param {string} code @param {number} targets
 */
function broadcast(code, targets){
    const single = '@fragment\nfn fragmentMain(input: VertexOut) -> @location(0) vec4f {';
    if (!code.includes(single))
    {
        return code;
    }
    return `${code.replace(single, 'fn fragmentColour(input: VertexOut) -> vec4f {')}
struct BroadcastOut {
${Array.from({ length: targets }, (_, k)=>`    @location(${k}) c${k}: vec4f,`).join('\n')}
};

@fragment
fn fragmentMain(input: VertexOut) -> BroadcastOut {
    let colour = fragmentColour(input);
    var out: BroadcastOut;
${Array.from({ length: targets }, (_, k)=>`    out.c${k} = colour;`).join('\n')}
    return out;
}
`;
}

/**
 * The swizzles a draw's `samplerSwizzles` names, by sampler.
 *
 * @param {string | undefined} list
 * @returns {Map<number, string> | undefined}
 */
function swizzlesOf(list){
    return list ? new Map(list.split(',').map(entry=>{
        const [index, code] = entry.split(':');
        return [Number(index), code];
    })) : undefined;
}

/**
 * A draw under a GLSL program: its stages, and the fixed pipeline's for a
 * stage it has no shader for (OpenGL 2.0, section 2.15), the two meeting in
 * the fixed varying struct when one of them is fixed.
 *
 * @param {DrawState} state
 * @returns {{ code: string, label: string, programs: ProgramStages | null,
 *     glsl: GlslStages }}
 */
function generateGlslDraw(state){
    const label = `gl:${drawKey(state)}`;
    const program = /** @type {NonNullable<DrawState['glsl']>} */ (state.glsl).program;
    const targets = state.targets?.length ?? 1;
    const clip = state.clip ?? null;
    const sides = !!state.twoSide && ['gl_BackColor', 'gl_BackSecondaryColor']
        .some(name=>program.vertex?.uses.has(name));
    /** @type {import('./glsl-wgsl.js').StageOptions} */
    const options = {
        attributes: state.attributes, flat: state.flat, twoSide: !!state.twoSide,
        swizzles: swizzlesOf(state.samplerSwizzles),
        subroutines: /** @type {NonNullable<DrawState['glsl']>} */ (state.glsl).subroutines
            ?.chosen,
        alphaFunc: state.alphaFunc, targets, compare: compareExpression,
        // Both of a dual-source blend's sources go to its one target.
        dualSource: targets === 1 && blendsBySecondSource(state),
        targetScalars: (state.targets?.map(t=>t.format) ?? [state.targetFormat])
            .map(format=>(/sint$/.test(format) ? 'i32' : /uint$/.test(format) ? 'u32' : 'f32')),
        fixed: {
            texcoords: state.units.map(unit=>unit.index),
            back: sides,
            end: coordinate=>vertexEnd({ ...state, clip: null },
                { texcoords: [], fogCoord: false, back: sides }, coordinate),
        },
        // From what the shader writes: its distances, or the vertex they are taken from.
        clipped: clip === null ? undefined : p=>clipDistances(clip, plane=>(clip.written
            ? `${p}gl_ClipDistance[${clip.written[plane]}]`
            : `dot(${p}gl_ClipVertex, uniforms.clipPlanes[${plane}])`)),
    };
    /** @type {GlslStages} */
    const stages = { vertex: null, fragment: null, samplers: [], blocks: [] };
    /** @type {string[]} */
    const parts = [];
    /**
     * A compute pass's module: the fixed block, the stage's own
     * samplers and uniform blocks, and the stage.
     *
     * @param {ReturnType<typeof emitStage>} stage @param {string} more
     */
    const module = (stage, more)=>`diagnostic(off, derivative_uniformity);
${UNIFORM_STRUCT}
${more}
${[...stage.usedBlocks].sort((a, b)=>a - b).map(index=>blockDeclaration(program, index))
        .join('\n')}
${samplerDeclarations(program, stage.usedSamplers).join('\n')}
${stage.code}
`;
    /**
     * The vertex stage as a compute pass that keeps what transform feedback
     * captures, for a program with no geometry shader.
     */
    const capture = ()=>{
        if (!program.feedback || !program.vertex)
        {
            return;
        }
        const vertex = emitStage(program, 'vertex', { ...options, compute: true }, null, 'glsl');
        stages.capture = { vertex: { code: module(vertex, state.attributes.length > 0
            ? fixedVertexIn(state) : ''), plan: vertex.plan, samplers: vertex.usedSamplers,
        blocks: vertex.usedBlocks }, inputs: geometryInputRegisters(program) };
    };
    try
    {
        if (program.tessEvaluation)
        {
            if (!program.vertex || !program.fragment)
            {
                throw new Error('tessellation is drawn without a vertex or a fragment shader,'
                    + ' which this implementation does not do');
            }
            const vertex = emitStage(program, 'vertex', { ...options, compute: true }, null,
                'glsl');
            const control = program.tessControl ? emitStage(program, 'tessControl',
                { ...options, entry: controlEntry }, null, 'glsl') : null;
            const tessellation = {
                vertex: { code: module(vertex, state.attributes.length > 0
                    ? fixedVertexIn(state) : ''), plan: vertex.plan,
                samplers: vertex.usedSamplers, blocks: vertex.usedBlocks },
                control: control ? { code: module(control, ''), plan: control.plan,
                    samplers: control.usedSamplers, blocks: control.usedBlocks } : null,
                ...tessRegisters(program),
                layout: /** @type {import('./glsl-link-tess.js').TessLayout} */ (
                    program.tessLayout),
            };
            if (program.geometry)
            {
                // 4.0's whole pipeline: the evaluation shader as a compute pass
                // over the tessellator's indices, keeping what the geometry
                // shader reads, then the geometry shader's passes over as many
                // primitives as the tessellator made.
                const evaluation = emitStage(program, 'tessEvaluation',
                    { ...options, entry: evaluationComputeEntry }, null, 'glsl');
                const geometry = emitStage(program, 'geometry', { ...options, limited: true },
                    null, 'glsl');
                const fragment = emitStage(program, 'fragment', options, geometry.fields,
                    'glsl');
                const outputs = geometryOutputRegisters(program, geometry.fields);
                parts.push(interfaceStruct(geometry.fields), geometryDrawStage(geometry.fields,
                    outputs), fragment.code);
                stages.fragment = fragment.plan;
                stages.samplers = fragment.usedSamplers;
                stages.blocks = fragment.usedBlocks;
                parts.unshift(...samplerDeclarations(program, stages.samplers));
                stages.tessellation = tessellation;
                stages.geometry = {
                    vertex: { code: module(evaluation, ''), plan: evaluation.plan,
                        samplers: evaluation.usedSamplers, blocks: evaluation.usedBlocks },
                    geometry: { code: module(geometry, ''), plan: geometry.plan,
                        samplers: geometry.usedSamplers, blocks: geometry.usedBlocks },
                    inputs: geometryInputRegisters(program),
                    outputs,
                    fields: geometry.fields.length,
                    layout: /** @type {import('./glsl-link.js').GeometryLayout} */ (
                        program.geometryLayout),
                };
            }
            else
            {
                const evaluation = emitStage(program, 'tessEvaluation',
                    { ...options, entry: evaluationEntry }, null, 'glsl');
                const fragment = emitStage(program, 'fragment', options, evaluation.fields,
                    'glsl');
                parts.push(interfaceStruct(evaluation.fields), evaluation.code, fragment.code);
                stages.vertex = evaluation.plan;
                stages.fragment = fragment.plan;
                stages.samplers = [...new Set([...evaluation.usedSamplers,
                    ...fragment.usedSamplers])];
                stages.blocks = [...new Set([...evaluation.usedBlocks,
                    ...fragment.usedBlocks])];
                parts.unshift(...samplerDeclarations(program, stages.samplers));
                stages.tessellation = tessellation;
            }
        }
        else if (program.geometry)
        {
            if (!program.vertex || !program.fragment)
            {
                throw new Error('a geometry shader is drawn without a vertex or a fragment'
                    + ' shader, which this implementation does not do');
            }
            const vertex = emitStage(program, 'vertex', { ...options, compute: true }, null,
                'glsl');
            const geometry = emitStage(program, 'geometry', options, null, 'glsl');
            const fragment = emitStage(program, 'fragment', options, geometry.fields, 'glsl');
            const outputs = geometryOutputRegisters(program, geometry.fields);
            parts.push(interfaceStruct(geometry.fields), geometryDrawStage(geometry.fields,
                outputs), fragment.code);
            stages.fragment = fragment.plan;
            stages.samplers = fragment.usedSamplers;
            stages.blocks = fragment.usedBlocks;
            stages.storage = fragment.usedStorage;
            stages.written = fragment.writtenStorage;
            stages.images = fragment.usedImages;
            stages.counters = fragment.usedCounters;
            parts.unshift(...samplerDeclarations(program, stages.samplers));
            stages.geometry = {
                vertex: { code: module(vertex, state.attributes.length > 0
                    ? fixedVertexIn(state) : ''), plan: vertex.plan,
                samplers: vertex.usedSamplers, blocks: vertex.usedBlocks },
                geometry: { code: module(geometry, ''), plan: geometry.plan,
                    samplers: geometry.usedSamplers, blocks: geometry.usedBlocks },
                inputs: geometryInputRegisters(program),
                outputs,
                fields: geometry.fields.length,
                layout: /** @type {import('./glsl-link.js').GeometryLayout} */ (
                    program.geometryLayout),
            };
        }
        else if (program.vertex && program.fragment)
        {
            capture();
            const vertex = emitStage(program, 'vertex', options, null, 'glsl');
            const fragment = emitStage(program, 'fragment', options, vertex.fields, 'glsl');
            parts.push(interfaceStruct(vertex.fields, clip), vertex.code, fragment.code);
            stages.vertex = vertex.plan;
            stages.fragment = fragment.plan;
            stages.samplers = [...new Set([...vertex.usedSamplers, ...fragment.usedSamplers])];
            stages.blocks = [...new Set([...vertex.usedBlocks, ...fragment.usedBlocks])];
            stages.storage = fragment.usedStorage;
            stages.written = fragment.writtenStorage;
            stages.images = fragment.usedImages;
            stages.counters = fragment.usedCounters;
            parts.unshift(...samplerDeclarations(program, stages.samplers));
        }
        else if (program.vertex)
        {
            capture();
            const fixedVaryings = { texcoords: state.units.map(unit=>unit.index),
                fogCoord: false, back: sides };
            const vertex = emitStage(program, 'vertex', options, null, 'fixed');
            const fragment = fixedFragment(state);
            parts.push(vertexOutStruct(fixedVaryings, state.flat, clip), vertex.code,
                fragment.bindings, fragment.main);
            stages.vertex = vertex.plan;
            stages.samplers = vertex.usedSamplers;
            stages.blocks = vertex.usedBlocks;
            parts.unshift(...samplerDeclarations(program, stages.samplers));
        }
        else
        {
            const varyings = {
                texcoords: Array.from({ length: VARYING_TEXCOORDS }, (unused, set)=>set),
                fogCoord: true,
            };
            const fragment = emitStage(program, 'fragment', options, null, 'fixed');
            parts.push(fixedVertexIn(state), vertexOutStruct(varyings, state.flat, clip),
                SPHERE_MAP_FN, state.lighting ? lightingFunction(state.lighting) : '',
                fixedVertexMain(state, varyings), fragment.code);
            stages.fragment = fragment.plan;
            stages.samplers = fragment.usedSamplers;
            stages.blocks = fragment.usedBlocks;
            stages.storage = fragment.usedStorage;
            stages.written = fragment.writtenStorage;
            stages.images = fragment.usedImages;
            stages.counters = fragment.usedCounters;
            parts.unshift(...samplerDeclarations(program, stages.samplers));
        }
    }
    catch (e){
        return { code: '', label, programs: { vertex: null, fragment: null,
            error: e instanceof Error ? e.message : String(e) }, glsl: stages };
    }
    stages.blocks.sort((a, b)=>a - b);
    parts.unshift(...stages.blocks.map(index=>blockDeclaration(program, index)));
    // A vertex shader that reads no array -- one drawing from gl_VertexID --
    // takes no vertex struct, which WGSL does not have empty.
    const vertexIn = program.vertex && state.attributes.length > 0 ? fixedVertexIn(state) : '';
    const code = `${options.dualSource ? 'enable dual_source_blending;\n' : ''
    }${clip?.distances ? 'enable clip_distances;\n' : ''}diagnostic(off, derivative_uniformity);
${UNIFORM_STRUCT}
${vertexIn}
${parts.join('\n\n')}
`;
    return { code, label, programs: null, glsl: stages };
}

/**
 * A compute program's one pass (OpenGL 4.3 section 19): the fixed block,
 * the stage's own uniforms, samplers and uniform blocks, and the stage, its
 * entry point `computeMain`.
 *
 * @param {import('./glsl-link.js').LinkedProgram} program
 * @param {Map<number, string>} [swizzles]  each sampler's texture swizzle (3.3)
 * @returns {ComputeStage & { error?: string }}
 */
export function generateGlslCompute(program, swizzles){
    try
    {
        const stage = emitStage(program, 'compute', /** @type {any} */ ({
            attributes: [], flat: false, twoSide: false, alphaFunc: null, targets: 0,
            compare: compareExpression, swizzles,
        }), null, 'glsl');
        const code = `${UNIFORM_STRUCT}
${[...stage.usedBlocks].sort((a, b)=>a - b).map(index=>blockDeclaration(program, index))
        .join('\n')}
${samplerDeclarations(program, stage.usedSamplers).join('\n')}
${stage.code}
`;
        return { code, plan: stage.plan, samplers: stage.usedSamplers, blocks: stage.usedBlocks,
            storage: stage.usedStorage, written: stage.writtenStorage,
            counters: stage.usedCounters, images: stage.usedImages };
    }
    catch (e){
        return { code: '', plan: null, samplers: [], blocks: [], storage: [], counters: [],
            error: e instanceof Error ? e.message : String(e) };
    }
}

/**
 * A vertex's registers the geometry pass writes: gl_Position, the fields,
 * then what transform feedback captures.
 *
 * @param {import('./glsl-link.js').LinkedProgram} program @param {unknown[]} fields
 */
const geometryOutputRegisters = (program, fields)=>1 + fields.length
    + feedbackLeaves(program, false).reduce((n, leaf)=>n + registersOf(leaf.type), 0);

/**
 * @typedef {Object} GlslStages
 * @property {import('./glsl-wgsl.js').BlockPlan | null} vertex
 * @property {import('./glsl-wgsl.js').BlockPlan | null} fragment
 * @property {number[]} samplers  the program's samplers the stages sample, by index
 * @property {number[]} blocks  the program's uniform blocks the stages read, by index
 * @property {number[]} [storage]  the storage blocks its fragment stage reads or writes
 * @property {number[]} [written]  those it writes
 * @property {number[]} [counters]  the atomic counter buffers its fragment stage changes
 * @property {import('./glsl-wgsl.js').UsedImage[]} [images]  the images it loads and
 *     stores
 * @property {GeometryPasses} [geometry]  the passes before the draw, for a program
 *     with a geometry shader: the draw's vertex stage then reads what they made
 * @property {{ vertex: ComputeStage, inputs: number }} [capture]  the vertex stage as a
 *     pass keeping what transform feedback captures, for a program without one
 * @property {TessellationPasses} [tessellation]  the passes before the draw, for a
 *     program with tessellation shaders: the draw's vertex stage is the evaluation shader
 */

/**
 * The compute passes a program with tessellation shaders runs before its draw
 * (`gpu-tessellation.js`).
 *
 * @typedef {Object} TessellationPasses
 * @property {ComputeStage} vertex  its vertex shader over every control point of the draw
 * @property {ComputeStage | null} control  its control shader, a workgroup a patch
 * @property {number} inputs  the registers the vertex pass writes a control point
 * @property {number} pointRegisters  a control point the evaluation shader reads
 * @property {number} patchRegisters  a patch's levels and values
 * @property {import('./glsl-link-tess.js').TessLayout} layout
 */

/**
 * The compute passes a program with a geometry shader runs before its draw.
 *
 * @typedef {Object} GeometryPasses
 * @property {ComputeStage} vertex  its vertex shader over every position of the draw
 * @property {ComputeStage} geometry  its geometry shader over every primitive
 * @property {number} inputs  the registers the vertex pass writes a position
 * @property {number} outputs  the registers the geometry pass writes a vertex it emits
 * @property {number} fields  of them, what the fragment stage reads (after gl_Position);
 *     what transform feedback captures follows
 * @property {import('./glsl-link.js').GeometryLayout} layout
 */

/**
 * @typedef {Object} ComputeStage
 * @property {string} code
 * @property {import('./glsl-wgsl.js').BlockPlan | null} plan  its uniform block, if it has one
 * @property {number[]} samplers
 * @property {number[]} blocks
 * @property {number[]} [storage]  the shader storage blocks it reads or writes, by index
 * @property {number[]} [written]  those it writes
 * @property {number[]} [counters]  the atomic counter buffers it changes, by binding
 * @property {import('./glsl-wgsl.js').UsedImage[]} [images]  the images it loads and
 *     stores, by index, and how
 */

/**
 * The texture and sampler bindings of the samplers a program's stages read.
 *
 * @param {import('./glsl-link.js').LinkedProgram} program @param {number[]} used
 * @returns {string[]}
 */
function samplerDeclarations(program, used){
    return [...used].sort((a, b)=>a - b).map(index=>{
        const sampler = program.samplers[index];
        const type = samplerTypeOf(sampler);
        const kind = textureTypeOf(type);
        return `@group(0) @binding(${samplerBinding(index)}) var glt${index}: ${kind};
@group(0) @binding(${samplerBinding(index) + 1}) var gls${index}: ${samplerVarTypeOf(type)};`;
    });
}

/**
 * The fixed pipeline's draw: both stages generated from the state.
 *
 * @param {DrawState} state
 * @returns {{ code: string, label: string, programs: ProgramStages | null }}
 */
function generateFixedDraw(state){
    const varyings = { texcoords: state.units.map(unit=>unit.index), fogCoord: false };
    const fragment = fixedFragment(state);
    const code = `${state.clip?.distances ? 'enable clip_distances;\n' : ''}${UNIFORM_STRUCT}${
        fragment.bindings}

${fixedVertexIn(state)}

${vertexOutStruct(varyings, state.flat, state.clip ?? null)}

${SPHERE_MAP_FN}
${state.lighting ? lightingFunction(state.lighting) : ''}

${fixedVertexMain(state, varyings)}

${fragment.main}
`;
    return { code, label: `gl:${drawKey(state)}`, programs: null };
}

/**
 * @typedef {Object} ProgramStages
 *     What the two program uniform blocks carry, per stage.
 * @property {import('./arb-wgsl.js').StageNeeds | null} vertex
 * @property {import('./arb-wgsl.js').StageNeeds | null} fragment
 * @property {string | null} error  why no module could be generated
 */

/**
 * A draw under a program: each stage is the emitted one where a program is
 * enabled and bound, the fixed one where it is not, and both share the fixed
 * uniform block and one varying struct.
 *
 * @param {DrawState} state
 * @returns {{ code: string, label: string, programs: ProgramStages }}
 */
function generateProgramDraw(state){
    const label = `gl:${drawKey(state)}`;
    /** @param {string} error */
    const refused = error=>({
        code: '', label, programs: { vertex: null, fragment: null, error },
    });

    const fragmentStage = state.fragmentProgram
        ? emitFragment(state.fragmentProgram.ir, FRAGMENT_PROGRAM_GROUP,
            state.viewportHeight ?? 0, alphaTest(state.alphaFunc, 'finalColor.a'),
            swizzlesOf(state.samplerSwizzles))
        : null;
    if (fragmentStage && 'error' in fragmentStage)
    {
        return refused(fragmentStage.error);
    }
    // A program stage reads and writes any coordinate set up to what the
    // varyings carry, and a fragment program reads the raw fog coordinate;
    // a fixed fragment reads only what its enabled units use, and the fog's
    // factor, which the vertex stage computes.
    const vertexNeeds = state.vertexProgram ? needsOf(state.vertexProgram.ir) : null;
    const back = !!state.twoSide && vertexNeeds !== null && 'needs' in vertexNeeds
        && vertexNeeds.needs.writesBackColour;
    const varyings = state.fragmentProgram || state.vertexProgram
        ? {
            back,
            texcoords: Array.from({ length: VARYING_TEXCOORDS }, (unused, set)=>set),
            fogCoord: state.fragmentProgram !== null,
        }
        : { texcoords: state.units.map(unit=>unit.index), fogCoord: false };
    const inputs = state.attributes.map(attribute=>({
        name: attribute.name, components: attribute.components, scalar: attribute.scalar,
    }));
    const vertexStage = state.vertexProgram
        ? emitVertex(state.vertexProgram.ir, inputs, varyings, undefined, { flat: state.flat,
            clip: state.clip, end: coordinate=>vertexEnd(state, varyings, coordinate) })
        : null;
    if (vertexStage && 'error' in vertexStage)
    {
        return refused(vertexStage.error);
    }

    const vertexCode = vertexStage
        ? vertexStage.code
        : `${fixedVertexIn(state)}

${vertexOutStruct(varyings, state.flat, state.clip ?? null)}

${SPHERE_MAP_FN}
${state.lighting ? lightingFunction(state.lighting) : ''}

${fixedVertexMain(state, varyings)}
`;
    const fragmentCode = fragmentStage
        ? fragmentStage.code
        : `${fixedFragment(state).bindings}

${fixedFragment(state).main}
`;
    const code = `${state.clip?.distances ? 'enable clip_distances;\n' : ''}${UNIFORM_STRUCT}
${vertexCode}
${fragmentCode}`;
    return {
        code,
        label,
        programs: {
            vertex: vertexStage ? vertexStage.needs : null,
            fragment: fragmentStage ? fragmentStage.needs : null,
            error: null,
        },
    };
}

/**
 * The colour, depth-stencil and primitive parts of a pipeline descriptor,
 * with the vertex buffers laid out per slot. The caller adds the modules
 * and the layout, which it owns.
 *
 * @param {DrawState} state
 * @returns {any}
 */
export function drawDescriptor(state){
    /** @type {any[]} */
    const buffers = state.strides.map((stride, slot)=>({
        arrayStride: stride,
        stepMode: state.steps?.[slot] === 'i' ? 'instance' : 'vertex',
        attributes: state.attributes
            .map((attribute, location)=>({ attribute, location }))
            .filter(({ attribute })=>attribute.slot === slot)
            .map(({ attribute, location })=>({
                shaderLocation: location,
                offset: attribute.offset,
                format: attribute.format,
            })),
    }));
    const blend = state.blend ? blendStateOf(state.blend) : undefined;
    /** @param {DrawState['stencil']} sideState */
    const stencilFace = sideState=>(sideState
        ? {
            compare: lookUp(COMPARE, sideState.func, 'stencil function'),
            failOp: lookUp(STENCIL_OP, sideState.fail, 'stencil operation'),
            depthFailOp: lookUp(STENCIL_OP, sideState.zfail, 'stencil operation'),
            passOp: lookUp(STENCIL_OP, sideState.zpass, 'stencil operation'),
        }
        : { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' });
    const face = stencilFace(state.stencil);
    // A one-sided state (`stencilBack` absent) has no back ops of its own:
    // both faces get the front's.
    const backFace = stencilFace(state.stencilBack ?? state.stencil);
    const targets = (state.targets ?? [{ format: state.targetFormat, mask: state.colourMask }])
        .map(target=>(target.format === '' ? null
            // An integer buffer is written as it is, never blended
            // (section 4.1.8 of 3.0); nor is a buffer blending is disabled for.
            : { format: target.format,
                blend: INTEGER_FORMAT.test(target.format) || target.blend === false ? undefined
                    : typeof target.blend === 'object' ? blendStateOf(target.blend) : blend,
                writeMask: target.mask }));
    return {
        vertexBuffers: buffers,
        target: targets[0],
        targets,
        primitive: {
            topology: state.topology,
            cullMode: state.cull,
            frontFace: state.frontIsCcw ? 'ccw' : 'cw',
            ...state.depthClamp ? { unclippedDepth: true } : {},
        },
        depthStencil: state.depthFormat === '' ? undefined : {
            format: state.depthFormat,
            depthCompare: state.depth.test
                ? lookUp(COMPARE, state.depth.func, 'depth function')
                : 'always',
            depthWriteEnabled: state.depth.write,
            stencilFront: face,
            stencilBack: backFace,
            // WebGPU has one read mask and one write mask for both faces; the
            // front's own are exact for a program whose two faces agree, and
            // `gpu.js` reports a divergence once when they do not.
            stencilReadMask: state.stencil ? state.stencil.readMask : 0xff,
            stencilWriteMask: state.stencil ? state.stencil.writeMask : 0,
            // GL's units are multiples of the smallest resolvable difference,
            // which is what WebGPU's constant bias counts in too.
            depthBias: state.polygonOffset ? Math.round(state.polygonOffset.units) : 0,
            depthBiasSlopeScale: state.polygonOffset ? state.polygonOffset.factor : 0,
            // GL's clamp (4.6) bounds the sum as WebGPU's does, the same way
            // for either sign, in depth units.
            depthBiasClamp: state.polygonOffset?.clamp ?? 0,
        },
        multisample: { count: 1 },
    };
}

/**
 * A GL blend state as WebGPU's: separate factors and equations, a MIN or MAX
 * equation taking no factors (WebGPU wants them one).
 *
 * @param {NonNullable<DrawState['blend']>} blend
 */
function blendStateOf(blend){
    /** @param {number} src @param {number} dst @param {number} equation */
    const component = (src, dst, equation)=>{
        const operation = lookUp(BLEND_OPERATION, equation ?? GL.FUNC_ADD, 'blend equation');
        const minMax = operation === 'min' || operation === 'max';
        return {
            srcFactor: minMax ? 'one' : lookUp(BLEND_FACTOR, src, 'source blend'),
            dstFactor: minMax ? 'one' : lookUp(BLEND_FACTOR, dst, 'destination blend'),
            operation,
        };
    };
    return {
        color: component(blend.src, blend.dst, blend.equation ?? GL.FUNC_ADD),
        alpha: component(blend.srcAlpha ?? blend.src, blend.dstAlpha ?? blend.dst,
            blend.equationAlpha ?? GL.FUNC_ADD),
    };
}

/**
 * @typedef {Object} ClearState
 *     What a clear draw writes. Every field is in its key.
 * @property {string} targetFormat
 * @property {string} depthFormat
 * @property {number} colourMask   zero when the colour buffer is not cleared
 * @property {boolean} depth
 * @property {number} stencilMask  zero when the stencil buffer is not cleared
 * @property {{ format: string, mask: number }[]} [targets]  a framebuffer
 *           object's draw buffers, each cleared in the channels it has
 */

/** The clear's own uniform block, in floats: colour, then depth. */
export const CLEAR_UNIFORM_FLOATS = 8;

/**
 * A clear is a draw of the whole viewport under the scissor, which is what
 * GL's clear is: an attachment's load operation clears everything and ignores
 * the scissor, the write masks and the depth mask, and GL honours all of
 * them. One triangle covers the target; depth is the clear value, stencil
 * replaces with the reference the pass carries.
 *
 * @param {ClearState} state
 */
export function clearKey(state){
    return `clear|${state.targetFormat}|${state.depthFormat}|${state.colourMask}|`
        + `${state.depth ? 1 : 0}|${state.stencilMask}|${targetsKey(state.targets)}`;
}

/**
 * @param {number} [targets]  the colour targets written, each the clear colour
 * @returns {{ code: string, label: string }}
 */
export function generateClear(targets = 1){
    if (targets > 1)
    {
        const single = generateClear(1).code.replace(
            '@fragment\nfn fragmentMain() -> @location(0) vec4f {', 'fn clearColour() -> vec4f {');
        return { label: `gl:clear${targets}`, code: `${single}
struct ClearOut {
${Array.from({ length: targets }, (_, k)=>`    @location(${k}) c${k}: vec4f,`).join('\n')}
};

@fragment
fn fragmentMain() -> ClearOut {
    var out: ClearOut;
${Array.from({ length: targets }, (_, k)=>`    out.c${k} = clearColour();`).join('\n')}
    return out;
}
` };
    }
    const code = `struct ClearUniforms {
    color: vec4f,
    depth: vec4f,
};
@group(0) @binding(0) var<uniform> uniforms: ClearUniforms;

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let x = f32(index & 1u) * 4.0 - 1.0;
    let y = f32((index >> 1u) & 1u) * 4.0 - 1.0;
    return vec4f(x, y, uniforms.depth.x, 1.0);
}

@fragment
fn fragmentMain() -> @location(0) vec4f {
    return uniforms.color;
}
`;
    return { code, label: 'gl:clear' };
}

/**
 * The frame shown is a copy of the one drawn with every pixel opaque. GL's
 * back buffer carries a real alpha channel that programs blend against, and a
 * page composites a presented texture by its alpha: shown as it is, a frame
 * whose destination alpha a program used as scratch shows the page through
 * it. The copy is a draw of one triangle over the target.
 *
 * @param {string} targetFormat
 */
export function showKey(targetFormat){
    return `show|${targetFormat}`;
}

/** @returns {{ code: string, label: string }} */
export function generateShow(){
    const code = `@group(0) @binding(1) var sourceTexture: texture_2d<f32>;
@group(0) @binding(2) var sourceSampler: sampler;

struct ShowVertex {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> ShowVertex {
    var out: ShowVertex;
    let x = f32(index & 1u) * 4.0 - 1.0;
    let y = f32((index >> 1u) & 1u) * 4.0 - 1.0;
    out.position = vec4f(x, y, 0.0, 1.0);
    out.uv = vec2f((x + 1.0) * 0.5, (1.0 - y) * 0.5);
    return out;
}

@fragment
fn fragmentMain(input: ShowVertex) -> @location(0) vec4f {
    return vec4f(textureSample(sourceTexture, sourceSampler, input.uv).rgb, 1.0);
}
`;
    return { code, label: 'gl:show' };
}

/**
 * A copy from the framebuffer into a texture level is a draw into that level
 * that samples the back buffer, because the two differ in row order: GL
 * counts framebuffer rows from the bottom and texture rows from the first
 * one given, and a plain copy would put the picture in upside down. The
 * fragment's own position says which texel it is; the uniforms say which
 * framebuffer pixel that texel takes.
 *
 * @param {string} targetFormat
 */
export function copyKey(targetFormat){
    return `copy|${targetFormat}`;
}

/**
 * The copy's uniform block, in floats: x, y, xoffset, yoffset; then the
 * source's size and row order (1 the window's, -1 a framebuffer object's).
 */
export const COPY_UNIFORM_FLOATS = 8;

/** @returns {{ code: string, label: string }} */
export function generateCopy(){
    const code = `struct CopyUniforms {
    rect: vec4f,
    size: vec4f,
};
@group(0) @binding(0) var<uniform> uniforms: CopyUniforms;
@group(0) @binding(1) var sourceTexture: texture_2d<f32>;
@group(0) @binding(2) var sourceSampler: sampler;

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let x = f32(index & 1u) * 4.0 - 1.0;
    let y = f32((index >> 1u) & 1u) * 4.0 - 1.0;
    return vec4f(x, y, 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let k = position.xy - uniforms.rect.zw;
    let u = (uniforms.rect.x + k.x) / uniforms.size.x;
    let row = uniforms.rect.y + k.y;
    let v = select(row, uniforms.size.y - row, uniforms.size.z > 0.0) / uniforms.size.y;
    return textureSample(sourceTexture, sourceSampler, vec2f(u, v));
}
`;
    return { code, label: 'gl:copy' };
}

/**
 * glBlitFramebuffer: a rectangle of one target drawn into a rectangle of
 * another, scaled, each in GL's window coordinates and each target with its
 * own row order. A pixel of the destination finds its place in the
 * destination rectangle, the same place in the source rectangle, and the
 * source texel there; a rectangle given right to left or top to bottom
 * mirrors.
 *
 * @param {string} targetFormat
 */
export function blitKey(targetFormat){
    return `blit|${targetFormat}`;
}

/**
 * The blit's uniform block, in floats: the source rectangle's corners, the
 * destination's; then the source's size and row order, and the
 * destination's.
 */
export const BLIT_UNIFORM_FLOATS = 16;

/** @returns {{ code: string, label: string }} */
export function generateBlit(){
    const code = `struct BlitUniforms {
    source: vec4f,
    destination: vec4f,
    sourceSize: vec4f,
    destinationSize: vec4f,
};
@group(0) @binding(0) var<uniform> uniforms: BlitUniforms;
@group(0) @binding(1) var sourceTexture: texture_2d<f32>;
@group(0) @binding(2) var sourceSampler: sampler;

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let x = f32(index & 1u) * 4.0 - 1.0;
    let y = f32((index >> 1u) & 1u) * 4.0 - 1.0;
    return vec4f(x, y, 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let height = uniforms.destinationSize.y;
    let window = vec2f(position.x,
        select(position.y, height - position.y, uniforms.destinationSize.z > 0.0));
    let span = uniforms.destination.zw - uniforms.destination.xy;
    let t = (window - uniforms.destination.xy) / span;
    let at = uniforms.source.xy + t * (uniforms.source.zw - uniforms.source.xy);
    let size = uniforms.sourceSize.xy;
    let v = select(at.y, size.y - at.y, uniforms.sourceSize.z > 0.0) / size.y;
    return textureSampleLevel(sourceTexture, sourceSampler, vec2f(at.x / size.x, v), 0.0);
}
`;
    return { code, label: 'gl:blit' };
}

/**
 * @param {string} targetFormat
 * @returns {any}
 */
export function showDescriptor(targetFormat){
    return {
        vertexBuffers: [],
        target: { format: targetFormat, blend: undefined, writeMask: 0xf },
        primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
        depthStencil: undefined,
        multisample: { count: 1 },
    };
}

/**
 * @param {ClearState} state
 * @returns {any}
 */
export function clearDescriptor(state){
    const face = {
        compare: 'always',
        failOp: 'keep',
        depthFailOp: 'keep',
        passOp: state.stencilMask !== 0 ? 'replace' : 'keep',
    };
    const targets = (state.targets ?? [{ format: state.targetFormat, mask: state.colourMask }])
        .map(target=>(target.format === '' ? null
            : { format: target.format, blend: undefined, writeMask: target.mask }));
    return {
        vertexBuffers: [],
        target: targets[0],
        targets,
        primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
        depthStencil: state.depthFormat === '' ? undefined : {
            format: state.depthFormat,
            depthCompare: 'always',
            depthWriteEnabled: state.depth,
            stencilFront: face,
            stencilBack: face,
            stencilReadMask: 0xff,
            stencilWriteMask: state.stencilMask,
            depthBias: 0,
            depthBiasSlopeScale: 0,
            depthBiasClamp: 0,
        },
        multisample: { count: 1 },
    };
}
