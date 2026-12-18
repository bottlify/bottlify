/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Reads the context's state into the one `Scene` the pipeline draws from.
 *
 * Built once per primitive rather than per vertex: the state cannot change
 * between a glBegin and its glEnd, so reading it once is both cheaper and
 * the same thing. Everything the pipeline needs to know about blending,
 * depth, fog, lighting and the texture units is decided here and nowhere
 * else, which is what keeps `pipeline.js` free of GL enumerants beyond the
 * handful it evaluates.
 */

import { GL } from './constants.js';
import { TEX } from './formats.js';
import { colourMaterialTargets, lightVertex, normalMatrix, normalise } from './lighting.js';
import { baseLevelOf, swizzleCode } from './objects.js';
import { compare, drawPrimitive } from './pipeline.js';
import { TESS } from './context-tessellation.js';

/**
 * The blend factor for one channel, as the specification's table gives it.
 *
 * @param {number} factor
 * @param {readonly number[]} source  0..1
 * @param {readonly number[]} destination  0..1
 * @param {number} k  the channel
 * @returns {number}
 */
function blendFactor(factor, source, destination, k){
    switch (factor)
    {
        case GL.ZERO:
            return 0;
        case GL.ONE:
            return 1;
        case GL.SRC_COLOR:
            return source[k];
        case GL.ONE_MINUS_SRC_COLOR:
            return 1 - source[k];
        case GL.DST_COLOR:
            return destination[k];
        case GL.ONE_MINUS_DST_COLOR:
            return 1 - destination[k];
        case GL.SRC_ALPHA:
            return source[3];
        case GL.ONE_MINUS_SRC_ALPHA:
            return 1 - source[3];
        case GL.DST_ALPHA:
            return destination[3];
        case GL.ONE_MINUS_DST_ALPHA:
            return 1 - destination[3];
        case GL.SRC_ALPHA_SATURATE:
            return k === 3 ? 1 : Math.min(source[3], 1 - destination[3]);
        default:
            return 1;
    }
}

/**
 * @param {number} op
 * @returns {(s: number, d: number) => number}
 */
function logicOperation(op){
    switch (op)
    {
        case GL.CLEAR:
            return ()=>0;
        case GL.AND:
            return (s, d)=>s & d;
        case GL.AND_REVERSE:
            return (s, d)=>s & ~d;
        case GL.COPY:
            return s=>s;
        case GL.AND_INVERTED:
            return (s, d)=>~s & d;
        case GL.NOOP:
            return (s, d)=>d;
        case GL.XOR:
            return (s, d)=>s ^ d;
        case GL.OR:
            return (s, d)=>s | d;
        case GL.NOR:
            return (s, d)=>~(s | d);
        case GL.EQUIV:
            return (s, d)=>~(s ^ d);
        case GL.INVERT:
            return (s, d)=>~d;
        case GL.OR_REVERSE:
            return (s, d)=>s | ~d;
        case GL.COPY_INVERTED:
            return s=>~s;
        case GL.OR_INVERTED:
            return (s, d)=>~s | d;
        case GL.NAND:
            return (s, d)=>~(s & d);
        default:
            return ()=>0xff;
    }
}

/**
 * The texels a level the context holds none of reads as -- one copied from
 * the framebuffer lives only on the device -- made once per level and size
 * rather than for every draw that samples it: a frame of draws from a
 * full-screen copy was megabytes allocated and zeroed a draw.
 *
 * @type {WeakMap<object, Uint8Array>}
 */
const BLANK_TEXELS = new WeakMap();

/**
 * The texture matrices of a fixed-function draw, which reads them per unit.
 *
 * @type {readonly Float64Array[]}
 */
const NO_MATRICES = Object.freeze([]);

/** @param {{ width: number, height: number }} level */
function blankTexels(level){
    const bytes = level.width * level.height * 4;
    let blank = BLANK_TEXELS.get(level);
    if (!blank || blank.length !== bytes)
    {
        blank = new Uint8Array(bytes);
        BLANK_TEXELS.set(level, blank);
    }
    return blank;
}

/** A scene's units when no program samples them. @type {readonly BoundUnit[]} */
const NO_UNITS = Object.freeze([]);

/**
 * What one texture unit has bound per target, read from the context when asked: a
 * draw reads its scene before anything can change, and samples few of the units.
 */
class BoundUnit {
    /** @param {any} side @param {number} index */
    constructor(side, index){
        this.side = side;
        this.index = index;
    }

