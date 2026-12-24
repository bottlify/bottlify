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
import { CONVENTIONAL_UNITS } from './state.js';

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

/**
 * How many values of a kind a context keeps to hand out again. The stencil faces' pool holds
 * front and back alike: a shadow pass taking turns among more than this many made a face at
 * every draw, so it is a few frames' worth of states, each found by a compare or seven.
 */
const RECENT = 32;

/**
 * @typedef {(value: any, a: number, b: number, c: number, d: number, e: number, f: number,
 *     g: number) => boolean} Same  whether a value of a kind reads these numbers
 */
/**
 * A value of a kind (a stencil face, a blend, a polygon offset, a cull, an alpha test): one
 * in `pool` handed out lately while it reads the same, the newest first. A shadow's passes
 * take turns between a few, and what keeps one (a pipeline's key) keeps a value never
 * written again. `same` and `make` are the kind's, of up to seven numbers.
 * @template T
 * @param {T[]} pool @param {Same} same @param {(...n: number[]) => T} make
 * @param {number} a @param {number} [b] @param {number} [c] @param {number} [d]
 * @param {number} [e] @param {number} [f] @param {number} [g] @returns {T}
 */
function recent(pool, same, make, a, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0){
    let found = 0;
    while (found < pool.length && !same(pool[found], a, b, c, d, e, f, g))
    {
        found++;
    }
    const value = found < pool.length ? pool[found] : make(a, b, c, d, e, f, g);
    for (let k = Math.min(found, RECENT - 1); k > 0; k--)
    {
        pool[k] = pool[k - 1];
    }
    pool[0] = value;
    return value;
}

/** @param {any} v @param {number} func @param {number} reference @param {number} readMask
 * @param {number} writeMask @param {number} fail @param {number} zfail @param {number} zpass */
const sameFace = (v, func, reference, readMask, writeMask, fail, zfail, zpass)=>v.func === func
    && v.reference === reference && v.readMask === readMask && v.writeMask === writeMask
    && v.fail === fail && v.zfail === zfail && v.zpass === zpass;
/** @param {number} func @param {number} reference @param {number} readMask
 * @param {number} writeMask @param {number} fail @param {number} zfail @param {number} zpass */
const makeFace = (func, reference, readMask, writeMask, fail, zfail, zpass)=>
    ({ func, reference, readMask, writeMask, fail, zfail, zpass });
/** @param {any} v @param {number} src @param {number} dst @param {number} srcAlpha
 * @param {number} dstAlpha @param {number} equation @param {number} equationAlpha */
const sameBlend = (v, src, dst, srcAlpha, dstAlpha, equation, equationAlpha)=>v.src === src
    && v.dst === dst && v.srcAlpha === srcAlpha && v.dstAlpha === dstAlpha
    && v.equation === equation && v.equationAlpha === equationAlpha;
/** @param {number} src @param {number} dst @param {number} srcAlpha @param {number} dstAlpha
 * @param {number} equation @param {number} equationAlpha */
const makeBlend = (src, dst, srcAlpha, dstAlpha, equation, equationAlpha)=>
    ({ src, dst, srcAlpha, dstAlpha, equation, equationAlpha });
/** @param {any} v @param {number} factor @param {number} units @param {number} clamp */
const sameOffset = (v, factor, units, clamp)=>v.factor === factor && v.units === units
    && v.clamp === clamp;
/** @param {number} factor @param {number} units @param {number} clamp */
const makeOffset = (factor, units, clamp)=>({ factor, units, clamp });
/** @param {any} v @param {number} mode */
const sameCull = (v, mode)=>v.mode === mode;
/** @param {number} mode */
const makeCull = mode=>({ mode, frontIsCcw: true });
/** @param {any} v @param {number} func @param {number} reference */
const sameAlphaTest = (v, func, reference)=>v.func === func && v.reference === reference;
/** @param {number} func @param {number} reference */
const makeAlphaTest = (func, reference)=>({ func, reference });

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

/** A scene's units when no program samples them, or none is enabled. @type {readonly never[]} */
const NO_UNITS = Object.freeze([]);

/**
 * An empty list a scene names: no clip planes, no generic attributes, no buffers.
 * @type {readonly never[]}
 */