    /** @param {number} target */
    at(target){
        return this.side.textureBoundAt(this.index, target);
    }

    get twoD(){
        return this.at(GL.TEXTURE_2D);
    }

    get cube(){
        return this.at(GL.TEXTURE_CUBE_MAP);
    }

    get rectangle(){
        return this.at(GL.TEXTURE_RECTANGLE);
    }

    get buffer(){
        return this.side.bufferTextureAt(this.index);
    }

    // 3.2's multisample textures, each kept with one sample a texel.
    get twoDMultisample(){
        return this.at(GL.TEXTURE_2D_MULTISAMPLE);
    }

    get twoDMultisampleArray(){
        return this.at(GL.TEXTURE_2D_MULTISAMPLE_ARRAY);
    }

    get oneD(){
        return this.at(GL.TEXTURE_1D);
    }

    // GLSL 1.30's samplers of 3D textures and arrays.
    get threeD(){
        return this.at(GL.TEXTURE_3D);
    }

    get oneDArray(){
        return this.at(TEX.TEXTURE_1D_ARRAY);
    }

    get twoDArray(){
        return this.at(TEX.TEXTURE_2D_ARRAY);
    }

    get cubeArray(){
        return this.at(TEX.TEXTURE_CUBE_MAP_ARRAY);
    }
}