const NO_PLANES = Object.freeze([]);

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

/** A face of a scene unit's texture: its base level, whose texels are read only where read. */
class UnitImage {
    constructor(){
        /** @type {import('./objects.js').TextureLevel} */
        this.level = /** @type {any} */ (null);
        this.width = 0;
        this.height = 0;
    }

    // Read where something reads them: a compressed level is decoded only then, and a
    // device sampling its blocks never does.
    get texels(){
        return this.level.texels ?? blankTexels(this.level);
    }
}

/** A scene's unit, filled again by every draw (`fillUnit`). */
function unitRecord(){
    const images = Array.from({ length: 6 }, ()=>new UnitImage());
    return {
        index: 0,
        texture: /** @type {any} */ (null),
        /** @type {UnitImage[]} */
        images: images.slice(0, 1),
        one: images.slice(0, 1),
        six: images,
        cube: false,
        rectangle: false,
        baseFormat: 0,
        /** @type {import('./texture.js').SamplerParameters} */
        parameters: { magFilter: 0, minFilter: 0, wrapS: 0, wrapT: 0 },
        swizzle: '',
        env: /** @type {any} */ (null),
        matrix: /** @type {any} */ (null),
        /** @type {{ modes: (number | null)[], objectPlanes: any, eyePlanes: any } | null} */
        generation: null,
        generated: { modes: /** @type {(number | null)[]} */ ([null, null, null, null]),
            objectPlanes: null, eyePlanes: null },
    };
}

/**
 * @param {ReturnType<typeof unitRecord>} record
 * @param {{ index: number, texture: any, unit: any }} entry  an active unit
 * @param {any} matrices  the context's matrix stacks
 * @param {{ drawn: (level: any) => void } | null | undefined} levels
 */
function fillUnit(record, entry, matrices, levels){
    const { index, texture, unit } = entry;
    const cube = texture.target === GL.TEXTURE_CUBE_MAP;
    record.images = cube ? record.six : record.one;
    for (let face = 0; face < record.images.length; face++)
    {
        const level = /** @type {import('./objects.js').TextureLevel} */ (
            baseLevelOf(texture, face));
        // Needed by a draw: the processor keeps its bytes where it reads them.
        levels?.drawn(level);
        const image = record.images[face];
        image.level = level;
        image.width = level.width;
        image.height = level.height;
    }
    record.index = index;
    record.texture = texture;
    record.cube = cube;
    // A rectangle (3.1) is read at texel coordinates.
    record.rectangle = texture.target === GL.TEXTURE_RECTANGLE;
    record.baseFormat = /** @type {import('./objects.js').TextureLevel} */ (
        baseLevelOf(texture)).baseFormat;
    const parameters = record.parameters;
    parameters.magFilter = texture.parameters.get(GL.TEXTURE_MAG_FILTER);
    parameters.minFilter = texture.parameters.get(GL.TEXTURE_MIN_FILTER);
    parameters.wrapS = texture.parameters.get(GL.TEXTURE_WRAP_S);
    parameters.wrapT = texture.parameters.get(GL.TEXTURE_WRAP_T);
    record.swizzle = swizzleCode(texture.parameters);
    record.env = unit.env;
    record.matrix = matrices.textureCurrents[index];
    let generated = false;
    const modes = record.generated.modes;
    for (let k = 0; k < 4; k++)
    {
        generated ||= unit.genEnabled[k] !== 0;
        modes[k] = unit.genEnabled[k] ? unit.genModes[k] : null;
    }
    record.generated.objectPlanes = unit.objectPlanes;
    record.generated.eyePlanes = unit.eyePlanes;
    record.generation = generated ? record.generated : null;
}