/**
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function createSceneBuilder(kernel){
    const { record } = kernel;
    const side = kernel.side;
    const on = (/** @type {number} */ cap)=>record(cap).values[0] !== 0;

    // A program stage is what the renderer draws with only when its cap
    // is on, its target has a program bound, and that program loaded: an
    // enabled cap with nothing valid bound draws the fixed pipeline, as
    // it does on hardware.
    /**
     * @param {number} target
     * @param {'vertex' | 'fragment'} kind
     * @returns {import('./pipeline.js').SceneProgram | null}
     */
    const stage = (target, kind)=>{
        const programsSide = side.programs;
        // A GLSL program in use takes the place of the assembly ones.
        if (!programsSide || record(target).values[0] === 0 || side.glslExecutable?.())
        {
            return null;
        }
        const program = programsSide.boundProgram(target);
        if (!program || !program.parsed || program.parsed.kind !== kind)
        {
            return null;
        }
        return {
            name: program.name,
            version: program.version,
            text: program.text,
            ir: program.parsed,
            local: program.local,
            localVersion: program.localVersion,
            env: /** @type {Float32Array} */ (programsSide.env.get(target)),
            envVersion: programsSide.envVersion(target),
        };
    };

    /** The units' bindings as a draw reads them, made once. @type {BoundUnit[] | null} */
    let boundUnits = null;

    /** @returns {import('./pipeline.js').Scene & { lit: (vertex: any, eye: number[]) => number[] }} */
    function scene(){
        const matrices = kernel.matrices;
        const modelview = matrices.modelview.current;
        const lighting = on(GL.LIGHTING)
            ? {
                material: side.materials.front,
                model: {
                    ambient: record(GL.LIGHT_MODEL_AMBIENT).values,
                    localViewer: on(GL.LIGHT_MODEL_LOCAL_VIEWER),
                    separateSpecular: record(GL.LIGHT_MODEL_COLOR_CONTROL).values[0]
                        === GL.SEPARATE_SPECULAR_COLOR,
                },
                lights: side.enabledLights(),
                normalMatrix: normalMatrix(modelview),
                normalise: on(GL.NORMALIZE) || on(GL.RESCALE_NORMAL),
                colourMaterial: on(GL.COLOR_MATERIAL)
                    ? colourMaterialTargets(record(GL.COLOR_MATERIAL_PARAMETER).values[0])
                    : null,
            }
            : null;
        if (lighting && on(GL.LIGHT_MODEL_TWO_SIDE))
        {
            kernel.diverge('two-sided lighting was enabled and back faces are lit as front'
                + ' faces: a program that colours its back material differently sees the'
                + ' front colour on both');
        }

        const fog = on(GL.FOG)
            ? {
                mode: record(GL.FOG_MODE).values[0],
                density: record(GL.FOG_DENSITY).values[0],
                start: record(GL.FOG_START).values[0],
                end: record(GL.FOG_END).values[0],
                colour: record(GL.FOG_COLOR).values,
                fromCoordinate: record(GL.FOG_COORDINATE_SOURCE).values[0] === GL.FOG_COORDINATE,
            }
            : null;

        /** @type {import('./pipeline.js').SceneUnit[]} */
        const units = side.activeTextures().map((/** @type {any} */ entry)=>{
            const { index, texture, unit } = entry;
            const cube = texture.target === GL.TEXTURE_CUBE_MAP;
            // A rectangle (3.1) is read at texel coordinates.
            const rectangle = texture.target === GL.TEXTURE_RECTANGLE;
            const images = [];
            for (let face = 0; face < (cube ? 6 : 1); face++)
            {
                const level = /** @type {import('./objects.js').TextureLevel} */ (
                    baseLevelOf(texture, face));
                // Needed by a draw: the processor keeps its bytes where it reads them.
                kernel.levels?.drawn(level);
                images.push({
                    width: level.width,
                    height: level.height,
                    // Read where something reads them: a compressed level is
                    // decoded only then, and a device sampling its blocks never
                    // does.
                    get texels(){
                        return level.texels ?? blankTexels(level);
                    },
                });
            }
            const generated = unit.genEnabled.some((/** @type {number} */ g)=>g !== 0);
            return {
                index,
                texture,
                images,
                cube,
                rectangle,
                baseFormat: /** @type {import('./objects.js').TextureLevel} */ (
                    baseLevelOf(texture)).baseFormat,
                parameters: {
                    magFilter: texture.parameters.get(GL.TEXTURE_MAG_FILTER),
                    minFilter: texture.parameters.get(GL.TEXTURE_MIN_FILTER),
                    wrapS: texture.parameters.get(GL.TEXTURE_WRAP_S),
                    wrapT: texture.parameters.get(GL.TEXTURE_WRAP_T),
                },
                swizzle: swizzleCode(texture.parameters),
                env: unit.env,
                matrix: matrices.textureCurrents[index],
                generation: generated
                    ? {
                        modes: unit.genModes.map((/** @type {number} */ mode, /** @type {number} */ k)=>(unit.genEnabled[k] ? mode : null)),
                        objectPlanes: unit.objectPlanes,
                        eyePlanes: unit.eyePlanes,
                    }
                    : null,
            };
        });

        const clipPlanes = [];
        for (let i = 0; i < 6; i++)
        {
            if (on(GL.CLIP_PLANE0 + i))
            {
                clipPlanes.push(side.clipPlanes[i]);
            }
        }

        const programsSide = side.programs;
        const glsl = side.glslExecutable?.() ?? null;
        const programs = {
            vertex: stage(GL.VERTEX_PROGRAM_ARB, 'vertex'),
            fragment: stage(GL.FRAGMENT_PROGRAM_ARB, 'fragment'),
            glsl,
        };
        const programmed = programs.vertex !== null || programs.fragment !== null
            || glsl !== null;
        // The state a program reads that the fixed path reads only per
        // enabled unit: the matrices and bindings of every unit, and the
        // current generic attribute values. A fragment program samples what
        // is bound whether or not the unit is enabled, per the specification.
        const textureMatrices = programmed ? matrices.textureCurrents : NO_MATRICES;
        const boundTextures = !programmed ? NO_UNITS
            : boundUnits ??= side.units.map((/** @type {any} */ unused, /** @type {number} */ index)=>
                new BoundUnit(side, index));
        // Each value is replaced whole when set, never written in place.
        const genericAttribs = programmed && programsSide ? programsSide.attribValues.slice() : [];

        const blendOn = on(GL.BLEND);
        // Blending and colour masks per draw buffer, when they differ.
        const perBuffer = side.perBuffer?.() ?? null;
        const src = record(GL.BLEND_SRC).values[0];
        const dst = record(GL.BLEND_DST).values[0];
        const srcAlpha = record(GL.BLEND_SRC_ALPHA).values[0];
        const dstAlpha = record(GL.BLEND_DST_ALPHA).values[0];
        const equation = record(GL.BLEND_EQUATION_RGB).values[0];
        const equationAlpha = record(GL.BLEND_EQUATION_ALPHA).values[0];
        const depthOn = on(GL.DEPTH_TEST);
        const depthFunc = record(GL.DEPTH_FUNC).values[0];
        const stencilFront = on(GL.STENCIL_TEST)
            ? {
                func: record(GL.STENCIL_FUNC).values[0],
                reference: record(GL.STENCIL_REF).values[0],
                readMask: record(GL.STENCIL_VALUE_MASK).values[0] & 0xff,
                writeMask: record(GL.STENCIL_WRITEMASK).values[0] & 0xff,
                fail: record(GL.STENCIL_FAIL).values[0],
                zfail: record(GL.STENCIL_PASS_DEPTH_FAIL).values[0],
                zpass: record(GL.STENCIL_PASS_DEPTH_PASS).values[0],
            }
            : null;
        const built = {
            modelview,
            projection: matrices.projection.current,
            matrices,
            viewport: record(GL.VIEWPORT).values,
            depthRange: record(GL.DEPTH_RANGE).values,
            clipControl: { upperLeft: record(GL.CLIP_ORIGIN).values[0] === GL.UPPER_LEFT,
                zeroToOne: record(GL.CLIP_DEPTH_MODE).values[0] === GL.ZERO_TO_ONE },
            framebuffer: kernel.framebuffer(),
            scissor: kernel.scissorBox(),
            viewportAt: kernel.side.viewportAt,
            clipPlanes,
            lighting,
            fog,
            units,
            current: kernel.currentAttributes(),
            blend: blendOn || perBuffer?.blend.some((/** @type {boolean} */ b)=>b)
                ? { src, dst, srcAlpha, dstAlpha, equation, equationAlpha } : null,
            blendColor: record(GL.BLEND_COLOR).values,
            perBuffer,
            // Each unit's sampler object (3.3), when a unit has one.
            samplers: side.boundSamplers?.() ?? null,
            // The framebuffer object drawn into, or null for the window.
            target: side.drawTarget?.() ?? null,
            readFramebuffer: side.readFramebuffer?.() ?? null,
            twoSide: on(GL.VERTEX_PROGRAM_TWO_SIDE_ARB),
            /**
             * The state a GLSL program's built-in uniforms read, whatever is
             * enabled: built when a program reads any of it.
             */
            glslState: ()=>({
                lights: side.lights,
                materials: side.materials,
                lightModelAmbient: record(GL.LIGHT_MODEL_AMBIENT).values,
                clipPlanes: side.clipPlanes,
                fog: {
                    colour: record(GL.FOG_COLOR).values,
                    density: record(GL.FOG_DENSITY).values[0],
                    start: record(GL.FOG_START).values[0],
                    end: record(GL.FOG_END).values[0],
                },
                point: {
                    size: record(GL.POINT_SIZE).values[0],
                    min: record(GL.POINT_SIZE_MIN).values[0],
                    max: record(GL.POINT_SIZE_MAX).values[0],
                    fade: record(GL.POINT_FADE_THRESHOLD_SIZE).values[0],
                    attenuation: record(GL.POINT_DISTANCE_ATTENUATION).values,
                },
                units: side.units.map((/** @type {any} */ unit)=>({
                    envColour: unit.env.colour,
                    eyePlanes: unit.eyePlanes,
                    objectPlanes: unit.objectPlanes,
                })),
            }),
            stencil: stencilFront,
            // The back face: GL_EXT_stencil_two_side's own record while
            // two-sided testing is on, OpenGL 2.0's otherwise -- which the
            // one-face calls set with the front's and glStencil*Separate on
            // its own (`setStencilFace`).
            stencilBack: stencilFront && (()=>{
                /** @param {number} query */
                const back = on(GL.STENCIL_TEST_TWO_SIDE_EXT)
                    ? (/** @type {number} */ query)=>side.extStencilBack.get(query)[0]
                    : (/** @type {number} */ query)=>record(query).values[0];
                return {
                    func: back(GL.STENCIL_BACK_FUNC),
                    reference: back(GL.STENCIL_BACK_REF),
                    readMask: back(GL.STENCIL_BACK_VALUE_MASK) & 0xff,
                    writeMask: back(GL.STENCIL_BACK_WRITEMASK) & 0xff,
                    fail: back(GL.STENCIL_BACK_FAIL),
                    zfail: back(GL.STENCIL_BACK_PASS_DEPTH_FAIL),
                    zpass: back(GL.STENCIL_BACK_PASS_DEPTH_PASS),
                };
            })(),
            polygonStipple: side.polygonStipple?.() ?? null,
            polygonOffset: on(GL.POLYGON_OFFSET_FILL)
                ? {
                    factor: record(GL.POLYGON_OFFSET_FACTOR).values[0],
                    units: record(GL.POLYGON_OFFSET_UNITS).values[0],
                    clamp: record(GL.POLYGON_OFFSET_CLAMP).values[0],
                }
                : null,
            colourSum: on(GL.COLOR_SUM)
                || (lighting !== null && lighting.model.separateSpecular),
            cull: on(GL.CULL_FACE)
                ? { mode: record(GL.CULL_FACE_MODE).values[0], frontIsCcw: true }
                : null,
            frontIsCcw: record(GL.FRONT_FACE).values[0] === GL.CCW,
            flat: record(GL.SHADE_MODEL).values[0] === GL.FLAT,
            lastProvokes: record(GL.PROVOKING_VERTEX).values[0] === GL.LAST_VERTEX_CONVENTION,
            polygonMode: record(GL.POLYGON_MODE).values,
            pointSize: record(GL.POINT_SIZE).values[0],
            alphaTest: on(GL.ALPHA_TEST)
                ? {
                    func: record(GL.ALPHA_TEST_FUNC).values[0],
                    reference: record(GL.ALPHA_TEST_REF).values[0],
                }
                : null,
            operations: {
                depthTest: depthOn ? compare : undefined,
                depthFunc,
                depthWrite: on(GL.DEPTH_WRITEMASK),
                depthClamp: on(GL.DEPTH_CLAMP),
                blend: blendOn && !(src === GL.ONE && dst === GL.ZERO)
                    ? (/** @type {number[]} */ s, /** @type {number[]} */ d)=>{
                        const sf = s.map(v=>v / 255);
                        const df = d.map(v=>v / 255);
                        return [0, 1, 2, 3].map(k=>Math.min(255,
                            s[k] * blendFactor(src, sf, df, k)
                                + d[k] * blendFactor(dst, sf, df, k)));
                    }
                    : null,
                logicOp: on(GL.COLOR_LOGIC_OP)
                    ? logicOperation(record(GL.LOGIC_OP_MODE).values[0])
                    : null,
                colourMask: record(GL.COLOR_WRITEMASK).values.map(v=>v !== 0),
            },
            programs,
            genericAttribs,
            textureMatrices,
            boundTextures,
            uniformBuffers: glsl ? side.uniformBuffers?.() ?? [] : [],
            storageBuffers: glsl ? side.storageBuffers?.() ?? [] : [],
            counterBuffers: glsl ? side.counterBuffers?.() ?? [] : [],
            imageUnits: glsl ? side.imageUnits?.() ?? [] : [],
            feedback: glsl ? side.feedbackSession?.() ?? null : null,
            subroutines: glsl ? side.subroutineChoice?.() ?? null : null,
            patch: glsl?.linked.tessEvaluation ? {
                vertices: record(TESS.PATCH_VERTICES).values[0],
                outer: record(TESS.PATCH_DEFAULT_OUTER_LEVEL).values,
                inner: record(TESS.PATCH_DEFAULT_INNER_LEVEL).values,
            } : null,
            discard: on(GL.RASTERIZER_DISCARD),

            /**
             * The colour a vertex ends up with: lit, or its own.
             *
             * @param {any} vertex
             * @param {number[]} eye
             * @returns {number[]}
             */
            lit(vertex, eye){
                if (!lighting)
                {
                    return [...vertex.color];
                }
                const nm = lighting.normalMatrix;
                const n = vertex.normal;
                let normal = [
                    nm[0] * n[0] + nm[3] * n[1] + nm[6] * n[2],
                    nm[1] * n[0] + nm[4] * n[1] + nm[7] * n[2],
                    nm[2] * n[0] + nm[5] * n[1] + nm[8] * n[2],
                ];
                if (lighting.normalise)
                {
                    normal = normalise(normal);
                }
                let material = lighting.material;
                if (lighting.colourMaterial)
                {
                    material = { ...material };
                    for (const property of lighting.colourMaterial)
                    {
                        material[property] = [...vertex.color];
                    }
                }
                return lightVertex({
                    position: eye, normal, material, model: lighting.model,
                    lights: lighting.lights,
                }).primary;
            },
        };
        return built;
    }

    return {
        scene,
        /**
         * Whether a draw is lit by the fixed pipeline, which the renderer
         * leaves to the processor: lighting on, and no vertex program in its
         * place. Asked without building the scene.
         */
        litFixed: ()=>on(GL.LIGHTING) && stage(GL.VERTEX_PROGRAM_ARB, 'vertex') === null,
        /**
         * @param {number} mode
         * @param {any[]} vertices
         */
        draw(mode, vertices){
            drawPrimitive(scene(), mode, vertices);
        },
    };
}