/**
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function createSceneBuilder(kernel){
    const { record } = kernel;
    const side = kernel.side;
    const on = (/** @type {number} */ cap)=>record(cap).values[0] !== 0;
    /**
     * The records `readState` reads, each one for the context's life: fetched once, their
     * changes raising the version from here on.
     * @param {number} query
     */
    const read = query=>kernel.states.counted(record(query));
    const kept = {
        fogMode: read(GL.FOG_MODE),
        fogDensity: read(GL.FOG_DENSITY),
        fogStart: read(GL.FOG_START),
        fogEnd: read(GL.FOG_END),
        fogColor: read(GL.FOG_COLOR),
        fogCoordinateSource: read(GL.FOG_COORDINATE_SOURCE),
        viewport: read(GL.VIEWPORT),
        depthRange: read(GL.DEPTH_RANGE),
        clipOrigin: read(GL.CLIP_ORIGIN),
        clipDepthMode: read(GL.CLIP_DEPTH_MODE),
        blendSrc: read(GL.BLEND_SRC),
        blendDst: read(GL.BLEND_DST),
        blendSrcAlpha: read(GL.BLEND_SRC_ALPHA),
        blendDstAlpha: read(GL.BLEND_DST_ALPHA),
        blendEquationRgb: read(GL.BLEND_EQUATION_RGB),
        blendEquationAlpha: read(GL.BLEND_EQUATION_ALPHA),
        blendColor: read(GL.BLEND_COLOR),
        stencilFunc: read(GL.STENCIL_FUNC),
        stencilRef: read(GL.STENCIL_REF),
        stencilValueMask: read(GL.STENCIL_VALUE_MASK),
        stencilWritemask: read(GL.STENCIL_WRITEMASK),
        stencilFail: read(GL.STENCIL_FAIL),
        stencilPassDepthFail: read(GL.STENCIL_PASS_DEPTH_FAIL),
        stencilPassDepthPass: read(GL.STENCIL_PASS_DEPTH_PASS),
        polygonOffsetFactor: read(GL.POLYGON_OFFSET_FACTOR),
        polygonOffsetUnits: read(GL.POLYGON_OFFSET_UNITS),
        polygonOffsetClamp: read(GL.POLYGON_OFFSET_CLAMP),
        cullFaceMode: read(GL.CULL_FACE_MODE),
        frontFace: read(GL.FRONT_FACE),
        shadeModel: read(GL.SHADE_MODEL),
        provokingVertex: read(GL.PROVOKING_VERTEX),
        polygonMode: read(GL.POLYGON_MODE),
        pointSize: read(GL.POINT_SIZE),
        alphaTestFunc: read(GL.ALPHA_TEST_FUNC),
        alphaTestRef: read(GL.ALPHA_TEST_REF),
        depthFunc: read(GL.DEPTH_FUNC),
        logicOpMode: read(GL.LOGIC_OP_MODE),
        colorWritemask: read(GL.COLOR_WRITEMASK),
        lighting: read(GL.LIGHTING),
        vertexProgram: read(GL.VERTEX_PROGRAM_ARB),
        fragmentProgram: read(GL.FRAGMENT_PROGRAM_ARB),
        colorSum: read(GL.COLOR_SUM),
        fog: read(GL.FOG),
        blend: read(GL.BLEND),
        vertexProgramTwoSide: read(GL.VERTEX_PROGRAM_TWO_SIDE_ARB),
        stencilTest: read(GL.STENCIL_TEST),
        stencilTestTwoSide: read(GL.STENCIL_TEST_TWO_SIDE_EXT),
        polygonOffsetFill: read(GL.POLYGON_OFFSET_FILL),
        cullFace: read(GL.CULL_FACE),
        alphaTest: read(GL.ALPHA_TEST),
        depthTest: read(GL.DEPTH_TEST),
        depthWritemask: read(GL.DEPTH_WRITEMASK),
        depthClamp: read(GL.DEPTH_CLAMP),
        colorLogicOp: read(GL.COLOR_LOGIC_OP),
        rasterizerDiscard: read(GL.RASTERIZER_DISCARD),
        planes: Array.from({ length: 6 }, (_, i)=>read(GL.CLIP_PLANE0 + i)),
    };
    /** @param {import('./state.js').StateRecord} entry */
    const isOn = entry=>entry.values[0] !== 0;

    /** @returns {import('./pipeline.js').SceneProgram} */
    const stageRecord = ()=>/** @type {any} */ ({ name: 0, version: 0, text: '', ir: null,
        local: null, localVersion: 0, env: null, envVersion: 0 });
    const vertexStage = stageRecord();
    const fragmentStage = stageRecord();

    // A program stage is what the renderer draws with only when its cap
    // is on, its target has a program bound, and that program loaded: an
    // enabled cap with nothing valid bound draws the fixed pipeline, as
    // it does on hardware.
    /**
     * @param {number} target
     * @param {'vertex' | 'fragment'} kind
     * @param {boolean} enabled  its cap
     * @returns {import('./pipeline.js').SceneProgram | null}
     */
    const stage = (target, kind, enabled)=>{
        const programsSide = side.programs;
        // A GLSL program in use takes the place of the assembly ones.
        if (!programsSide || !enabled || side.glslExecutable?.())
        {
            return null;
        }
        const program = programsSide.boundProgram(target);
        if (!program || !program.parsed || program.parsed.kind !== kind)
        {
            return null;
        }
        // The stage's own record, filled again by the next draw: a draw state's key copies it.
        const into = kind === 'vertex' ? vertexStage : fragmentStage;
        into.name = program.name;
        into.version = program.version;
        into.text = program.text;
        into.ir = program.parsed;
        into.local = program.local;
        into.localVersion = program.localVersion;
        into.env = /** @type {Float32Array} */ (programsSide.env.get(target));
        into.envVersion = programsSide.envVersion(target);
        return into;
    };

    /**
     * The scene's units, filled again by every draw, and its lists of the first so many:
     * what keeps a unit past the draw (the fixed block's cache, a draw state) keeps a copy.
     */
    const unitRecords = Array.from({ length: CONVENTIONAL_UNITS }, unitRecord);
    const unitLists = Array.from({ length: CONVENTIONAL_UNITS + 1 },
        (_, count)=>Object.freeze(unitRecords.slice(0, count)));

    /** The units' bindings as a draw reads them, made once. @type {BoundUnit[] | null} */
    let boundUnits = null;

    // What a scene names is the context's own or, where a renderer keeps it past the draw
    // (the fixed block's cache, a draw state's key), a value never written again: one of the
    // kind's handed out lately that reads the same (`recent`).
    /** The stencil faces handed out lately, front and back alike. @type {any[]} */
    const stencilFaces = [];
    /** @type {import('./pipeline.js').SceneBlend[]} */
    const blends = [];
    /** @type {any[]} */
    const offsets = [];
    /** @type {any[]} */
    const culls = [];
    /** @type {any[]} */
    const alphaTests = [];
    /** @type {number} */
    let blendSrc = GL.ONE;
    /** @type {number} */
    let blendDst = GL.ZERO;
    /** The processor's blend, by the factors the last scene read. */
    const blendPixel = (/** @type {number[]} */ s, /** @type {number[]} */ d)=>{
        const sf = s.map(v=>v / 255);
        const df = d.map(v=>v / 255);
        return [0, 1, 2, 3].map(k=>Math.min(255,
            s[k] * blendFactor(blendSrc, sf, df, k) + d[k] * blendFactor(blendDst, sf, df, k)));
    };

    // Each query's record is one for the context's life, its values set in it.
    const pointSize = record(GL.POINT_SIZE);
    const programSizes = record(GL.VERTEX_PROGRAM_POINT_SIZE_ARB);
    const pointSmooth = record(GL.POINT_SMOOTH);
    const lineWidth = record(GL.LINE_WIDTH);
    const lineStipple = record(GL.LINE_STIPPLE);
    const lineSmooth = record(GL.LINE_SMOOTH);
    const polygonSmooth = record(GL.POLYGON_SMOOTH);
    /**
     * Tells `say` what the state asks of a primitive's rasterization that a device's points,
     * lines and triangles are not: a size or a width past a pixel, a broken or a smooth one.
     *
     * @param {'point-list' | 'line-list' | 'triangle-list'} topology
     * @param {boolean} sized  whether the vertex program writes a point's size
     * @param {(detail: string) => void} say
     */
    const unrasterised = (topology, sized, say)=>{
        if (topology === 'triangle-list')
        {
            if (polygonSmooth.values[0] !== 0)
            {
                say('smooth polygons (GL_POLYGON_SMOOTH) are drawn with hard edges');
            }
            return;
        }
        if (topology === 'point-list')
        {
            if (sized && programSizes.values[0] !== 0)
            {
                say('points sized by a vertex program are drawn one pixel large');
            }
            else if (pointSize.values[0] !== 1)
            {
                say('points of another size than one (glPointSize) are drawn one pixel large');
            }
            if (pointSmooth.values[0] !== 0)
            {
                say('smooth points (GL_POINT_SMOOTH) are drawn as whole pixels');
            }
            return;
        }
        if (lineWidth.values[0] !== 1)
        {
            say('lines of another width than one (glLineWidth) are drawn one pixel wide');
        }
        if (lineStipple.values[0] !== 0)
        {
            say('stippled lines (GL_LINE_STIPPLE) are drawn unbroken');
        }
        if (lineSmooth.values[0] !== 0)
        {
            say('smooth lines (GL_LINE_SMOOTH) are drawn as whole pixels');
        }
    };

    /**
     * The one scene, filled again by every draw where the state it reads has changed
     * (`readState`) or may have: a draw reads it before the state can change,
     * and nothing keeps it or the parts of it filled here (`gpu-draw-state.itest.js`).
     *
     * @type {import('./pipeline.js').Scene & { lit: (vertex: any, eye: number[]) => number[] }}
     */
    const built = /** @type {any} */ ({
        modelview: null, projection: null, matrices: null, viewport: null, depthRange: null,
        clipControl: { upperLeft: false, zeroToOne: false }, framebuffer: null, scissor: null,
        viewportAt: null, clipPlanes: NO_PLANES, clipNumbers: null,
        lighting: null, fog: null, fogState: null,
        units: NO_UNITS,
        current: null, blend: null, blendColor: null, perBuffer: null, samplers: null,
        target: null, readFramebuffer: null, twoSide: false, glslState, stencil: null,
        stencilBack: null, polygonStipple: null, polygonOffset: null, colourSum: false,
        cull: null, frontIsCcw: true, flat: false, lastProvokes: false, polygonMode: null,
        pointSize: 1, alphaTest: null,
        operations: { depthTest: undefined, depthFunc: GL.LESS, depthWrite: true,
            depthClamp: false, blend: null, logicOp: null,
            colourMask: [true, true, true, true] },
        programs: { vertex: null, fragment: null, glsl: null },
        genericAttribs: NO_PLANES, textureMatrices: NO_MATRICES, boundTextures: NO_UNITS,
        uniformBuffers: NO_PLANES, storageBuffers: NO_PLANES, counterBuffers: NO_PLANES,
        imageUnits: NO_PLANES, feedback: null, subroutines: null, patch: null, discard: false,
        lit, unrasterised,
    });

    /** The scene's scissor box, filled again by every draw. */
    const sceneBox = { x0: 0, y0: 0, x1: 0, y1: 0 };
    /** The scene's lighting, fog and clip planes while on, filled again by every draw. */
    const lightingBox = /** @type {import('./pipeline.js').SceneLighting} */ (/** @type {any} */ ({
        material: null, model: { ambient: null, localViewer: false, separateSpecular: false },
        lights: null, normalMatrix: null, normalise: false, colourMaterial: null }));
    const fogBox = { mode: 0, density: 0, start: 0, end: 0,
        colour: /** @type {readonly number[]} */ (NO_PLANES), fromCoordinate: false };
    /** @type {(readonly number[])[]} */
    const planesBox = [];
    /** Which of the six each of them is. @type {number[]} */
    const planeNumbers = [];

    /** What `readState` read last that a draw makes more of, and the version it read it at. */
    const now = { version: -1, lighting: false, fog: false, vertexProgram: false,
        fragmentProgram: false, blendOn: false, colourSum: false,
        blend: /** @type {import('./pipeline.js').SceneBlend | null} */ (null) };

    /**
     * The scene's part that hangs on the state's records and nothing else, read again only
     * where one of those it reads has changed: most draws keep the raster state of the draw
     * before. What asks the target, the window or an object as well is each draw's own.
     */
    function readState(){
        now.lighting = isOn(kept.lighting);
        now.vertexProgram = isOn(kept.vertexProgram);
        now.fragmentProgram = isOn(kept.fragmentProgram);
        now.colourSum = isOn(kept.colorSum);
        now.fog = isOn(kept.fog);
        // Read with fog off too, by a program (`fogState`).
        fogBox.mode = kept.fogMode.values[0];
        fogBox.density = kept.fogDensity.values[0];
        fogBox.start = kept.fogStart.values[0];
        fogBox.end = kept.fogEnd.values[0];
        fogBox.colour = kept.fogColor.values;
        fogBox.fromCoordinate = kept.fogCoordinateSource.values[0] === GL.FOG_COORDINATE;
        planeNumbers.length = 0;
        for (let i = 0; i < 6; i++)
        {
            if (isOn(kept.planes[i]))
            {
                planeNumbers.push(i);
            }
        }

        built.viewport = kept.viewport.values;
        built.depthRange = kept.depthRange.values;
        const clipControl = /** @type {{ upperLeft: boolean, zeroToOne: boolean }} */ (
            built.clipControl);
        clipControl.upperLeft = kept.clipOrigin.values[0] === GL.UPPER_LEFT;
        clipControl.zeroToOne = kept.clipDepthMode.values[0] === GL.ZERO_TO_ONE;
        const src = kept.blendSrc.values[0];
        const dst = kept.blendDst.values[0];
        now.blendOn = isOn(kept.blend);
        now.blend = recent(blends, sameBlend, makeBlend, src, dst,
            kept.blendSrcAlpha.values[0], kept.blendDstAlpha.values[0],
            kept.blendEquationRgb.values[0], kept.blendEquationAlpha.values[0]);
        built.blendColor = kept.blendColor.values;
        built.twoSide = isOn(kept.vertexProgramTwoSide);
        const stencilOn = isOn(kept.stencilTest);
        built.stencil = stencilOn ? recent(stencilFaces, sameFace, makeFace,
            kept.stencilFunc.values[0], kept.stencilRef.values[0],
            kept.stencilValueMask.values[0] & 0xff,
            kept.stencilWritemask.values[0] & 0xff, kept.stencilFail.values[0],
            kept.stencilPassDepthFail.values[0],
            kept.stencilPassDepthPass.values[0]) : null;
        built.stencilBack = stencilOn ? stencilBack(isOn(kept.stencilTestTwoSide)) : null;
        built.polygonOffset = isOn(kept.polygonOffsetFill) ? recent(offsets, sameOffset,
            makeOffset, kept.polygonOffsetFactor.values[0],
            kept.polygonOffsetUnits.values[0],
            kept.polygonOffsetClamp.values[0]) : null;
        built.cull = isOn(kept.cullFace) ? recent(culls, sameCull, makeCull,
            kept.cullFaceMode.values[0]) : null;
        built.frontIsCcw = kept.frontFace.values[0] === GL.CCW;
        built.flat = kept.shadeModel.values[0] === GL.FLAT;
        built.lastProvokes = kept.provokingVertex.values[0] === GL.LAST_VERTEX_CONVENTION;
        built.polygonMode = kept.polygonMode.values;
        built.pointSize = kept.pointSize.values[0];
        built.alphaTest = isOn(kept.alphaTest) ? recent(alphaTests, sameAlphaTest, makeAlphaTest,
            kept.alphaTestFunc.values[0], kept.alphaTestRef.values[0]) : null;
        const operations = built.operations;
        operations.depthTest = isOn(kept.depthTest) ? compare : undefined;
        operations.depthFunc = kept.depthFunc.values[0];
        operations.depthWrite = isOn(kept.depthWritemask);
        operations.depthClamp = isOn(kept.depthClamp);
        blendSrc = src;
        blendDst = dst;
        operations.blend = now.blendOn && !(src === GL.ONE && dst === GL.ZERO) ? blendPixel
            : null;
        const logicOp = kept.logicOpMode.values[0];
        operations.logicOp = isOn(kept.colorLogicOp) ? logicOperation(logicOp) : null;
        const mask = kept.colorWritemask.values;
        const colourMask = /** @type {boolean[]} */ (operations.colourMask);
        for (let k = 0; k < 4; k++)
        {
            colourMask[k] = mask[k] !== 0;
        }
        built.discard = isOn(kept.rasterizerDiscard);
        // Last: a record read here for the first time counts from now.
        now.version = kernel.states.version;
    }

    /** @returns {typeof built} */
    function scene(){
        if (now.version !== kernel.states.version)
        {
            readState();
        }
        const matrices = kernel.matrices;
        const modelview = matrices.modelview.current;
        const lighting = now.lighting ? lightingBox : null;
        if (lighting)
        {
            lighting.material = side.materials.front;
            const model = /** @type {any} */ (lighting.model);
            model.ambient = record(GL.LIGHT_MODEL_AMBIENT).values;
            model.localViewer = on(GL.LIGHT_MODEL_LOCAL_VIEWER);
            model.separateSpecular = record(GL.LIGHT_MODEL_COLOR_CONTROL).values[0]
                === GL.SEPARATE_SPECULAR_COLOR;
            lighting.lights = side.enabledLights();
            lighting.normalMatrix = normalMatrix(modelview);
            lighting.normalise = on(GL.NORMALIZE) || on(GL.RESCALE_NORMAL);
            lighting.colourMaterial = on(GL.COLOR_MATERIAL)
                ? colourMaterialTargets(record(GL.COLOR_MATERIAL_PARAMETER).values[0])
                : null;
        }
        if (lighting && on(GL.LIGHT_MODEL_TWO_SIDE))
        {
            kernel.diverge('two-sided lighting was enabled and back faces are lit as front'
                + ' faces: a program that colours its back material differently sees the'
                + ' front colour on both');
        }

        // The equations are the lighting's, each replaced when set.
        planesBox.length = planeNumbers.length;
        for (let k = 0; k < planeNumbers.length; k++)
        {
            planesBox[k] = side.clipPlanes[planeNumbers[k]];
        }

        const programsSide = side.programs;
        const glsl = side.glslExecutable?.() ?? null;
        const programs = built.programs;
        programs.vertex = stage(GL.VERTEX_PROGRAM_ARB, 'vertex', now.vertexProgram);
        programs.fragment = stage(GL.FRAGMENT_PROGRAM_ARB, 'fragment', now.fragmentProgram);
        programs.glsl = glsl;
        const programmed = programs.vertex !== null || programs.fragment !== null
            || glsl !== null;
        // A fixed stage's alone: two programs sample by the bindings, and read a unit's state
        // where the context has it (`glslState`). Named here, it would part a pipeline's key.
        const active = programs.vertex !== null && programs.fragment !== null
            || glsl?.linked.vertex && glsl.linked.fragment ? NO_UNITS : side.activeTextures();
        for (let k = 0; k < active.length; k++)
        {
            fillUnit(unitRecords[k], active[k], matrices, kernel.levels);
        }
        // The state a program reads that the fixed path reads only per
        // enabled unit: the matrices and bindings of every unit, and the
        // current generic attribute values. A fragment program samples what
        // is bound whether or not the unit is enabled, per the specification.
        built.textureMatrices = programmed ? matrices.textureCurrents : NO_MATRICES;
        built.boundTextures = !programmed ? NO_UNITS
            : boundUnits ??= side.units.map((/** @type {any} */ unused, /** @type {number} */ index)=>
                new BoundUnit(side, index));
        // Read at the draw, which keeps none of it: each value is replaced whole when set.
        built.genericAttribs = programmed && programsSide ? programsSide.attribValues : NO_PLANES;

        built.modelview = modelview;
        built.projection = matrices.projection.current;
        built.matrices = matrices;
        built.framebuffer = kernel.framebuffer();
        built.scissor = kernel.scissorBox(undefined, undefined, sceneBox);
        built.viewportAt = kernel.side.viewportAt;
        built.clipPlanes = planeNumbers.length > 0 ? planesBox : NO_PLANES;
        built.clipNumbers = planeNumbers;
        built.lighting = lighting;
        built.fog = now.fog ? fogBox : null;
        built.fogState = fogBox;
        built.units = unitLists[active.length];
        built.current = kernel.currentAttributes();
        // Blending and colour masks per draw buffer, when they differ.
        const perBuffer = side.perBuffer?.() ?? null;
        built.blend = now.blendOn || perBuffer?.blend.some((/** @type {boolean} */ b)=>b)
            ? now.blend : null;
        built.perBuffer = perBuffer;
        // Each unit's sampler object (3.3), when a unit has one.
        built.samplers = side.boundSamplers?.() ?? null;
        // The framebuffer object drawn into, or null for the window.
        built.target = side.drawTarget?.() ?? null;
        built.readFramebuffer = side.readFramebuffer?.() ?? null;
        built.polygonStipple = side.polygonStipple?.() ?? null;
        // A vertex program or shader lights for itself: its sum is GL_COLOR_SUM's alone (3.9).
        built.colourSum = now.colourSum || (lighting !== null
            && lighting.model.separateSpecular && programs.vertex === null && !glsl?.linked.vertex);
        built.uniformBuffers = glsl ? side.uniformBuffers?.() ?? NO_PLANES : NO_PLANES;
        built.storageBuffers = glsl ? side.storageBuffers?.() ?? NO_PLANES : NO_PLANES;
        built.counterBuffers = glsl ? side.counterBuffers?.() ?? NO_PLANES : NO_PLANES;
        built.imageUnits = glsl ? side.imageUnits?.() ?? NO_PLANES : NO_PLANES;
        built.feedback = glsl ? side.feedbackSession?.() ?? null : null;
        built.subroutines = glsl ? side.subroutineChoice?.() ?? null : null;
        built.patch = glsl?.linked.tessEvaluation ? {
            vertices: record(TESS.PATCH_VERTICES).values[0],
            outer: record(TESS.PATCH_DEFAULT_OUTER_LEVEL).values,
            inner: record(TESS.PATCH_DEFAULT_INNER_LEVEL).values,
        } : null;
        return built;
    }

    /**
     * The colour a vertex ends up with under a scene's lighting: lit, or its own.
     *
     * @this {{ lighting: any }}
     * @param {any} vertex
     * @param {number[]} eye
     * @returns {number[]}
     */
    function lit(vertex, eye){
        const lighting = this.lighting;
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
    }

    /**
     * The state a GLSL program's built-in uniforms read, whatever is enabled: built when a
     * program reads any of it.
     */
    function glslState(){
        return {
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
        };
    }

    /**
     * The back face's stencil: GL_EXT_stencil_two_side's own record while two-sided testing
     * is on, OpenGL 2.0's otherwise -- which the one-face calls set with the front's and
     * glStencil*Separate on its own (`setStencilFace`).
     *
     * @param {boolean} twoSide
     */
    function stencilBack(twoSide){
        return recent(stencilFaces, sameFace, makeFace, backOf(twoSide, GL.STENCIL_BACK_FUNC),
            backOf(twoSide, GL.STENCIL_BACK_REF),
            backOf(twoSide, GL.STENCIL_BACK_VALUE_MASK) & 0xff,
            backOf(twoSide, GL.STENCIL_BACK_WRITEMASK) & 0xff,
            backOf(twoSide, GL.STENCIL_BACK_FAIL),
            backOf(twoSide, GL.STENCIL_BACK_PASS_DEPTH_FAIL),
            backOf(twoSide, GL.STENCIL_BACK_PASS_DEPTH_PASS));
    }

    /**
     * A 32-bit integer, as every stencil value is: a mask of all ones read as itself is no
     * small integer, and answered from a call was a number made at every scene (`| 0` reads
     * it as -1, which `& 0xff` takes the same).
     * @param {boolean} twoSide @param {number} query
     */
    function backOf(twoSide, query){
        return kernel.states.counted(twoSide ? side.extStencilBack.get(query) : record(query))
            .values[0] | 0;
    }

    return {
        scene,
        /**
         * Whether a draw is lit by the fixed pipeline, which the renderer
         * leaves to the processor: lighting on, and no vertex program in its
         * place. Asked without building the scene.
         */
        litFixed: ()=>on(GL.LIGHTING) && stage(GL.VERTEX_PROGRAM_ARB,
            'vertex', on(GL.VERTEX_PROGRAM_ARB)) === null,
        /**
         * @param {number} mode
         * @param {any[]} vertices
         */
        draw(mode, vertices){
            drawPrimitive(scene(), mode, vertices);
        },
    };
}
