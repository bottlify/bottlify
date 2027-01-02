/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Direct3D 8 device as a program observes it between draws.
 *
 * Nothing here draws. What it models is what a program can find out about a
 * device without one: whether a scene is open, what a state reads back as,
 * what a resource costs in references, whether the device is still usable, and
 * where a vertex given in pixels ends up.
 *
 * D3D8 and D3D9 are one API with two object models, so most of what a device
 * has to know is imported rather than restated -- the resource validity table,
 * the surface and texture objects, the reference-count primitive, the shared
 * half of the render state defaults, the three states a device can be in. What
 * this file owns is the places the two versions genuinely part company:
 *
 * - **One call binds both targets.** SetRenderTarget takes the colour target
 *   and the depth stencil together. A null colour target keeps the current
 *   one; a null depth stencil unbinds. That asymmetry is measured, not guessed.
 * - **Reset refuses differently.** A device with an outstanding default-pool
 *   resource answers D3DERR_DEVICELOST here, where D3D9 answers
 *   D3DERR_INVALIDCALL. Both then report themselves resettable, so a program
 *   that only watches the first return code draws the wrong conclusion.
 * - **Shaders are handles, not objects.** Creating one takes no reference on
 *   the device; deleting the bound one unbinds it; and the same parameter that
 *   carries a handle also carries a vertex format.
 * - **CopyRects**, which D3D9 replaced with something else entirely.
 *
 * The viewport is the one thing here that is not a version difference at all,
 * and it is spelled out in `SetViewport`.
 *
 * Drawing is optional. A device built with a backend hands every clear and
 * draw to `render.js`; one built without keeps modelling what the program can
 * observe, so that a headless build behaves and a pure-state test needs no GPU
 * double. Either way this file decides whether a call is legal, and only a
 * legal one reaches the renderer.
 */

import { rendererOf } from '../internal/renderer-of.js';
import { saysLost } from './kept-format.js';
import {
    D3DCLEAR, D3DCREATE, D3DDEVTYPE, D3DERR_DEVICELOST, D3DERR_DEVICENOTRESET,
    D3DERR_INVALIDCALL, D3DERR_NOTAVAILABLE, D3DERR_NOTFOUND, D3DFMT, D3DLIGHTTYPE,
    D3DPOOL, D3DFMT_VERTEXDATA, D3DPRESENTFLAG, D3DRTYPE, D3DSBT, D3DTS, D3DUSAGE,
    D3D_OK, FORMAT_INFO, blockAligned, isCompressed, isShaderHandle,
    surfaceBytes, surfacePitch,
    STAGE_COUNT,
} from './constants.js';
import { GAMMA_RAMP_ENTRIES } from './structs.js';
import { DEFAULT_RENDER_STATES, createDefaultRenderStates } from './renderstates.js';
import { DrawMarks } from './draw-marks.js';
import { createStageProcessing } from './stage-processing.js';
import { createDefaultStageStates } from './stagestates.js';
import { IDENTITY } from './matrix.js';
import { vertexCountOf } from './primitives.js';
import { copyLight, copyMaterial, createViewports, sameLight, sameMaterial, samePlane,
    writeLight, writeMaterial } from './state-values.js';
import {
    createIndexRanges, leavesFit, readsWrittenAlone,
    tellKnown, reportDynamicReads, reportProcessorReads,
} from './drawn.js';
import { DeviceBuffer } from './device-buffer.js';
import { BOUND } from '../seam/block.js';
import { applyBlock, captureBlock, emptyBlock, fillBlock } from './stateblock.js';
import { createOwedStates, settlingFirst } from './owed-states.js';
import { processStreams } from './process.js';
import { TEXTURES_BY_POOL } from '../internal/held-by.js';
import { createFilled } from '../internal/recorded.js';
import { E_OUTOFMEMORY, createRoom, makeWhole } from '../internal/room.js';
import { TargetPictures } from '../internal/target-pictures.js';
import { POSITION_MASK, decodeFvf } from '../webgpu/internal/vertexformat.js';
import {
    SURFACE_TYPE, copyRectsResult, createResult, imageSurfaceCreateResult,
    reportedBackBufferCount, targetPairResult, validatePresentParameters, validateStages,
} from './validity.js';
import {
    HeldBindings, chainBytes, createReferenceCount, createSurface,
    createTexture, createVideoMemory, createVolumeTexture, LevelsUpdate, rebound, VolumeUpdate,
    pixelsInto, writeFrontBuffer,
} from '../d3d9/resources.js';
import { volumeCreateResult, volumeLevelCount } from '../d3d9/validity.js';
import {
    DEVICE_STATE, DISPLAY_MODE_FORMATS, LIGHT_ENABLED, answerViewport, copyGammaRamp,
    createPalettes,
} from '../d3d9/device.js';
import { createAdditionalChain } from '../d3d9/swapchain.js';
import { fullTarget } from '../webgpu/internal/viewport.js';
import {
    constantsWithin, declaredShader, parseDeclaration, readableByFixedFunction, registerOf,
} from './declaration.js';
import { MAX_STREAMS, elementsOfFvf, fixedFunctionLayoutOf } from '../d3d9/declaration.js';
import {
    REGISTER, SHADER_KIND, ShaderFunction, createConstantFile, functionOf, readPassing,
} from '../d3d9/shader.js';
import { D3D8_COMMANDS, commandRefusals } from './commands.js';
import { copyFloats } from '../../../system/floats.js';
import { unsignedOf } from '../../../system/kept-numbers.js';

/** A clip plane never set. */
const NO_PLANE = new Float32Array(4);

export { DEVICE_STATE, LIGHT_ENABLED };

/**
 * @typedef {Object} DeviceCaps
 * @property {number} maxPointSize     Decides the POINTSIZE_MAX default.
 * @property {number} [videoMemory]  Bytes GetAvailableTextureMem reports: the card's
 *           memory as the graphics layer gives every API.
 * @property {boolean} [astcTextures]  Whether it keeps them as ASTC's, having no BC
 * @property {boolean} [compressedTextures]  Whether an upload keeps DXT blocks as BC
 *           on the GPU (true) or decodes them to `bgra8unorm` (false); every DXT
 *           format is creatable either way.
 * @property {boolean} depthTexture2d  Whether depth formats are usable as textures,
 * @property {boolean} depthCube       as cube maps,
 * @property {boolean} depthPlain      and as image surfaces.
 * @property {number} [maxVolumeExtent]  The longest axis a volume texture may have.
 * @property {number} [maxUserClipPlanes]  The user clip planes the renderer clips by.
 * @property {{ major: number, minor: number }} [vertexShaderVersion]
 *           The newest vertex shader a create accepts; 0.0 makes none.
 * @property {number} [maxVertexShaderConst]  The vertex shader's float constant registers.
 * @property {{ major: number, minor: number }} [pixelShaderVersion]
 *           The newest pixel shader a create accepts; 0.0 makes none.
 * @property {boolean} [fullscreenGamma]
 *     Whether a full-screen device's gamma ramp reaches the picture, which
 *     D3DCAPS2_FULLSCREENGAMMA claims. Decided by the display, not asked for.
 */

/** @type {DeviceCaps} */
const DEFAULT_CAPS = Object.freeze({
    maxVertexBlendMatrices: 4,
    maxVertexBlendMatrixIndex: 255,
    maxPointSize: 64.0,
    // A shadow map, as Direct3D 8 hardware made one: a depth texture drawn
    // into as the depth buffer and sampled as the comparison of a reference
    // with what it holds, in D16, D24X8 or D24S8. Not a cube map.
    depthTexture2d: true,
    compressedTextures: false,
    astcTextures: false,
    depthCube: false,
    depthPlain: false,
    maxVolumeExtent: 256,
    maxUserClipPlanes: 6,
    vertexShaderVersion: Object.freeze({ major: 1, minor: 1 }),
    maxVertexShaderConst: 256,
    pixelShaderVersion: Object.freeze({ major: 1, minor: 4 }),
});

/** Direct3D 8's pixel shader constant registers, c0 to c7. */
const PIXEL_CONSTANTS = 8;

/** The user clip planes the device keeps. */
const CLIP_PLANES = 32;

/**
 * @typedef {Object} VertexShader8
 *     What a vertex shader handle names.
 * @property {number} handle
 * @property {import('./declaration.js').Declaration8} declaration
 * @property {Uint32Array | null} tokens  The function as the program gave it, if any.
 * @property {import('../d3d9/shader.js').ShaderFacts | null} facts
 *           The function as the translator reads it, its inputs declared.
 * @property {import('../d3d9/declaration.js').FixedFunctionLayout | null} layout
 *           How the fixed-function stage reads the declaration, for a handle
 *           with no function.
 */

/**
 * @typedef {Object} PixelShader8
 *     What a pixel shader handle names.
 * @property {number} handle
 * @property {Uint32Array} tokens  The function as the program gave it.
 * @property {import('../d3d9/shader.js').ShaderVersion} version
 * @property {import('../d3d9/shader.js').ShaderFacts} facts
 */

/** A vertex shader's function as the translator reads it. @param {Uint32Array} tokens */
const readDeclared = tokens=>declaredShader(readPassing(tokens));

/**
 * Whether a function is a shader of this kind no newer than a version.
 *
 * @param {import('../d3d9/shader.js').ParsedShader} parsed
 * @param {string} kind  A SHADER_KIND.
 * @param {{ major: number, minor: number } | undefined} newest
 */
function withinVersion(parsed, kind, newest){
    const { major, minor } = parsed.version;
    const limit = newest ?? { major: 0, minor: 0 };
    return !parsed.error && parsed.version.kind === kind && major === 1
        && (major < limit.major || (major === limit.major && minor <= limit.minor));
}

/**
 * @typedef {import('../d3d9/device.js').Light} Light
 */

/**
 * @typedef {Object} Material
 * @property {{ r: number, g: number, b: number, a: number }} Diffuse
 * @property {{ r: number, g: number, b: number, a: number }} Ambient
 * @property {{ r: number, g: number, b: number, a: number }} Specular
 * @property {{ r: number, g: number, b: number, a: number }} Emissive
 * @property {number} Power
 */

/**
 * The material a fresh device has: white diffuse and ambient, no highlight and
 * no glow.
 *
 * Not all zeros, which is what an unseeded structure would be and what this
 * used to return. Geometry that never calls SetMaterial and carries no vertex
 * colour takes every term from here, so a black default lights it to black --
 * and the whole model disappears while every state a program can read back
 * still says what it expects. The ambient term costs nothing by default because
 * D3DRS_AMBIENT starts black; it matters the moment a program sets one.
 */
function defaultMaterial(){
    const white = ()=>({ r: 1, g: 1, b: 1, a: 1 });
    const black = ()=>({ r: 0, g: 0, b: 0, a: 0 });
    return { Diffuse: white(), Ambient: white(), Specular: black(), Emissive: black(), Power: 0 };
}

/**
 * What the device reports as texture memory.
 *
 * A program asking this is sizing a cache rather than allocating anything, and
 * what it does with a small answer is evict and reload -- so the number has to
 * describe what this device actually does with a texture, which is hold it.
 * Nothing here is ever discarded to make room: a texture's storage is the
 * guest's own memory, and the copy on the GPU lives as long as the texture
 * does. An answer that implies otherwise makes a program work to avoid a
 * pressure that does not exist.
 *
 * Two hundred and fifty-six megabytes: comfortably above what a program of this
 * era will try to keep resident, and far enough below a signed 32-bit boundary
 * that arithmetic on it cannot go negative in a caller that treats it as one.
 */
const AVAILABLE_TEXTURE_MEMORY = 256 << 20;

/** The render states a state block leaves alone, by their own declaration. */
const NOT_CAPTURED_BY_STATE_BLOCK = new Set(DEFAULT_RENDER_STATES
    .filter(entry=>entry.capturedByStateBlock === false)
    .map(entry=>entry.state));

/**
 * @typedef {Object} GammaRamp
 * @property {Uint16Array} red
 * @property {Uint16Array} green
 * @property {Uint16Array} blue
 */

/**
 * The ramp a display has before a program sets one, each entry standing for
 * itself. The scale is the eight-bit index widened to sixteen bits by 257, so
 * that the last entry is the largest value rather than one short of it.
 *
 * @returns {GammaRamp}
 */
function identityGammaRamp(){
    const channel = ()=>Uint16Array.from(
        { length: GAMMA_RAMP_ENTRIES }, (_, index)=>index * 257);
    return { red: channel(), green: channel(), blue: channel() };
}

/**
 * Whether a number names a transform: the view, the projection, one of the
 * eight texture matrices, or one of the 256 world matrices.
 *
 * @param {number} type
 */
function isTransformType(type){
    return type === D3DTS.VIEW || type === D3DTS.PROJECTION
        || (type >= D3DTS.TEXTURE0 && type <= D3DTS.TEXTURE7)
        || (type >= D3DTS.WORLD && type <= D3DTS.WORLD_LAST);
}

/**
 * @typedef {DeviceServices & { storage: ReturnType<typeof createRoom> }} HeldServices
 *     `storage`: where what a root's devices make keeps its bytes.
 */

/**
 * @typedef {Object} DeviceServices
 *     What a device that draws needs from outside itself. Absent, the device
 *     is the pure state model.
 * @property {() => void} [gone]  told as the object that makes devices is let go of for
 *     good, by the program and by every device of it
 * @property {any} [backend]         The rendering backend.
 * @property {typeof import('./render.js').createRenderer} [direct3dRenderer]
 *     What draws through the backend, required with one: a device whose drawing is another's
 *     has neither.
 * @property {import('../../../system/port.js').Port} [guest]
 *     The program's memory: what a draw reads and a lock of a render target
 *     brings the drawn pixels into.
 * @property {(address: number, length: number) => (import('../webgpu/internal/changed.js').Watch | null)} [watchWrites]
 *     Which pages of a range were written since a look: what a dynamic buffer
 *     uploads, compared against nothing. Absent where nothing can say.
 *     The same bytes without the copy, for a reader done with them at once.
 * @property {(address: number, length: number) => number | null} [lastWrite]
 *     The number of the last write to a range's pages, another after any.
 * @property {import('./drawn.js').IndexReads} [indexReads]  Counted into.
 * @property {(address: number, length: number, into?: Uint8Array, at?: number) => Uint8Array}
 *     [readHanded]  what of a range is, zeros between
 * @property {Set<(address: number, length: number) => void>} [takers]
 *     Who takes up now what lies in a range that could not be lent.
 * @property {(base: number, length: number) => number} [handed]
 *     How much of a range is there to be read (`remote/in-place.js`, `HANDED`).
 * @property {(base: number, length: number) => void} [tookIn]
 *     Told the range of the program's memory the renderer has copied and reads no more
 *     during this call (`remote/in-place.js`).
 * @property {(descriptor: any)=>any} [createSampler]
 * @property {(bytes: number, cleared?: boolean)=>number} [allocate]
 *     Guest memory for a resource's bytes. A lock hands the program an address
 *     it writes through and the unlock reads those bytes back, so it has to be
 *     memory the guest can reach. Absent, addresses are invented -- which works
 *     exactly until something reads one. Cleared unless `cleared` is false,
 *     for bytes nobody reads before they are written (`storageFor`).
 * @property {(address: number)=>void} [free]
 *     Gives that memory back when the last reference to a resource goes.
 *     Absent, storage is held for the life of the process -- which the program
 *     reads back as memory disappearing, and answers by evicting its own
 *     assets and loading them again.
 * @property {boolean} [dumpDraws]
 *     Ask the renderer for a per-draw account of the last frame. Off by
 *     default: it costs a transform of every vertex of every draw.
 * @property {number} [dumpEvery]  The same for every this-many-th frame.
 * @property {{ dumpFrames: number }} [liveDump]
 *     Set on a running program to have its next frames with draws written
 *     down as `dumpDraws` writes them; counts down as they are.
 * @property {number} [maxDraws]
 *     Cut every frame short after this many draws. Negative keeps all of them.
 * @property {(api: string, detail: string, severity?: 'loss')=>void} [divergence]
 *     Where "this call succeeded and did not do all of what it promises" goes.
 * @property {boolean} [keepsFloat32]  Whether the GPU keeps 32-bit floats whole, where the
 *     renderer is another's: else its `backend` says.
 * @property {string} [skipTexture]
 *     Drop every draw that samples the texture with this dump id.
 * @property {string} [probeTexture]
 *     Copy the target out after each dumped draw that samples this texture.
 * @property {boolean} [fog]
 *     Whether fog is applied at all. Off, every draw renders as if the
 *     program had never enabled it: a frame that clears up with it was fog.
 * @property {import('../internal/texel-store.js').TexelCache | null} [texelCache]  The
 *     renderer's (`createRenderer`).
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held} [holds]
 *     The renderer's (`createRenderer`).
 * @property {(name: string) => import('../../cache/scratch.js').Scratch} [scratches]  The
 *     renderer's (`createRenderer`).
 * @property {boolean} [nanProbe]
 * @property {boolean} [keepConstantBlocks]  The renderer's (`createRenderer`).
 * @property {boolean} [keepSampled]  The renderer's, as well.
 * @property {boolean} [keepStates]  The renderer's, as well.
 * @property {boolean} [verifyDynamic]  The renderer's (`createRenderer`).
 * @property {'legacy' | 'current'} [driverRules]  The renderer's (`createRenderer`).
 * @property {boolean} [rectangleBump]  The renderer's (`createRenderer`).
 * @property {boolean} [mips]
 *     Whether textures are sampled below their top level. Off, every sample
 *     comes from the top level, so a frame that changes with it was mips.
 * @property {(watcher: () => void) => () => void} [onDeviceLost]
 *     Calls the watcher once the GPU underneath is gone for good, at once if it
 *     already is; returns how to stop watching. Absent, the GPU never goes.
 * @property {import('../webgpu/internal/presenter.js').DisplayGamma} [gamma]
 *     Where a full-screen device's gamma ramp reaches the picture. Absent, a
 *     ramp is kept and read back only.
 * @property {() => void} [occlusionCounted]
 *     Told whenever an occlusion count has come back from the GPU: where the
 *     program is told counts across a thread, so they can go to it unasked.
 * @property {import('../webgpu/internal/latency.js').FrameBound} [frames]
 *     Told of every frame a present queues; what it answers is what the
 *     present waits on before it answers the program. Absent, a present never
 *     waits.
 * @property {(address: number, length: number) => void} [drawReads]  what the processor of a
 *     device that draws elsewhere reads to make a draw (`drawn.js` reportProcessorReads)
 * @property {(buffer: any, at: number) => { low: number, high: number } | null} [sentFrom]
 *     the bytes of a dynamic buffer around one that `drawsFrom` or an unlock told of since they
 *     were written
 * @property {(words: number) => import('../remote/ring-walk.js').WalkRoom} [walkRoom]
 * @property {(buffer: any, from: number, to: number) => boolean | void} [drawsFrom]
 *     Told the bytes of each dynamic buffer a draw reads (`drawn.js`), by a
 *     device that records for one drawing elsewhere, which has to be sent
 *     what the program wrote there after the unlock.
 * @property {(texture: any, base: number) => void} [redirtied]  `TextureOptions`'
 * @property {(address: number, length: number, buffer: any) => void} [leftStorage]
 *     Told of a storage a buffer moved off (`storages.js`), by a device that
 *     records for one drawing elsewhere: what was lent of it is claimed before
 *     the program may write there again.
 * @property {boolean} [renderedElsewhere]  the device records for one that draws in
 *     another thread, which makes the GPU's copies there
 */

/**
 * @typedef {Object} Viewport
 * @property {number} X
 * @property {number} Y
 * @property {number} Width
 * @property {number} Height
 * @property {number} MinZ
 * @property {number} MaxZ
 * @property {number} [MinZWord]  MinZ's bits as the program gave them, for SetViewport
 * @property {number} [MaxZWord]
 */

/**
 * What a light holds before anything has been written into it -- which is not
 * what an unwritten light reads back as. There is no such thing: reading a
 * light index that was never written fails. This is the record enabling one
 * brings into existence.
 *
 * @returns {Light}
 */
/**
 * How many levels a texture has when a program asks for zero: every one down
 * to a single texel, which is what zero means and what the program then locks.
 *
 * @param {number} width @param {number} height
 */
function fullChainOf(width, height){
    return Math.floor(Math.log2(Math.max(width, height, 1))) + 1;
}

function defaultLight(){
    return {
        Type: D3DLIGHTTYPE.DIRECTIONAL,
        Diffuse: { r: 1.0, g: 1.0, b: 1.0, a: 0.0 },
        Specular: { r: 0.0, g: 0.0, b: 0.0, a: 0.0 },
        Ambient: { r: 0.0, g: 0.0, b: 0.0, a: 0.0 },
        Position: { x: 0.0, y: 0.0, z: 0.0 },
        Direction: { x: 0.0, y: 0.0, z: 1.0 },
        Range: 0.0,
        Falloff: 0.0,
        Attenuation0: 0.0,
        Attenuation1: 0.0,
        Attenuation2: 0.0,
        Theta: 0.0,
        Phi: 0.0,
    };
}

/**
 * @param {import('./validity.js').PresentParameters} parameters
 * @returns {import('./validity.js').PresentParameters}
 */
function normalisePresentParameters(parameters){

    return {
        swapEffect: parameters.swapEffect,
        backBufferCount: reportedBackBufferCount(parameters),
        windowed: parameters.windowed ?? true,
        backBufferWidth: parameters.backBufferWidth || 640,
        backBufferHeight: parameters.backBufferHeight || 480,
        backBufferFormat: parameters.backBufferFormat ?? D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: parameters.enableAutoDepthStencil ?? false,
        autoDepthStencilFormat: parameters.autoDepthStencilFormat ?? D3DFMT.D24S8,
        // Rebuilt field by field, so anything left out here is dropped however
        // faithfully it was read in. The flags decide what the swap chain will
        // allow at all, which is not a detail to lose in transit.
        flags: parameters.flags ?? 0,
    };
}

/**
 * What a device writes back into the presentation parameters it was handed.
 *
 * Only the back buffer count. A zero width or height is a request for the
 * client area's size and is left as the zero the caller wrote, which is where
 * D3D9 differs: it reports the size it resolved. A program that reads the
 * width back after creating a device gets nothing useful in this version.
 *
 * @param {import('./validity.js').PresentParameters} parameters
 */
function reportPresentParameters(parameters){
    parameters.backBufferCount = reportedBackBufferCount(parameters);
}

/** The display format a question names when none is given. @type {number} */
const D3D8_DEFAULT_ADAPTER = D3DFMT.X8R8G8B8;

/** The formats a Direct3D 8 display can be in. @type {ReadonlySet<number>} */
const D3D8_DISPLAY_FORMATS = new Set(/** @type {number[]} */ ([D3DFMT.R5G6B5, D3DFMT.X1R5G5B5,
    D3DFMT.X8R8G8B8]));

/**
 * Whether a buffer can be made with this usage in this pool: none is a render
 * target or a depth-stencil, and none lives in the scratch pool (Wine's d3d8
 * test_resource_access).
 *
 * @param {number} usage @param {number} pool
 */
const bufferTakes = (usage, pool)=>pool !== D3DPOOL.SCRATCH
    && (usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) === 0;

/**
 * The object a program gets from Direct3DCreate8. It exists here for one
 * reason: device creation can fail on its parameters, and the caller has to be
 * able to see that failure without already holding a device.
 *
 * @param {Partial<DeviceCaps> & DeviceServices} [options]
 */
export function createDirect3D8(options = {}){
    const {
        backend, direct3dRenderer, guest, createSampler, allocate: guestMemory,
        free: giveBack, dumpDraws, dumpEvery, liveDump, maxDraws, divergence, keepsFloat32,
        skipTexture,
        probeTexture, fog, mips, nanProbe, driverRules, onDeviceLost, gamma, frames, drawsFrom,
        sentFrom, walkRoom, drawReads, occlusionCounted, leftStorage, redirtied,
        rectangleBump, renderedElsewhere, watchWrites, lastWrite, indexReads, tookIn, handed,
        readHanded, takers,
        verifyDynamic, keepConstantBlocks, keepSampled, keepStates, texelCache,
        scratches, holds,
        gone, ...caps
    } = options;
    /** @type {DeviceCaps} */
    const resolved = { ...DEFAULT_CAPS, ...caps, fullscreenGamma: gamma?.applies() === true };
    /** @type {HeldServices} */
    const services = {
        backend, direct3dRenderer, guest, createSampler, allocate: guestMemory,
        free: giveBack, dumpDraws, dumpEvery, liveDump, maxDraws, divergence, keepsFloat32,
        skipTexture,
        probeTexture, fog, mips, nanProbe, driverRules, onDeviceLost, gamma, frames, drawsFrom,
        sentFrom, walkRoom, drawReads, occlusionCounted, leftStorage, redirtied,
        rectangleBump, renderedElsewhere, watchWrites, lastWrite, indexReads, tookIn, handed,
        readHanded, takers,
        verifyDynamic, keepConstantBlocks, keepSampled, keepStates, texelCache,
        scratches, holds,
        storage: createRoom({ allocate: guestMemory, free: giveBack,
            lost: detail=>divergence?.('Direct3D 8', detail, 'loss') }),
    };
    if (backend && !guest)
    {
        throw new Error('graphics/d3d8: a device that draws needs the guest\'s memory as well as a'
            + ' backend');
    }
    const count = createReferenceCount({ onLastRef: ()=>gone?.() });
    /** The device made last, whose figures a live view reads (`figures.js`). @type {any} */
    let made = null;
    const filled = createFilled();
    const root = {
        /** The sending of a recording that held its fill, once (`internal/recorded.js`). */
        filled: filled.take,
        /** @returns {import('../figures.js').FrameFigures | null} */
        figures: ()=>made?.figures() ?? null,
        caps: resolved,
        // Kept where the guest counts it, as a device's.
        counter: count,
        get refCount(){
            return count.value;
        },
        get destroyed(){
            return count.destroyed;
        },
        addRef: ()=>count.addRef(),
        release: ()=>count.release(),

        /**
         * Whether a resource of this kind could be made in this format.
         *
         * Answered by the table the creates themselves consult rather than by a
         * list of its own, so that a program told yes here is told yes there.
         * A kind of resource this build does not make in a format -- a buffer
         * -- is not available in any.
         *
         * @param {number} usage
         * @param {number} resourceType  D3DRTYPE
         * @param {number} format
         * @param {number} [adapterFormat]  The display format asked about.
         * @returns {number} D3D_OK, D3DERR_NOTAVAILABLE, or D3DERR_INVALIDCALL for
         *     no adapter format at all
         */
        CheckDeviceFormat(usage, resourceType, format, adapterFormat = D3D8_DEFAULT_ADAPTER){
            // Asked against no display format, the question is not one
            // (Wine's d3d8 test_check_device_format).
            if (adapterFormat === D3DFMT.UNKNOWN)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!D3D8_DISPLAY_FORMATS.has(adapterFormat))
            {
                return D3DERR_NOTAVAILABLE;
            }
            // A buffer has no format to ask about: the question is not one.
            if (resourceType === D3DRTYPE.VERTEXBUFFER || resourceType === D3DRTYPE.INDEXBUFFER)
            {
                return D3DERR_INVALIDCALL;
            }
            if (resourceType === D3DRTYPE.VOLUMETEXTURE)
            {
                return volumeCreateResult({
                    width: 1, height: 1, depth: 1, levels: 1, usage, format,
                    pool: D3DPOOL.DEFAULT, maxExtent: 1,
                }) === D3D_OK ? D3D_OK : D3DERR_NOTAVAILABLE;
            }
            const surfaceType = resourceType === D3DRTYPE.TEXTURE
                ? SURFACE_TYPE.TEXTURE_2D
                : resourceType === D3DRTYPE.CUBETEXTURE
                    ? SURFACE_TYPE.CUBE
                    : surfaceTypeOfUsage(resourceType, usage);
            if (!surfaceType)
            {
                return D3DERR_NOTAVAILABLE;
            }
            return createResult(surfaceType, format, D3DPOOL.DEFAULT, usage, resolved) === D3D_OK
                ? D3D_OK
                : D3DERR_NOTAVAILABLE;
        },

        /**
         * @param {number} adapterFormat
         * @param {number} backBufferFormat
         * @returns {number}
         */
        CheckDeviceType(adapterFormat, backBufferFormat, windowed = true){
            // One of the three display formats, with modes in it full screen,
            // and a back buffer of it or its alpha twin: Direct3D 8 converts
            // none when it presents, windowed or not (Wine's d3d8
            // test_display_formats).
            // D3DFMT_UNKNOWN is no back buffer here, windowed or not.
            const back = backBufferFormat;
            const twin = { [D3DFMT.X8R8G8B8]: D3DFMT.A8R8G8B8,
                [D3DFMT.X1R5G5B5]: D3DFMT.A1R5G5B5 }[adapterFormat];
            return D3D8_DISPLAY_FORMATS.has(adapterFormat)
                && (windowed || DISPLAY_MODE_FORMATS.has(adapterFormat))
                && (back === adapterFormat || back === twin)
                ? D3D_OK
                : D3DERR_NOTAVAILABLE;
        },

        /**
         * One sample per pixel and no other count. This build renders no
         * multisampled target, so every other type is unavailable -- which is
         * the answer that keeps a program from asking for one.
         *
         * @param {number} multiSampleType
         */
        CheckDeviceMultiSampleType(multiSampleType){
            return multiSampleType === 0 ? D3D_OK : D3DERR_NOTAVAILABLE;
        },

        /**
         * @param {number} renderTargetFormat
         * @param {number} depthStencilFormat
         */
        CheckDepthStencilMatch(renderTargetFormat, depthStencilFormat){
            return isColourFormat(renderTargetFormat) && isDepthFormat(depthStencilFormat)
                ? D3D_OK
                : D3DERR_NOTAVAILABLE;
        },

        /**
         * @param {import('./validity.js').PresentParameters} parameters
         *        Written back through, the way the guest passes a pointer.
         * @param {{ device?: ReturnType<typeof createDeviceObject> }} out
         * @param {number} [behaviourFlags]
         * @param {Partial<CreationParameters>} [creation]
         *        What the call was made with, kept so the device can answer with
         *        it rather than with a description of itself.
         * @returns {number}
         */
        CreateDevice(parameters, out, behaviourFlags = 0, creation = {}){
            const hr = validatePresentParameters(parameters);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            out.device = made = createDeviceObject(
                normalisePresentParameters(parameters), resolved, behaviourFlags, services, {
                    direct3D: root,
                    AdapterOrdinal: creation.AdapterOrdinal ?? 0,
                    DeviceType: creation.DeviceType ?? D3DDEVTYPE.HAL,
                    hFocusWindow: creation.hFocusWindow ?? 0,
                    BehaviorFlags: behaviourFlags,
                    filled: filled.leave,
                });
            // A device holds a reference on the object that made it, which it
            // gives back when it goes: a program may release that object at
            // once and still reach it through GetDirect3D (Wine's d3d8 and
            // d3d9 test_refcount).
            root.addRef();
            reportPresentParameters(parameters);
            return D3D_OK;
        },
    };
    makeWhole(services.storage, root, ['CreateDevice']);
    return root;
}

/**
 * @typedef {Object} CreationParameters
 * @property {number} AdapterOrdinal
 * @property {number} DeviceType
 * @property {number} hFocusWindow
 * @property {number} BehaviorFlags
 */

/**
 * @typedef {CreationParameters & { direct3D: any,
 *     filled?: (sent: Promise<void>) => void }} DeviceIdentity
 *     Everything about a device that came from the call that made it, including
 *     the object it was made through.
 */

/** @typedef {import('./stateblock.js').StateBlock} StateBlock */

/**
 * @typedef {Object} SurfaceMove
 *     One rectangle of one copy, as addresses in the guest's own memory.
 * @property {number} from
 * @property {number} to
 * @property {number} rowBytes
 * @property {number} rows
 * @property {number} fromPitch
 * @property {number} toPitch
 */

/**
 * @param {import('./validity.js').PresentParameters} parameters
 * @param {DeviceCaps} caps
 * @param {number} behaviourFlags
 * @param {HeldServices} services
 * @param {DeviceIdentity} [identity]
 */
function createDeviceObject(parameters, caps, behaviourFlags, services, identity){
    const sayLost = saysLost(services);
    /** @param {Parameters<typeof createSurface>[0]} spec */
    const surfaceOf = spec=>{
        sayLost(spec.format, spec.pool ?? D3DPOOL.DEFAULT);
        return createSurface(spec);
    };
    /** @param {Parameters<typeof createTexture>[0]} spec */
    const textureOf = spec=>{
        sayLost(spec.format, spec.pool);
        return createTexture(spec);
    };
    /** Formats already reported, so a refusal in a loop says it once. */
    const refusedFormats = new Set();
    /** Divergences already reported, by what makes each one of a kind. */
    const reported = new Set();
    /** @param {string} key @param {string} detail */
    const reportOnce = (key, detail)=>{
        if (!services.divergence || reported.has(key))
        {
            return;
        }
        reported.add(key);
        services.divergence('Direct3D 8', detail);
    };

    /**
     * A refusal a program can act on, but only if it is told which format was
     * refused. Saying nothing is how an unsupported format costs a run its art
     * with no trace anywhere: the program takes a slower path of its own, and
     * everything after that looks merely slow rather than wrong.
     *
     * @param {number} format D3DFMT
     * @param {number} [pool]  D3DPOOL, where the refusal came from the pool x usage table.
     * @param {number} [usage] D3DUSAGE bits.
     */
    const reportRefusedFormat = (format, pool, usage)=>{
        if (!services.divergence || refusedFormats.has(format))
        {
            return;
        }
        refusedFormats.add(format);
        const name = Object.entries(D3DFMT).find(entry=>entry[1] === format);
        services.divergence('Direct3D 8',
            `a texture in format ${name ? name[0] : format} was refused: this device`
            + ' does not offer it, and a program with no other copy of the art will'
            + ' either convert it itself or go without'
            + (pool === undefined ? '' : ` (pool ${pool}, usage 0x${(usage ?? 0).toString(16)})`));
    };

    let presentParameters = parameters;
    /** @type {string} */
    let deviceState = DEVICE_STATE.OK;
    let inScene = false;
    // Where what the program makes keeps its bytes: a lock hands their address out, and the
    // unlock reads them back.
    const { storage } = services;
    const { allocate, free } = storage;
    const softwareVertexProcessing =
        (behaviourFlags & D3DCREATE.SOFTWARE_VERTEXPROCESSING) !== 0;

    /** @type {Map<number, number>} */
    let renderStates = defaultStates();

    /** @type {Map<number, { light: Light, enabled: boolean }>} */
    let lights = new Map();
    // Raised whenever the lights change, so a reader that keeps a sorted list
    // of the enabled ones knows when it is stale, without building it per draw.
    let lightsVersion = 0;
    /** What of the state changed, raised by the setters where a value differs. */
    const marks = new DrawMarks();

    /** By stage, each made on first touch. @type {Map<number, number>[]} */
    const stageStates = [];
    /** @type {Map<number, Float32Array>} D3DTS -> the matrix; absent means identity */
    let transforms = new Map();
    /** @type {Material} */
    let material = defaultMaterial();
    /** Raised whenever the material changes: it is written over, never replaced. */
    let materialVersion = 0;
    const viewportOf = createViewports();
    const volumeUpdate = new VolumeUpdate();
    const levelsUpdate = new LevelsUpdate();

    /** @type {Map<number, { index: number, buffer: any, stride: number }>} */
    const streams = new Map();
    /** Every stream's record in the order made, as a draw hands them on (`drawn.js`). */
    /** @type {{ index: number, buffer: any, stride: number }[]} */
    const streamRecords = [];
    /** Each held while a stage binds it. @type {HeldBindings} */
    const textures = new HeldBindings();
    /** @type {any} */
    let indices = null;
    /** How often a binding moved that no table of them counts (`ringState`). */
    let bindingMoves = 0;
    let baseVertexIndex = 0;

    /**
     * Live shader handles, keyed by the DWORD the program holds. Two maps
     * rather than one: the two entry points have separate number spaces, so
     * deleting a pixel shader with a vertex shader's handle has to fail.
     *
     * @type {Map<number, VertexShader8>}
     */
    const vertexShaders = new Map();
    /** @type {Map<number, PixelShader8>} */
    const pixelShaders = new Map();
    /**
     * The elements a vertex format spells, for a pixel shader drawn over the
     * fixed-function vertex stage: made once a format.
     *
     * @type {Map<number, readonly import('../d3d9/declaration.js').VertexElement[] | null>}
     */
    const formatElements = new Map();
    let nextShaderHandle = 1;
    let boundVertexShader = 0;
    let boundPixelShader = 0;
    // This version has float constants only; the integer and boolean files
    // are there because the translator's constant blocks carry all three.
    const vertexConstants = createConstantFile(
        { floats: caps.maxVertexShaderConst ?? 256, ints: 16, bools: 16 });
    const pixelConstants = createConstantFile({ floats: PIXEL_CONSTANTS, ints: 16, bools: 16 });

    /** @type {Map<number, Float32Array>} index -> the four coefficients */
    let clipPlanes = new Map();

    /**
     * The two clip words a program reads back. Nothing here computes them --
     * this device transforms on the GPU and never reports which planes a vertex
     * fell outside of -- so what comes back is what went in.
     */
    let clipStatus = { ClipUnion: 0, ClipIntersection: 0 };

    /** @type {GammaRamp} */
    let gammaRamp = identityGammaRamp();
    /** Whether the program set a ramp, and whether the display shows it now. */
    let gammaSet = false;
    let gammaShown = false;
    /**
     * Puts the device's ramp on the display, or takes it back. A full-screen
     * device's ramp is the display's (D3DCAPS2_FULLSCREENGAMMA); a windowed
     * one's is kept and read back and changes nothing on the screen, and a
     * device that goes gives the display back the ramp it had before.
     *
     * @param {boolean} [going]
     */
    const showGamma = (going = false)=>{
        const shown = caps.fullscreenGamma === true && gammaSet && !going
            && !presentParameters.windowed;
        if (shown)
        {
            services.gamma?.set(device, gammaRamp);
        }
        else if (gammaShown)
        {
            services.gamma?.set(device, null);
        }
        gammaShown = shown;
    };
    /**
     * The cursor the program asked the device to draw over its frames: the
     * surface it gave and where the hot spot is in it, and whether it is to
     * be shown. Nothing here draws it; whoever shows the presented frame
     * is told and shows it the way its own screen can.
     *
     * @type {{ hotSpot: { x: number, y: number }, surface: any, shown: boolean }}
     */
    let cursor = { hotSpot: { x: 0, y: 0 }, surface: null, shown: false };

    /** @type {Map<number, StateBlock>} */
    const stateBlocks = new Map();
    /** @param {(token: number, draws: boolean) => void} visit */
    const visitStateBlocks = visit=>{
        if (!stateBlocks.size)
        {
            return;
        }
        for (const [token, block] of stateBlocks)
        {
            visit(token, block.vertexShader !== undefined || block.streams.size > 0
                || block.indices !== undefined);
        }
    };
    const acceptedShaders = [(/** @type {number} */ handle)=>vertexShaders.has(handle),
        (/** @type {number} */ handle)=>pixelShaders.has(handle)];
    /** @type {StateBlock | null} The block being recorded, if one is. */
    let recording = null;
    // How many times a program set a matrix it had already set. A large share
    // says the saving is worth chasing further -- into a stub the guest can run
    // without leaving the machine at all, which is the only way the crossing
    // itself goes away too.
    let redundantTransforms = 0;
    /**
     * What `stageProcessing` last answered, and the bindings it answered for.
     * A shader object is made once and never changed, so the same objects
     * bound the same way are the same answer.
     *
     * @type {{ vertexShader: number, pixelShader: number, shader: unknown, pixel: unknown,
     *     known: boolean }}
     */
    const heldProcessing = { vertexShader: 0, pixelShader: 0, shader: null, pixel: null,
        known: false };
    const stages = createStageProcessing(vertexConstants, pixelConstants);
    let nextStateBlock = 1;

    // Whoever lets the last reference go -- the program, or a resource or
    // state block that held the device -- the device's teardown runs
    // (Wine's test_refcount: the last state block destroys it).
    const count = createReferenceCount({ onLastRef: ()=>{
        teardown();
        // What the seam keeps for it, given back: a function it set (`device-memory.itest.js`).
        /** @type {any} */ (device).whenGone?.();
    } });

    /**
     * The vertices each range of an index buffer named, while none of its pages is written:
     * an indexed draw from a dynamic buffer reads them to send only those (`drawn.js`).
     */
    const indexRanges = services.drawsFrom ? createIndexRanges(services.lastWrite,
        services.indexReads) : null;
    /** What an indexed draw hands `drawn.js`, its base filled in for each; none without memory. */
    /** @type {import('./drawn.js').IndexedRead | undefined} */
    const indexedRead = services.guest
        ? { guest: services.guest, base: 0, ranges: indexRanges } : undefined;
    const renderer = services.backend
        ? rendererOf(services)({
            backend: services.backend,
            guest: /** @type {import('../../../system/port.js').Port} */ (services.guest),
            watchWrites: services.watchWrites,
            tookIn: services.tookIn,
            handed: services.handed,
            readHanded: services.readHanded,
            takers: services.takers,
            textureStorage: ()=>videoMemory.textures(),
            createSampler: services.createSampler ?? null,
            dumpDraws: services.dumpDraws === true,
            dumpEvery: services.dumpEvery,
            liveDump: services.liveDump,
            maxDraws: services.maxDraws,
            divergence: services.divergence,
            skipTexture: services.skipTexture ?? null,
            probeTexture: services.probeTexture ?? null,
            fog: services.fog,
            texelCache: services.texelCache ?? null,
            scratches: services.scratches,
            holds: services.holds,
            mips: services.mips,
            nanProbe: services.nanProbe === true,
            verifyDynamic: services.verifyDynamic === true,
            keepConstantBlocks: services.keepConstantBlocks,
            keepSampled: services.keepSampled,
            keepStates: services.keepStates,
            driverRules: services.driverRules,
            rectangleBump: services.rectangleBump,
            occlusionCounted: services.occlusionCounted,
            frames: services.frames,
            filled: identity?.filled,
            compressedTextures: caps.compressedTextures,
            astcTextures: caps.astcTextures,
        })
        : null;
    // Made before the device's surfaces, which may find no room.
    storage.ifRefused(()=>renderer?.dispose?.());

    /**
     * Render targets read back off the GPU for a lock, the back buffers apart,
     * and the milliseconds the lock waited for each: a program that reads its
     * back buffer every frame waits on the GPU every frame.
     */
    const readBacks = { backBuffer: 0, backBufferMs: 0, other: 0, otherMs: 0 };

    const pictures = new TargetPictures();
    /** @param {any} surface */
    const drew = surface=>pictures.drew(surface);

    /**
     * How a lockable render target reaches its pixels: read back off the GPU
     * before the lock, uploaded after the unlock. Absent when the renderer
     * cannot do either, and the lock then says so as a divergence.
     *
     * @returns {import('../d3d9/resources.js').TargetPixels | undefined}
     */
    const targetPixels = ()=>{
        const { guest } = services;
        const asked = (/** @type {any} */ surface)=>pictures.asked(surface);
        if (services.renderedElsewhere === true)
        {
            // The played device reads it back where `asked` says so.
            return { readBack: surface=>pictures.bring(surface, ()=>null), asked,
                lost: surface=>pictures.lost(surface), written(){} };
        }
        if (!renderer?.readSurface || !guest)
        {
            return undefined;
        }
        return {
            asked,
            lost: surface=>pictures.lost(surface),
            readBack: surface=>pictures.bring(surface, ()=>{
                const at = performance.now();
                const back = backBuffers.includes(surface);
                readBacks[back ? 'backBuffer' : 'other']++;
                return pixelsInto(renderer, surface, surface, guest).then(()=>{
                    readBacks[back ? 'backBufferMs' : 'otherMs'] += performance.now() - at;
                });
            }),
            written: surface=>renderer.markDirty(surface),
        };
    };

    /**
     * What stops a Reset. A default-pool resource the program still holds, or
     * a reference it still holds on one of the device's own surfaces -- either
     * one means storage the device cannot rebuild yet.
     */
    let liveDefaultPoolResources = 0;
    let liveImplicitReferences = 0;

    function defaultStates(){
        return createDefaultRenderStates({
            enableAutoDepthStencil: presentParameters.enableAutoDepthStencil === true,
            maxPointSize: caps.maxPointSize,
            softwareVertexProcessing,
        });
    }

    /**
     * Where a resource of this usage keeps its bytes. A render target the
     * program cannot lock, drawn by the graphics worker, is left as the heap
     * had it, as the Direct3D 9 device's is: what a target holds before it is
     * drawn into is undefined, and its pixels live on the worker's GPU, whose
     * texture starts out as zeroes.
     *
     * @param {number} usage @param {number} pool @param {boolean} [lockable]
     * @returns {(bytes: number) => number}
     */
    const storageFor = (usage, pool, lockable = false)=>{
        if ((usage & D3DUSAGE.RENDERTARGET) === 0)
        {
            return TEXTURE_STORAGE[pool] ?? TEXTURE_STORAGE[0];
        }
        return !lockable && services.renderedElsewhere === true
            ? unread : cleared;
    };
    const TEXTURE_STORAGE = TEXTURES_BY_POOL.map(kind=>(/** @type {number} */ bytes)=>
        allocate(bytes, true, kind));
    /** @param {number} bytes */
    const cleared = bytes=>allocate(bytes, true, 'target');
    /** @param {number} bytes */
    const unread = bytes=>allocate(bytes, false, 'target');

    const videoMemory = createVideoMemory(caps.videoMemory ?? AVAILABLE_TEXTURE_MEMORY);

    /**
     * A resource the program owns: it took a reference on the device, and
     * while it lives in the default pool it also blocks a Reset.
     *
     * @param {number} pool
     * @param {() => void} [onGone]  What the resource gives back when its last
     *     reference goes, before the device's is released.
     */
    const explicitCount = (pool, onGone = ()=>{}, bytes = 0)=>{
        refers(pool, 1);
        videoMemory.counts(pool, bytes);
        return createReferenceCount({
            onFirstRef: ()=>refers(pool, 1),
            onZero: ()=>refers(pool, -1),
            onLastRef: ()=>{
                videoMemory.counts(pool, -bytes);
                onGone();
            },
        });
    };
    /**
     * The program's first reference to a resource, or its last gone. The reference on the device
     * and the hold on a Reset follow the program's count: one the device keeps bound past the
     * program's last Release holds neither, or a target bound at a count of zero would keep its
     * device for ever.
     *
     * @param {number} pool @param {1 | -1} by
     */
    const refers = (pool, by)=>{
        by > 0 ? count.addRef() : count.release();
        liveDefaultPoolResources += pool === D3DPOOL.DEFAULT ? by : 0;
    };
    /** A texture's, its bytes counted by pool. @param {number} pool @param {number} usage @param {number} bytes */
    const textureCount = (pool, usage, bytes)=>explicitCount(pool,
        videoMemory.takeTexture(pool, usage, bytes), bytes);

    /**
     * A surface made on its own, not a level of anything: its storage goes
     * back once the program's last reference does, as a texture's does, or
     * every render target a program makes and releases stays taken until the
     * heap is gone.
     *
     * @param {any} surface
     */
    const retireSurface = surface=>{
        free(surface.base);
        renderer?.retire(surface);
    };

    /** A resource the device owns: its first reference is one on the device. */
    const implicitCount = ()=>createReferenceCount({
        implicit: true,
        onFirstRef: ()=>{
            count.addRef();
            liveImplicitReferences++;
        },
        onLastRef: ()=>{
            count.release();
            liveImplicitReferences--;
        },
    });

    /**
     * A bound resource handed back with the reference the call owes. One the
     * program released to nothing while it stayed bound is gone here, where
     * Windows keeps it until it is unbound; it is answered as nothing, and
     * said once, rather than ending the run on a reference it cannot take.
     *
     * @param {any} resource @param {string} what  The getter, for the report.
     * @returns {any}
     */
    const handOut = (resource, what)=>{
        if (!resource)
        {
            return null;
        }
        if (resource.refCount === 0 && resource.destroyed !== false)
        {
            reportOnce(`released-while-bound:${what}`, `${what} answers NULL for a resource `
                + 'released to nothing while bound, which Windows keeps until it is unbound');
            return null;
        }
        resource.addRef();
        return resource;
    };

    /** @type {any[]} */
    let backBuffers = [];
    /** @type {any} */
    let autoDepthStencil = null;
    /** @type {any} */
    let renderTarget = null;
    /** @type {any} */
    let depthStencil = null;
    /** @type {import('../webgpu/contract.js').ViewportState} */
    let viewport;

    /**
     * The implicit resources the presentation wanted name: made at creation and at every
     * Reset, which is why the automatic depth stencil can appear and disappear across one.
     *
     * @param {import('./validity.js').PresentParameters} wanted
     */
    const makeImplicitResources = wanted=>{
        const width = wanted.backBufferWidth ?? 640;
        const height = wanted.backBufferHeight ?? 480;
        const buffers = [];
        for (let index = 0; index < (wanted.backBufferCount ?? 1); index++)
        {
            buffers.push(surfaceOf({
                type: SURFACE_TYPE.RENDER_TARGET,
                width,
                height,
                format: wanted.backBufferFormat ?? D3DFMT.X8R8G8B8,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.RENDERTARGET,
                // A back buffer is lockable exactly when the program asked for
                // one, and a program that asked reads it back every frame. The
                // flag was parsed out of the wanted and then never looked
                // at, so every such read was refused.
                lockable: ((wanted.flags ?? 0)
                    & D3DPRESENTFLAG.LOCKABLE_BACKBUFFER) !== 0,
                divergence: services.divergence ?? null,
                pixels: targetPixels(),
                // The surface's own size, like every other surface's. A fixed
                // megabyte covered nothing above 512x512 at four bytes a pixel:
                // a lock hands out this address and the program reads and writes
                // the whole surface through it, so a mode any larger ran off the
                // end of the allocation and into whatever the heap put next --
                // further past it the larger the mode, which is a corruption
                // whose reach depends on the display the run was configured for.
                base: allocate(surfaceBytes(
                    wanted.backBufferFormat ?? D3DFMT.X8R8G8B8, width, height)),
                count: implicitCount(),
            }));
        }
        const depth = wanted.enableAutoDepthStencil
            ? surfaceOf({
                type: SURFACE_TYPE.DEPTH_STENCIL,
                width,
                height,
                format: wanted.autoDepthStencilFormat ?? D3DFMT.D24S8,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.DEPTHSTENCIL,
                base: allocate(surfaceBytes(
                    wanted.autoDepthStencilFormat ?? D3DFMT.D24S8, width, height)),
                count: implicitCount(),
            })
            : null;
        return { buffers, depth, width, height };
    };

    /**
     * They take the place of those there were, which give their storage back.
     *
     * @param {ReturnType<typeof makeImplicitResources>} made
     */
    const adoptImplicitResources = ({ buffers, depth, width, height })=>{
        retireImplicitResources();
        backBuffers = buffers;
        autoDepthStencil = depth;
        renderTarget = rebound(renderTarget, backBuffers[0]);
        depthStencil = rebound(depthStencil, autoDepthStencil);
        viewport = fullTarget({ width, height });
    };

    /**
     * The device's own surfaces give their storage back: those a Reset
     * replaces, and all of them when the device's last reference goes -- no
     * program can hold one then, since each it holds is a reference on the
     * device.
     */
    function retireImplicitResources(){
        for (const surface of backBuffers)
        {
            retireSurface(surface);
        }
        if (autoDepthStencil)
        {
            retireSurface(autoDepthStencil);
        }
        backBuffers = [];
        autoDepthStencil = null;
    }

    adoptImplicitResources(makeImplicitResources(presentParameters));

    /** @param {number} index */
    const stream = index=>{
        const existing = streams.get(index);
        if (existing)
        {
            return existing;
        }
        const record = { index, buffer: null, stride: 0 };
        streams.set(index, record);
        streamRecords.push(record);
        return record;
    };

    /** @param {number} stage */
    const stageStatesFor = stage=>stageStates[stage] ?? madeStageStates(stage);
    /** @param {number} stage */
    const madeStageStates = stage=>{
        while (stageStates.length <= stage)
        {
            stageStates.push(/** @type {any} */ (undefined));
        }
        return stageStates[stage] = createDefaultStageStates(stage);
    };

    /**
     * Whether a matrix a program is setting is the one already there.
     *
     * @param {Float32Array} held @param {ArrayLike<number>} given
     */
    const sameMatrix = (held, given)=>{
        for (let at = 0; at < 16; at++)
        {
            if (held[at] !== given[at])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * The device's state, as a state block reads and writes it.
     *
     * @type {import('./stateblock.js').StateView}
     */
    const stateView = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        stageCount: STAGE_COUNT,
        textures,
        get transforms(){
            return transforms;
        },
        get lights(){
            return lights;
        },
        defaultLight,
        stream,
        streams,
        get clipPlanes(){
            return clipPlanes;
        },
        get material(){
            return copyMaterial(material);
        },
        set material(value){
            writeMaterial(material, value);
            materialVersion++;
        },
        get viewport(){
            return viewport;
        },
        set viewport(value){
            viewport = value;
        },
        get indices(){
            return { buffer: indices, base: baseVertexIndex };
        },
        set indices(value){
            bindingMoves++;
            indices = rebound(indices, value.buffer);
            baseVertexIndex = value.base;
        },
        get vertexShader(){
            return boundVertexShader;
        },
        set vertexShader(value){
            boundVertexShader = value;
        },
        get pixelShader(){
            return boundPixelShader;
        },
        set pixelShader(value){
            boundPixelShader = value;
        },
        vertexConstants,
        pixelConstants,
    };

    /**
     * How far apart two rows of a surface are. The surfaces here are laid out
     * tightly, so this is the same arithmetic `createSurface` does; a format
     * whose lock counts blocks rather than pixels would need its own answer,
     * and this layer creates none.
     *
     * @param {import('../d3d9/resources.js').SurfaceDesc} desc
     */
    const pitchOf = desc=>surfacePitch(desc.Format, desc.Width);

    /**
     * A whole surface, as one move.
     *
     * @param {any} source
     * @param {any} destination
     * @returns {SurfaceMove}
     */
    const wholeSurfaceMove = (source, destination)=>{
        const from = describe(source);
        const to = describe(destination);
        return {
            from: source.base,
            to: destination.base,
            rowBytes: Math.min(pitchOf(from), pitchOf(to)),
            rows: Math.min(from.Height, to.Height),
            fromPitch: pitchOf(from),
            toPitch: pitchOf(to),
        };
    };

    /**
     * The surface of a texture level, without leaving a reference behind: the
     * count is the texture's own, so taking one and giving it straight back
     * leaves the caller's ownership exactly as it found it.
     *
     * @param {any} texture
     * @param {number} level
     * @param {number} [face]  A cube map's; a texture of one face has only the first.
     */
    const levelSurface = (texture, level, face = 0)=>{
        /** @type {{ surface?: any }} */
        const held = {};
        if ((texture.cube
            ? texture.GetCubeMapSurface(face, level, held)
            : texture.GetSurfaceLevel(level, held)) !== D3D_OK || !held.surface)
        {
            return null;
        }
        held.surface.release();
        return held.surface;
    };

    /** What its buffers have of the device. @type {import('./device-buffer.js').BufferHome} */
    const bufferHome = {
        renderer, allocate, free,
        left: services.leftStorage, vertexFormat: D3DFMT_VERTEXDATA, reachable: false,
        spare: (bytes, kind)=>storage.whole(()=>allocate(bytes, true, kind), 0),
        more: 0,
        counts: videoMemory.counts,
        refers: ({ pool }, by)=>refers(pool, by),
    };

    /**
     * A shader handle. Bit zero is set so the DWORD can never be mistaken for
     * a vertex format, and the counter never yields zero, which means "none".
     */
    const nextHandle = ()=>{
        const handle = (nextShaderHandle++ << 1) | 1;
        return handle >>> 0;
    };

    /**
     * Tokens handed to a caller who says how much room it has: its size in
     * bytes with no room given, the tokens when they fit, and a refusal that
     * leaves the caller's size alone when they do not.
     *
     * @param {Uint32Array} tokens
     * @param {{ bytes?: number, tokens?: Uint32Array }} out
     * @param {number | null} room
     */
    const handOver = (tokens, out, room)=>{
        if (room !== null && room < tokens.length * 4)
        {
            return D3DERR_INVALIDCALL;
        }
        out.bytes = tokens.length * 4;
        if (room !== null)
        {
            out.tokens = tokens;
        }
        return D3D_OK;
    };

    /**
     * @param {number} fvf
     * @returns {readonly import('../d3d9/declaration.js').VertexElement[] | null}
     */
    const elementsOfFormat = fvf=>{
        if ((fvf & POSITION_MASK) === 0)
        {
            return null;
        }
        if (!formatElements.has(fvf))
        {
            formatElements.set(fvf, elementsOfFvf(fvf));
        }
        return formatElements.get(fvf) ?? null;
    };

    /**
     * @param {import('../d3d9/shader.js').ConstantFile} file
     * @param {'vertexConstants' | 'pixelConstants'} recorded  The block's map of them.
     * @param {number} register @param {ArrayLike<number>} values @param {number} registers
     */
    const setConstants = (file, recorded, register, values, registers)=>{
        if (!values || register < 0 || registers < 0
            || register + registers > file.floats.length / 4)
        {
            return D3DERR_INVALIDCALL;
        }
        if (!recording)
        {
            return file.setF(register, values, registers);
        }
        recordConstants(recording[recorded], register, values, registers);
        return D3D_OK;
    };
    /**
     * Those set while a state block records. Apart: the closure would cost every set a scope.
     *
     * @param {Map<number, Float32Array>} map @param {number} register
     * @param {ArrayLike<number>} values @param {number} registers
     */
    const recordConstants = (map, register, values, registers)=>{
        for (let at = 0; at < registers; at++)
        {
            const floats = new Float32Array(4);
            copyFloats(floats, 0, values, at * 4, 4);
            map.set(register + at, floats);
        }
    };

    /** What a surface answers `describe` in. @type {{ desc?: any }} */
    const described = {};
    /**
     * @param {any} surface
     * @returns {import('../d3d9/resources.js').SurfaceDesc}
     */
    const describe = surface=>{
        surface.GetDesc(described);
        return described.desc;
    };

    /**
     * What the renderer reads at the moment of a draw. Live views, so that a
     * state set after this object was made is the state a later draw sees.
     *
     * @type {import('./render.js').RenderModel}
     */
    const model = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        textures,
        get stream(){
            return stream(0);
        },
        streamAt: stream,
        get indices(){
            return indices;
        },
        get baseVertexIndex(){
            return baseVertexIndex;
        },
        get viewport(){
            return viewport;
        },
        get renderTarget(){
            return renderTarget;
        },
        get depthStencil(){
            return depthStencil;
        },
        get transforms(){
            return transforms;
        },
        get lights(){
            return lights;
        },
        // The user clip planes, which D3DRS_CLIPPLANEENABLE says are in force.
        get clipPlanes(){
            return clipPlanes;
        },
        get lightsVersion(){
            return lightsVersion;
        },
        marks,
        get material(){
            return material;
        },
        get materialVersion(){
            return materialVersion;
        },
        get backBuffer(){
            return backBuffers[0];
        },
        get stageProcessing(){
            return device.stageProcessing;
        },
    };

    /**
     * What every draw is refused for before its own arguments are looked at.
     *
     * @param {number} type
     * @param {number} primitiveCount
     * @returns {number} D3D_OK, or the refusal
     */
    const drawPreconditions = (type, primitiveCount)=>{
        if (!inScene || vertexCountOf(type, primitiveCount) === 0)
        {
            return D3DERR_INVALIDCALL;
        }
        // A vertex format with no position is not a format, and there is
        // nothing to draw without either that or a shader.
        if (!isShaderHandle(boundVertexShader) && (boundVertexShader & 0xe) === 0)
        {
            return D3DERR_INVALIDCALL;
        }
        drew(renderTarget);
        return D3D_OK;
    };

    /**
     * A user-pointer draw leaves stream zero empty, the stride with it: the
     * data it drew came from no buffer, and a program that draws from one
     * afterwards binds it again. Only DrawIndexedPrimitiveUP empties the
     * indices as well (`unbindIndices`) -- DrawPrimitiveUP drew none, and a
     * program that set its index buffer once and drew its text by user
     * pointer lost every indexed draw after the first line of text.
     */
    const unbindStreamZero = ()=>{
        bindingMoves++;
        stream(0).buffer?.letGo?.();
        stream(0).buffer = null;
        stream(0).stride = 0;
    };
    const unbindIndices = ()=>{
        bindingMoves++;
        indices?.letGo?.();
        indices = null;
        baseVertexIndex = 0;
    };
    /**
     * What is bound as the program holds it: the recording device's stand-in for it.
     * @param {any} object @param {((object: any) => any) | undefined} proxyOf
     */
    const boundAs = (object, proxyOf)=>(object ? proxyOf?.(object) ?? object : null);

    /** Nothing bound, as on a new device: every texture, stream, index buffer and shader. */
    const unbindAll = ()=>{
        textures.clear();
        for (const record of streamRecords)
        {
            record.buffer?.letGo?.();
        }
        streams.clear();
        bindingMoves++;
        streamRecords.length = 0;
        unbindIndices();
        boundVertexShader = 0;
        boundPixelShader = 0;
    };

    /** @type {(() => void) | undefined} */
    let stopWatchingLoss;

    const { releasePalettes, ...palettes } = createPalettes(services.holds);

    /** What the device's last reference takes with it. */
    const teardown = ()=>{
        stopWatchingLoss?.();
        releasePalettes();
        showGamma(true);
        // What it kept bound goes with it, and what its blocks and one being recorded held.
        unbindAll();
        // cold: at the device's end.
        stateBlocks.forEach(block=>block.letGo());
        stateBlocks.clear(); // cold: with them
        recording?.letGo();
        renderTarget = rebound(renderTarget, null);
        depthStencil = rebound(depthStencil, null);
        retireImplicitResources();
        // The reference CreateDevice took on the object that made it.
        identity?.direct3D?.release?.();
        // What its renderer still holds on the GPU: no present comes to give it back.
        renderer?.dispose?.();
    };

    /**
     * A present's answer, once its frame is queued: at once, or once the
     * device has finished enough of the frames before it.
     *
     * @returns {number | Promise<number>}
     */
    const presented = ()=>{
        const held = renderer ? services.frames?.held() ?? null : null;
        return held ? held.then(()=>D3D_OK) : D3D_OK;
    };


    /**
     * The back buffers' contents move one place down after a present: the
     * first takes the second's, and the last the one just presented (Wine's
     * test_flip). Each surface stays the object it was; what is behind it on
     * the GPU is what turns.
     */
    const flip = ()=>{
        if (backBuffers.length > 1)
        {
            renderer?.rotateSurfaces?.(backBuffers);
            // Another picture in each, with nothing drawn.
            backBuffers.forEach(drew);
        }
    };

    /** The model with another chain's back buffer as its own. @param {any} backBuffer */
    const modelOf = backBuffer=>Object.create(model, { backBuffer: { get: ()=>backBuffer } });

    /**
     * An additional swap chain's back buffer presented: onto the display
     * when the window it goes into shows it, and otherwise drawn and kept, as
     * a present into a hidden window is.
     *
     * @param {any} backBuffer @param {boolean} shown
     * @returns {number | Promise<number>}
     */
    const presentChain = (backBuffer, shown)=>{
        if (deviceState !== DEVICE_STATE.OK)
        {
            return D3DERR_DEVICELOST;
        }
        const own = backBuffer === backBuffers[0];
        shown ? renderer?.present(own ? model : modelOf(backBuffer)) : renderer?.submit(true);
        if (own)
        {
            flip();
        }
        return presented();
    };

    const refusedCommand = commandRefusals(reportOnce);
    /** What the ring's calls are made on: the device, or its methods with no settling first. */
    let ringDevice = /** @type {any} */ (null);
    /** The states of the ring owed to a device that only records, null where one draws. */
    let owed = /** @type {ReturnType<typeof createOwedStates> | null} */ (null);
    const device = {
        // Kept where the guest counts it, as Direct3D 9's.
        counter: count,
        caps,
        get refCount(){
            return count.value;
        },
        get destroyed(){
            return count.destroyed;
        },
        get vertexShaders(){
            return vertexShaders;
        },
        get pixelShaders(){
            return pixelShaders;
        },
        /**
         * The state blocks by handle, for a caller that keeps a copy of the
         * device's state elsewhere and has to know what an apply changed. A
         * property, not a method: what a recording device records is a call.
         */
        get stateBlocks(){
            return stateBlocks;
        },
        addRef: ()=>count.addRef(),
        release: ()=>count.release(),

        /** The state machine's only input, and deliberately not a D3D method. */
        injectDeviceLoss(restorable = false){
            deviceState = restorable ? DEVICE_STATE.NOT_RESET : DEVICE_STATE.LOST;
        },

        get deviceState(){
            return deviceState;
        },

        TestCooperativeLevel(){
            if (deviceState === DEVICE_STATE.LOST)
            {
                return D3DERR_DEVICELOST;
            }
            if (deviceState === DEVICE_STATE.NOT_RESET)
            {
                return D3DERR_DEVICENOTRESET;
            }
            return D3D_OK;
        },

        /**
         * The object this device was made through, which a program asks for so
         * that it can enumerate or check a format without having kept one.
         *
         * @param {{ direct3D?: any }} out
         */
        GetDirect3D(out){
            if (!identity?.direct3D)
            {
                return D3DERR_INVALIDCALL;
            }
            identity.direct3D.addRef();
            out.direct3D = identity.direct3D;
            return D3D_OK;
        },

        /**
         * What CreateDevice was called with, unaltered. Nothing here is this
         * device describing itself, which is why none of it can be wrong.
         *
         * @param {{ parameters?: CreationParameters }} out
         */
        GetCreationParameters(out){
            if (!identity)
            {
                return D3DERR_INVALIDCALL;
            }
            out.parameters = {
                AdapterOrdinal: identity.AdapterOrdinal,
                DeviceType: identity.DeviceType,
                hFocusWindow: identity.hFocusWindow,
                BehaviorFlags: identity.BehaviorFlags,
            };
            return D3D_OK;
        },

        /** @returns {number} bytes, rounded the way this call always reports them */
        GetAvailableTextureMem(){
            return videoMemory.available();
        },

        /**
         * A managed texture's storage is the guest's own memory: however many
         * bytes the caller asked for, every one is discarded and taken up again
         * from there.
         */
        ResourceManagerDiscardBytes(){
            // Evicted, a managed texture is taken up again from guest memory
            // at its next use, with what locks without a dirty update wrote.
            renderer?.evictManaged?.();
            return D3D_OK;
        },

        /**
         * The ramp is kept and handed back, and shown while the device is
         * full-screen on a display that applies one -- which is what
         * D3DCAPS2_FULLSCREENGAMMA says. Windowed, or where the capability is
         * not claimed, a program gets the state it wrote and the picture it
         * drew.
         *
         * @param {GammaRamp | import('../internal/guest-span.js').ByteSource} ramp
         */
        SetGammaRamp(ramp){
            gammaRamp = copyGammaRamp(ramp);
            gammaSet = true;
            showGamma();
        },

        /**
         * The bitmap has to be A8R8G8B8 and the hot spot inside it, as the
         * interface demands of a program; the surface is kept rather than
         * copied, because the program keeps it too.
         *
         * @param {number} x @param {number} y @param {any} surface
         */
        SetCursorProperties(x, y, surface){
            if (!surface)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ desc?: any }} */
            const out = {};
            surface.GetDesc(out);
            const desc = out.desc;
            // Both sides a power of two (Wine's test_cursor).
            const powerOfTwo = (/** @type {number} */ side)=>side > 0 && (side & (side - 1)) === 0;
            if (!desc || desc.Format !== D3DFMT.A8R8G8B8
                || !powerOfTwo(desc.Width) || !powerOfTwo(desc.Height)
                || x < 0 || y < 0 || x >= desc.Width || y >= desc.Height)
            {
                return D3DERR_INVALIDCALL;
            }
            cursor = { hotSpot: { x, y }, surface, shown: cursor.shown };
            return D3D_OK;
        },

        /**
         * Shown only once there is a cursor to show: asked before any is set,
         * it stays hidden (Wine's test_cursor).
         *
         * @param {boolean} show
         * @returns {boolean} whether it was shown before
         */
        ShowCursor(show){
            const was = cursor.shown;
            cursor.shown = show && Boolean(cursor.surface);
            return was;
        },

        /** The cursor as set: for whoever shows it. */
        GetCursor(){
            return cursor;
        },

        ...palettes,

        /** @param {{ ramp?: GammaRamp }} out */
        GetGammaRamp(out){
            out.ramp = {
                red: Uint16Array.from(gammaRamp.red),
                green: Uint16Array.from(gammaRamp.green),
                blue: Uint16Array.from(gammaRamp.blue),
            };
        },

        /**
         * A device that can be reset still cannot present: the two answers
         * differ, and a program that resets on the strength of Present alone
         * never learns that the device came back.
         *
         * @param {boolean} [shown]  Whether the window it presents into shows the picture.
         * @returns {number | Promise<number>}
         */
        Present(shown = true){
            return presentChain(backBuffers[0], shown);
        },

        /**
         * A swap chain beside the device's own, windowed only (Wine's d3d8
         * test_swapchain): back buffers of its own, at the size and in the
         * format its parameters give. As a creation does, it writes back the
         * back buffer count a zero stood for.
         *
         * @param {import('./validity.js').PresentParameters} asked
         * @param {{ swapChain?: any }} out
         */
        CreateAdditionalSwapChain(asked, out){
            // A full-screen device has its one swap chain (Wine's d3d8 test_swapchain).
            if (!asked || asked.windowed === false || presentParameters.windowed === false
                || validatePresentParameters(asked) !== D3D_OK)
            {
                return D3DERR_INVALIDCALL;
            }
            reportPresentParameters(asked);
            const wanted = normalisePresentParameters(asked);
            const width = wanted.backBufferWidth ?? 640;
            const height = wanted.backBufferHeight ?? 480;
            const format = wanted.backBufferFormat ?? D3DFMT.X8R8G8B8;
            out.swapChain = createAdditionalChain({
                parameters: wanted,
                count: ()=>explicitCount(D3DPOOL.DEFAULT),
                // A back buffer's count is its own and not the chain's, as the
                // device's own back buffer's is: a reference on it is one on
                // the device, and one released to nothing leaves it the
                // chain's to take again (Wine's d3d8 test_refcount).
                makeBackBuffer: ()=>surfaceOf({
                    type: SURFACE_TYPE.RENDER_TARGET,
                    width,
                    height,
                    format,
                    pool: D3DPOOL.DEFAULT,
                    usage: D3DUSAGE.RENDERTARGET,
                    lockable: ((wanted.flags ?? 0) & D3DPRESENTFLAG.LOCKABLE_BACKBUFFER) !== 0,
                    divergence: services.divergence ?? null,
                    pixels: targetPixels(),
                    base: allocate(surfaceBytes(format, width, height)),
                    count: implicitCount(),
                }),
                present: presentChain,
                retire: surface=>{
                    free(surface.base);
                    renderer?.retire(surface);
                },
            });
            return D3D_OK;
        },

        /**
         * Settled when every frame presented so far has reached the backend.
         * Present answers the program before that happens, so this is how a
         * test -- or a caller that can park the program -- waits for pixels.
         *
         * @returns {Promise<void>}
         */
        idle(){
            return renderer ? renderer.idle() : Promise.resolve();
        },

        /**
         * Whether a run of the ring applies a state block by its token, whose
         * bindings the run does not name (`remote/replay.js`).
         *
         * @param {import('../internal/guest-span.js').ByteSource} records
         */
        appliesStateBlocks: records=>D3D8_COMMANDS.appliesBlocks(records),

        /**
         * The calls a run of the command ring carried, made in order
         * (`commands.js`). The program was told D3D_OK for each when it made
         * it, so one this device refuses is a divergence, said once.
         *
         * @param {import('../internal/guest-span.js').ByteSource} records
         * @param {readonly any[]} [objects]  what the records' object arguments name, in order
         * @returns {number} how many calls were made
         * @param {number} [from] @param {number} [to]  Byte bounds in a played batch.
         */
        commands(records, objects = [], from, to){
            textures.begin();
            try
            {
                return D3D8_COMMANDS.runCommands(
                    ringDevice, records, objects, refusedCommand, from, to, null, owed);
            }
            finally
            {
                textures.settle();
            }
        },

        /** What a live view reads once a frame (`figures.js`). Null without a backend. */
        figures: ()=>renderer?.figures() ?? null,

        /** What the renderer has done and declined to do. Null without a backend. */
        diagnostics(){
            const drawn = renderer ? renderer.diagnostics() : null;
            // Reported whether or not this build draws: a program setting the
            // same matrix over and over is doing it for its own reasons, and
            // that is worth knowing before anyone builds a stub to spare it.
            const { swapEffect, backBufferCount, windowed, backBufferWidth, backBufferHeight,
                backBufferFormat, flags } = presentParameters;
            return Object.defineProperty({
                ...drawn, redundantTransforms, held: storage.held(),
                // How the program asked to present: what a back buffer holds
                // after Present follows from it.
                present: { swapEffect, backBufferCount, windowed, backBufferWidth,
                    backBufferHeight, backBufferFormat, flags },
                readBacks: { ...readBacks, backBufferMs: Math.round(readBacks.backBufferMs),
                    otherMs: Math.round(readBacks.otherMs) },
            }, 'lastFrame', { value: drawn?.lastFrame });
        },

        BeginScene(){
            if (inScene)
            {
                // The nested call fails without opening anything, so the scene
                // is still one deep and the next EndScene closes it. A counter
                // incremented here would leave the scene open for ever.
                return D3DERR_INVALIDCALL;
            }
            inScene = true;
            return D3D_OK;
        },

        EndScene(){
            if (!inScene)
            {
                return D3DERR_INVALIDCALL;
            }
            inScene = false;
            return D3D_OK;
        },

        get inScene(){
            return inScene;
        },

        /**
         * A shader handle is taken for its value alone while it lives. The
         * guest's getter also answers a vertex format where it was given one.
         * @param {import('../seam/shadow.js').RingWriter} write
         * @param {(surface: object) => object} [proxyOf]
         */
        ringState(write, proxyOf){
            const shader = isShaderHandle(boundVertexShader);
            const declared = shader || (boundVertexShader & 0xe) !== 0;
            const target = renderTarget ? describe(renderTarget) : null;
            const drawable = (inScene ? 1 : 0) | (declared ? 2 : 0)
                | (streams.get(0)?.buffer ? 4 : 0) | (indices ? 8 : 0)
                | (depthStencil ? 16 : 0)
                | (depthStencil && describe(depthStencil).Format === D3DFMT.D24S8 ? 32 : 0);
            write.draw(drawable, target?.Width ?? 0, target?.Height ?? 0, CLIP_PLANES,
                device.TestCooperativeLevel() === D3D_OK ? 0 : 1,
                services.renderedElsewhere === true ? 1 : 0);
            write.validate(0, shader ? boundVertexShader >>> 0 : 0, acceptedShaders[0]);
            write.validate(1, boundPixelShader >>> 0, acceptedShaders[1]);
            write.blocks(visitStateBlocks);
            write.shaders(boundVertexShader >>> 0, boundPixelShader >>> 0);
            write.targets(proxyOf && renderTarget ? proxyOf(renderTarget) : renderTarget ?? null,
                proxyOf && depthStencil ? proxyOf(depthStencil) : depthStencil ?? null);
            if (write.rebound(bindingMoves + textures.moves))
            {
                for (let stage = 0; stage < STAGE_COUNT; stage++)
                {
                    write.bound(BOUND.STAGES + stage, boundAs(textures.get(stage), proxyOf));
                }
                for (let index = 0; index < BOUND.STREAM_COUNT; index++)
                {
                    const held = streams.get(index);
                    write.bound(BOUND.STREAMS + index, boundAs(held?.buffer, proxyOf));
                    write.streamPlace(index, 0, held?.stride ?? 0);
                }
                write.bound(BOUND.INDICES, boundAs(indices, proxyOf));
                write.baseVertex(baseVertexIndex);
            }
        },

        /**
         * A Reset refused before it reached the device, for a full-screen
         * size no mode has: the device is left to be reset as a refused
         * Reset leaves it (Wine's test_reset: TestCooperativeLevel then
         * answers D3DERR_DEVICENOTRESET).
         *
         * @returns {number} D3DERR_INVALIDCALL
         */
        RefuseReset(){
            if (deviceState !== DEVICE_STATE.LOST)
            {
                deviceState = DEVICE_STATE.NOT_RESET;
            }
            return D3DERR_INVALIDCALL;
        },

        /**
         * Reset puts the device back to what it was created as, against new
         * presentation parameters: implicit resources rebuilt, the back buffer
         * bound again, no scene open, default state, usable.
         *
         * The two refusals are the version difference. A device lost beyond
         * recovery answers D3DERR_DEVICELOST and stays lost. A device the
         * program has not finished emptying -- a default-pool resource it
         * still holds, or a reference on one of the device's own surfaces --
         * *also* answers D3DERR_DEVICELOST, and this is where D3D9 answers
         * D3DERR_INVALIDCALL instead. Either way the device is left resettable,
         * so the code alone does not say which happened and
         * TestCooperativeLevel does not distinguish them either.
         *
         * A Reset played from a recording (`asRecorded`) has already been
         * answered to the program by the recording device, which counts what
         * the program holds: one this side still counts held is a reference
         * of its own the program never took, said once rather than refused.
         * A device that is lost is lost on both sides alike.
         *
         * @param {import('./validity.js').PresentParameters} [next]
         * @param {boolean} [asRecorded]
         */
        Reset(next, asRecorded = false){
            if (deviceState === DEVICE_STATE.LOST)
            {
                return D3DERR_DEVICELOST;
            }
            if (next)
            {
                const hr = validatePresentParameters(next);
                if (hr !== D3D_OK)
                {
                    return hr;
                }
            }
            if ((liveDefaultPoolResources > 0 || liveImplicitReferences > 0) && asRecorded)
            {
                reportOnce('reset-held', 'a Reset the program was answered D3D_OK went ahead'
                    + ` here holding ${liveDefaultPoolResources} default-pool resource(s) and`
                    + ` ${liveImplicitReferences} reference(s) on the device's own surfaces`
                    + ' that the program does not hold');
            }
            else if (liveDefaultPoolResources > 0 || liveImplicitReferences > 0)
            {
                deviceState = DEVICE_STATE.NOT_RESET;
                return D3DERR_DEVICELOST;
            }
            // Beside the surfaces there are: a Reset with no room for its own keeps those,
            // and is to be asked for again (A321).
            const wanted = next ? normalisePresentParameters(next) : presentParameters;
            const made = storage.whole(()=>makeImplicitResources(wanted), null, 'Reset');
            if (made === null)
            {
                deviceState = DEVICE_STATE.NOT_RESET;
                return E_OUTOFMEMORY;
            }
            presentParameters = wanted;
            if (next)
            {
                reportPresentParameters(next);
            }
            inScene = false;
            deviceState = DEVICE_STATE.OK;
            renderStates = defaultStates();
            stageStates.length = 0;
            transforms = new Map();
            writeMaterial(material, defaultMaterial());
            materialVersion++;
            lights = new Map();
            lightsVersion++;
            marks.raiseAll();
            clipPlanes = new Map();
            clipStatus = { ClipUnion: 0, ClipIntersection: 0 };
            vertexConstants.clear();
            pixelConstants.clear();
            unbindAll();
            adoptImplicitResources(made);
            // The ramp outlasts the reset; whether it is shown follows the mode.
            showGamma();
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {number} type   D3DTSS
         * @param {number} value
         */
        SetTextureStageState(stage, type, value){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            const states = stageStatesFor(stage);
            if (!states.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.stageStates.set((stage << 8) | type, unsignedOf(value));
                return D3D_OK;
            }
            if (states.get(type) !== unsignedOf(value))
            {
                states.set(type, unsignedOf(value));
                marks.states.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {number} type   D3DTSS
         * @param {{ value?: number }} out
         */
        GetTextureStageState(stage, type, out){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            const states = stageStatesFor(stage);
            if (!states.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            out.value = states.get(type);
            return D3D_OK;
        },

        /**
         * @param {number} type      D3DTS
         * @param {ArrayLike<number>} matrix  Sixteen floats, row-major as D3DMATRIX lays them.
         */
        SetTransform(type, matrix){
            if (!isTransformType(type) || !matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            // A program of this era sets the same matrix again constantly --
            // measured at three and a half sets per draw on a real title's
            // menu, most of them the value already there. Setting it again is
            // observably nothing, and doing nothing costs nothing: the copy is
            // the expensive part, and there were two of them on every call,
            // including one built for a state block that was not recording.
            //
            // A recording takes every set, because a block captures what a
            // program set rather than what changed, and a block applied later
            // when another matrix is current must still put this one back.
            if (recording)
            {
                recording.transforms.set(type, new Float32Array(matrix));
                return D3D_OK;
            }
            const held = transforms.get(type);
            if (held && sameMatrix(held, matrix))
            {
                redundantTransforms++;
                return D3D_OK;
            }
            // The world moves before most draws, and nothing keeps the matrix
            // the device holds past the call that reads it -- a state block,
            // GetTransform and the renderer copy it -- so a new one is written
            // over it rather than made. Every other transform is a new object,
            // which is how the renderer knows it changed.
            if (type === D3DTS.WORLD && held)
            {
                held.set(matrix);
                return D3D_OK;
            }
            transforms.set(type, new Float32Array(matrix));
            if (type !== D3DTS.WORLD)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} type
         * @param {{ matrix?: ArrayLike<number>, borrow?: boolean }} out
         *        The identity for a transform never written, which is what a
         *        fresh device holds.
         */
        GetTransform(type, out){
            if (!isTransformType(type))
            {
                return D3DERR_INVALIDCALL;
            }
            // A seam consumes the read-only matrix before returning to the program.
            const matrix = transforms.get(type) ?? IDENTITY;
            out.matrix = out.borrow ? matrix : new Float32Array(matrix);
            return D3D_OK;
        },

        /**
         * The one given times the transform already there, as Direct3D
         * documents it ("pMatrix times" the state) and Wine computes it: the
         * given matrix is applied first, inside what was there.
         *
         * @param {number} type
         * @param {ArrayLike<number>} matrix
         */
        MultiplyTransform(type, matrix){
            if (!isTransformType(type) || !matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            const current = transforms.get(type) ?? IDENTITY;
            const product = new Float32Array(16);
            for (let row = 0; row < 4; row++)
            {
                for (let column = 0; column < 4; column++)
                {
                    let sum = 0;
                    for (let step = 0; step < 4; step++)
                    {
                        sum += matrix[row * 4 + step] * current[step * 4 + column];
                    }
                    product[row * 4 + column] = sum;
                }
            }
            // It goes into the device's own state even while a block
            // records, and the block does not hold it (Wine's
            // test_multiply_transform).
            transforms.set(type, product);
            if (type !== D3DTS.WORLD)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /** @param {Material} value */
        SetMaterial(value){
            if (!value)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.material = copyMaterial(value);
                return D3D_OK;
            }
            if (sameMaterial(material, value))
            {
                return D3D_OK;
            }
            writeMaterial(material, value);
            materialVersion++;
            marks.fixed.raise();
            return D3D_OK;
        },

        /** @param {{ material?: Material }} out */
        GetMaterial(out){
            out.material = copyMaterial(material);
            return D3D_OK;
        },

        /**
         * Clears the viewport, or the given rectangles within it: a viewport
         * smaller than the target leaves everything outside it alone. An array
         * with a count of zero names no rectangle and clears nothing; a count
         * without an array is the whole viewport.
         *
         * @param {number} rectCount
         * @param {readonly { x1: number, y1: number, x2: number, y2: number }[] | null} rects
         * @param {number} flags D3DCLEAR
         * @param {number} color D3DCOLOR
         * @param {number} z
         * @param {number} stencil
         */
        Clear(rectCount, rects, flags, color, z, stencil){
            if ((flags & (D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER | D3DCLEAR.STENCIL)) === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            if ((flags & (D3DCLEAR.ZBUFFER | D3DCLEAR.STENCIL)) !== 0)
            {
                if (!depthStencil)
                {
                    return D3DERR_INVALIDCALL;
                }
                if ((flags & D3DCLEAR.STENCIL) !== 0
                    && describe(depthStencil).Format !== D3DFMT.D24S8)
                {
                    return D3DERR_INVALIDCALL;
                }
            }
            if (rects && rectCount === 0)
            {
                return D3D_OK;
            }
            if ((flags & D3DCLEAR.TARGET) !== 0)
            {
                drew(renderTarget);
            }
            renderer?.clear(model, rects, flags, color >>> 0, z, stencil, rectCount);
            return D3D_OK;
        },

        /**
         * @param {number} type D3DPRIMITIVETYPE
         * @param {number} startVertex
         * @param {number} primitiveCount
         */
        DrawPrimitive(type, startVertex, primitiveCount){
            const hr = drawPreconditions(type, primitiveCount);
            if (hr !== D3D_OK || !stream(0).buffer)
            {
                return D3DERR_INVALIDCALL;
            }
            if (services.drawsFrom)
            {
                reportDynamicReads(services.drawsFrom, streamRecords, startVertex,
                    vertexCountOf(type, primitiveCount));
            }
            if (renderer)
            {
                renderer.drawPrimitive(model, type, startVertex, primitiveCount);
            }
            return D3D_OK;
        },

        /**
         * The minimum index and vertex count are the hints this version's
         * signature carries, which say only which bytes a later lock must not
         * overwrite under the draw.
         *
         * @param {number} type
         * @param {number} minIndex
         * @param {number} numVertices
         * @param {number} startIndex
         * @param {number} primitiveCount
         */
        DrawIndexedPrimitive(type, minIndex, numVertices, startIndex, primitiveCount){
            const hr = drawPreconditions(type, primitiveCount);
            if (hr !== D3D_OK)
            {
                return D3DERR_INVALIDCALL;
            }
            // Nothing to draw from is nothing drawn, not a failure (Wine's d3d8
            // test_draw_primitive).
            if (services.drawsFrom && stream(0).buffer && indices)
            {
                if (indexedRead)
                {
                    indexedRead.base = baseVertexIndex;
                }
                reportDynamicReads(services.drawsFrom, streamRecords, baseVertexIndex + minIndex,
                    numVertices, indices, startIndex, vertexCountOf(type, primitiveCount),
                    indexedRead);
                reportProcessorReads(services.drawReads, services.guest, renderStates, type,
                    stream(0), baseVertexIndex + minIndex, numVertices, indices, startIndex,
                    vertexCountOf(type, primitiveCount));
            }
            if (renderer && stream(0).buffer && indices)
            {
                renderer.drawIndexedPrimitive(model, type, startIndex, primitiveCount, minIndex,
                    numVertices);
            }
            return D3D_OK;
        },

        /**
         * The bytes rather than the pointer: whoever reads guest memory reads
         * `vertexCountOf(type, primitiveCount) * stride` of them.
         *
         * @param {number} type
         * @param {number} primitiveCount
         * @param {import('../internal/guest-span.js').ByteData} vertexData
         * @param {number} stride
         */
        DrawPrimitiveUP(type, primitiveCount, vertexData, stride){
            // No primitives is nothing to draw, answered before anything is
            // looked at: the vertices may be none and the stream stays bound
            // (Wine's d3d8 test_draw_primitive, test_render_zero_triangles).
            if (primitiveCount === 0)
            {
                return D3D_OK;
            }
            const hr = drawPreconditions(type, primitiveCount);
            if (hr !== D3D_OK || !vertexData || !(stride > 0)
                || vertexData.length < vertexCountOf(type, primitiveCount) * stride)
            {
                return D3DERR_INVALIDCALL;
            }
            if (renderer)
            {
                renderer.drawPrimitiveUp(model, type, primitiveCount, vertexData, stride);
            }
            unbindStreamZero();
            return D3D_OK;
        },

        /**
         * @param {number} type
         * @param {number} minIndex
         * @param {number} numVertices  How many vertices `vertexData` holds.
         * @param {number} primitiveCount
         * @param {import('../internal/guest-span.js').ByteData} indexData
         * @param {number} indexFormat  D3DFMT_INDEX
         * @param {import('../internal/guest-span.js').ByteData} vertexData
         * @param {number} stride
         */
        DrawIndexedPrimitiveUP(
            type, minIndex, numVertices, primitiveCount, indexData, indexFormat, vertexData,
            stride,
        )
        {
            if (primitiveCount === 0)
            {
                return D3D_OK;
            }
            // The indices count from the first vertex, not from minIndex, which
            // only says where the range they use begins (Wine's d3d8
            // test_drawindexedprimitiveup).
            const reach = minIndex + numVertices;
            const hr = drawPreconditions(type, primitiveCount);
            if (hr !== D3D_OK || !vertexData || !indexData || !(stride > 0)
                || vertexData.length < reach * stride)
            {
                return D3DERR_INVALIDCALL;
            }
            if (renderer)
            {
                renderer.drawIndexedPrimitiveUp(model, type, reach, primitiveCount,
                    indexData, indexFormat, vertexData, stride);
            }
            unbindStreamZero();
            unbindIndices();
            return D3D_OK;
        },

        /**
         * @param {number} state
         * @param {number} value
         */
        SetRenderState(state, value){
            if (!renderStates.has(state))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.renderStates.set(state, unsignedOf(value));
                return D3D_OK;
            }
            if (renderStates.get(state) !== unsignedOf(value))
            {
                renderStates.set(state, unsignedOf(value));
                marks.states.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} state
         * @param {{ value?: number }} out
         */
        GetRenderState(state, out){
            if (!renderStates.has(state))
            {
                return D3DERR_INVALIDCALL;
            }
            out.value = renderStates.get(state);
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {Light} light
         */
        SetLight(index, light){
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index, { ...held, light: copyLight(light) });
                return D3D_OK;
            }
            const existing = lights.get(index);
            // Set again with what it holds, as a program that sets its lights
            // before every model does: observably nothing, and a new version
            // would have every draw after it name its state again.
            if (existing && sameLight(existing.light, light))
            {
                return D3D_OK;
            }
            const type = existing?.light.Type;
            if (existing)
            {
                writeLight(existing.light, light);
            }
            else
            {
                lights.set(index, { light: copyLight(light), enabled: false });
            }
            lightsVersion++;
            // A draw's preparation is shaped by a light's type, and packs its
            // values into the block for each draw by `lightsVersion`: a light
            // that moves keeps the preparation it had.
            if (type !== light.Type)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ light?: Light }} out
         *        Untouched when the index was never written: there is no default
         *        to report, and inventing one hides the failure.
         */
        GetLight(index, out){
            const record = lights.get(index);
            if (!record)
            {
                return D3DERR_INVALIDCALL;
            }
            out.light = copyLight(record.light);
            return D3D_OK;
        },

        /**
         * Enabling an index that was never written brings a light into
         * existence, so the read that follows succeeds. An index far past the
         * reported maximum is still a light.
         *
         * @param {number} index
         * @param {boolean} enable
         */
        LightEnable(index, enable){
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index, { ...held, enabled: enable === true });
                return D3D_OK;
            }
            const held = lights.get(index);
            if (held && held.enabled === (enable === true))
            {
                return D3D_OK;
            }
            const record = held ?? { light: defaultLight(), enabled: false };
            record.enabled = enable === true;
            lights.set(index, record);
            lightsVersion++;
            marks.fixed.raise();
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ enabled?: number }} out
         */
        GetLightEnable(index, out){
            const record = lights.get(index);
            if (!record)
            {
                return D3DERR_INVALIDCALL;
            }
            out.enabled = record.enabled ? LIGHT_ENABLED : 0;
            return D3D_OK;
        },

        /**
         * A user clip plane, as its four coefficients. Which of them are in
         * force is D3DRS_CLIPPLANEENABLE's business, so an index is writable
         * whether or not anything reads it.
         *
         * @param {number} index
         * @param {ArrayLike<number>} plane
         */
        SetClipPlane(index, plane){
            if (index < 0 || index >= CLIP_PLANES || !plane || plane.length !== 4)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.clipPlanes.set(index, new Float32Array(plane));
                return D3D_OK;
            }
            const held = clipPlanes.get(index);
            if (held === undefined || !samePlane(held, plane))
            {
                clipPlanes.set(index, new Float32Array(plane));
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ plane?: Float32Array }} out
         *        Zeroes for a plane never written, which is what a fresh device
         *        holds -- a plane of no coefficients clips nothing.
         */
        GetClipPlane(index, out){
            if (index < 0 || index >= CLIP_PLANES)
            {
                return D3DERR_INVALIDCALL;
            }
            out.plane = new Float32Array(clipPlanes.get(index) ?? NO_PLANE);
            return D3D_OK;
        },

        /** @param {{ ClipUnion: number, ClipIntersection: number }} status */
        SetClipStatus(status){
            if (!status)
            {
                return D3DERR_INVALIDCALL;
            }
            clipStatus = {
                ClipUnion: status.ClipUnion >>> 0,
                ClipIntersection: status.ClipIntersection >>> 0,
            };
            return D3D_OK;
        },

        /** @param {{ status?: { ClipUnion: number, ClipIntersection: number } }} out */
        GetClipStatus(out){
            out.status = { ...clipStatus };
            return D3D_OK;
        },

        /**
         * How many passes the state as it stands would take.
         *
         * One, when the combiner draws the cascade: the whole of it becomes a
         * single generated shader, so a cascade drawn at all is drawn in one
         * pass. A stage it cannot draw is named instead, and a pixel shader
         * replaces the cascade altogether.
         *
         * @param {{ passes?: number }} out  Written only on success.
         */
        ValidateDevice(out){
            // Direct3D 8 validates any filter, none and those past the last
            // included, with or without a texture (Wine's d3d8 test_filter);
            // Direct3D 9 refuses a filter of none.
            const hr = boundPixelShader !== 0
                ? D3D_OK
                : validateStages(stageStatesFor, STAGE_COUNT, { temp: true, filters: false });
            if (hr === D3D_OK)
            {
                out.passes = 1;
            }
            return hr;
        },

        // --- state blocks ---

        BeginStateBlock(){
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            recording = emptyBlock();
            return D3D_OK;
        },

        /** @param {{ handle?: number }} out */
        EndStateBlock(out){
            if (!recording)
            {
                return D3DERR_INVALIDCALL;
            }
            const handle = nextStateBlock++;
            stateBlocks.set(handle, recording);
            recording = null;
            out.handle = handle;
            return D3D_OK;
        },

        /** @param {number} handle */
        ApplyStateBlock(handle){
            // The handle no block has: nothing to apply (Wine's d3d8
            // test_ApplyStateBlock).
            if (handle === 0 && !recording)
            {
                return D3D_OK;
            }
            const block = stateBlocks.get(handle);
            // Not while a block is being recorded (Wine's d3d8
            // test_begin_end_state_block).
            if (!block || recording)
            {
                return D3DERR_INVALIDCALL;
            }
            bindingMoves++;
            applyBlock(block, stateView);
            marks.raiseAll();
            lightsVersion++;
            return D3D_OK;
        },

        /** @param {number} handle */
        CaptureStateBlock(handle){
            const block = stateBlocks.get(handle);
            // Not while a block is being recorded (Wine's d3d8
            // test_begin_end_state_block).
            if (!block || recording)
            {
                return D3DERR_INVALIDCALL;
            }
            captureBlock(block, stateView);
            return D3D_OK;
        },

        /** @param {number} handle */
        DeleteStateBlock(handle){
            stateBlocks.get(handle)?.letGo();
            return stateBlocks.delete(handle) ? D3D_OK : D3DERR_INVALIDCALL;
        },

        /**
         * @param {number} type D3DSBT
         * @param {{ handle?: number }} out
         */
        CreateStateBlock(type, out){
            if (recording || !/** @type {number[]} */ (Object.values(D3DSBT)).includes(type))
            {
                return D3DERR_INVALIDCALL;
            }
            const block = fillBlock(type, stateView, NOT_CAPTURED_BY_STATE_BLOCK);
            const handle = nextStateBlock++;
            stateBlocks.set(handle, block);
            out.handle = handle;
            return D3D_OK;
        },

        /**
         * The viewport, both halves of it, which is the whole reason this
         * method does not just keep the rectangle.
         *
         * A viewport is a hardware rectangle *and* the inverse offset and
         * extent the fixed-function vertex stage needs, and the two cancel so
         * that a vertex given in target pixels lands on the pixel it names.
         * Setting only the rectangle leaves pre-transformed vertices in the
         * wrong place; feeding only the constants tears the frame apart. So
         * this device never stores a rectangle: it stores the paired value the
         * backend produces, and there is no accessor that hands back one half
         * without the other. A fixed-function draw and a shader draw read the
         * same object, so they cannot disagree about where the frame is.
         *
         * @param {Viewport} value
         */
        SetViewport(value){
            const target = describe(renderTarget);
            if (!(value.Width > 0) || !(value.Height > 0)
                || value.X < 0 || value.Y < 0
                || value.X + value.Width > target.Width
                || value.Y + value.Height > target.Height)
            {
                return D3DERR_INVALIDCALL;
            }
            const next = viewportOf(value);
            if (recording)
            {
                recording.viewport = next;
                return D3D_OK;
            }
            if (next !== viewport)
            {
                viewport = next;
                marks.viewport.raise();
            }
            return D3D_OK;
        },

        /** @param {{ viewport?: Viewport, depthWords?: [number, number] }} out */
        GetViewport(out){
            answerViewport(viewport, out);
            return D3D_OK;
        },

        /**
         * The textures bound to the stages, without the reference GetTexture
         * hands out: what a draw made now samples, for a recording that sends
         * a texture's bytes before the first draw that reads them.
         */
        get boundTextures(){
            return textures;
        },

        /**
         * The paired value itself, for whoever is about to record a draw. It is
         * exposed instead of the rectangle precisely so that no consumer has to
         * derive the vertex-stage constants and get them subtly wrong.
         */
        get viewportState(){
            return viewport;
        },

        /**
         * @param {number} stage
         * @param {any} texture
         */
        SetTexture(stage, texture){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.textures.set(stage, texture ?? null);
                return D3D_OK;
            }
            if ((textures.get(stage) ?? null) !== (texture ?? null))
            {
                if (texture)
                {
                    textures.set(stage, texture);
                }
                else
                {
                    textures.delete(stage);
                }
                marks.textures.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {{ texture?: any }} out
         */
        GetTexture(stage, out){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            out.texture = handOut(textures.get(stage) ?? null, 'GetTexture');
            return D3D_OK;
        },

        /**
         * The base vertex index travels with the binding in this version; D3D9
         * moved it onto the draw call.
         *
         * @param {any} buffer
         * @param {number} [base]
         */
        SetIndices(buffer, base = 0){
            if (recording)
            {
                recording.indices = { buffer: buffer ?? null, base };
                return D3D_OK;
            }
            bindingMoves++;
            indices = rebound(indices, buffer ?? null);
            baseVertexIndex = base;
            return D3D_OK;
        },

        /** @param {{ buffer?: any, baseVertexIndex?: number }} out */
        GetIndices(out){
            out.buffer = handOut(indices, 'GetIndices');
            out.baseVertexIndex = baseVertexIndex;
            return D3D_OK;
        },

        /**
         * Unbinding leaves the stride where it was. That is not tidiness lost:
         * a program reads it back after unbinding and expects the previous
         * value, so clearing the whole record is a defect.
         *
         * There is no offset here. D3D9 added one; in this version a stream is
         * a buffer and a stride and nothing else.
         *
         * @param {number} index
         * @param {any} buffer
         * @param {number} stride
         */
        SetStreamSource(index, buffer, stride){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                const held = recording.streams.get(index) ?? { buffer: null, stride: 0 };
                recording.streams.set(index,
                    { buffer: buffer ?? null, stride: buffer ? stride : held.stride });
                return D3D_OK;
            }
            const record = stream(index);
            // A stream with no buffer is read at a stride of zero; the first's each draw names.
            if (index > 0 && (record.buffer ? record.stride : 0) !== (buffer ? stride : 0))
            {
                marks.streams.raise();
            }
            bindingMoves++;
            record.buffer = rebound(record.buffer, buffer ?? null);
            if (buffer)
            {
                record.stride = stride;
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ buffer?: any, stride?: number }} out
         */
        GetStreamSource(index, out){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = streams.get(index);
            out.buffer = handOut(record?.buffer ?? null, 'GetStreamSource');
            out.stride = record?.stride ?? 0;
            return D3D_OK;
        },

        /**
         * Both targets at once. A null colour target means "keep the one that
         * is bound", which is how a program changes only the depth stencil; a
         * null depth stencil unbinds it. Neither opens or closes a scene.
         *
         * A successful change resets the viewport to the whole new target, so a
         * small viewport left over from an earlier pass cannot stay latched.
         *
         * @param {any} target
         * @param {any} depth
         */
        SetRenderTarget(target, depth){
            const hr = targetPairResult(
                target ? describe(target) : null, depth ? describe(depth) : null,
                describe(target ?? renderTarget));
            if (hr !== D3D_OK)
            {
                return hr;
            }
            if (target)
            {
                renderTarget = rebound(renderTarget, target);
            }
            depthStencil = rebound(depthStencil, depth ?? null);
            const bound = describe(renderTarget);
            viewport = fullTarget({ width: bound.Width, height: bound.Height });
            marks.targets.raise();
            marks.viewport.raise();
            return D3D_OK;
        },

        /**
         * There is always a colour target, kept by the device while it is
         * bound. D3D9 takes an index here; this version has exactly one.
         *
         * @param {{ surface?: any }} out
         */
        GetRenderTarget(out){
            out.surface = handOut(renderTarget, 'GetRenderTarget');
            return out.surface ? D3D_OK : D3DERR_NOTFOUND;
        },

        /**
         * @param {{ surface?: any }} out
         *        Set to null when there is no depth stencil. The failure writes
         *        rather than leaving the caller's pointer alone, which is what a
         *        program that checks the pointer instead of the code relies on.
         */
        GetDepthStencilSurface(out){
            if (!depthStencil)
            {
                out.surface = null;
                return D3DERR_NOTFOUND;
            }
            out.surface = handOut(depthStencil, 'GetDepthStencilSurface');
            return out.surface ? D3D_OK : D3DERR_NOTFOUND;
        },

        /**
         * @param {number} index
         * @param {number} _type
         * @param {{ surface?: any }} out
         */
        GetBackBuffer(index, _type, out){
            const surface = backBuffers[index];
            if (!surface)
            {
                return D3DERR_INVALIDCALL;
            }
            surface.addRef();
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} levels
         * @param {number} usage
         * @param {number} format
         * @param {number} pool
         * @param {{ texture?: any }} out
         */
        CreateTexture(width, height, levels, usage, format, pool, out){
            if (!blockAligned(format, width, height))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = createResult(SURFACE_TYPE.TEXTURE_2D, format, pool, usage, caps);
            if (hr !== D3D_OK)
            {
                // A refusal a program can act on, but only if it is told which
                // format was refused. Saying nothing is how an unsupported
                // format costs a run its art with no trace anywhere: the
                // program takes a slower path of its own and everything after
                // looks merely slow rather than wrong.
                reportRefusedFormat(format, pool, usage);
                return hr;
            }
            const chain = levels || fullChainOf(width, height);
            const texture = textureOf({
                redirtied: services.redirtied,
                width,
                height,
                levels: chain,
                format,
                pool,
                usage,
                count: ()=>textureCount(pool, usage, chainBytes(format, width, height, 1, chain)),
                allocate: storageFor(usage, pool),
                free,
                // Video memory checks a lock's rectangle (Wine's d3d8
                // test_surface_blocks); other pools take any.
                rejectsMalformedRects: true,
            });
            if (renderer)
            {
                renderer.trackTexture(texture, { width, height, format, levels: chain, usage });
            }
            out.texture = texture;
            return D3D_OK;
        },

        /**
         * @param {number} width @param {number} height @param {number} depth
         * @param {number} levels  Zero for the whole chain.
         * @param {number} usage @param {number} format @param {number} pool
         * @param {{ texture?: any }} out
         */
        CreateVolumeTexture(width, height, depth, levels, usage, format, pool, out){
            const hr = volumeCreateResult({
                width, height, depth, levels, usage, format, pool,
                maxExtent: caps.maxVolumeExtent ?? 256,
            });
            if (hr !== D3D_OK)
            {
                if (isCompressed(format))
                {
                    reportRefusedFormat(format);
                }
                return hr;
            }
            const chain = levels || volumeLevelCount(width, height, depth);
            const texture = createVolumeTexture({
                redirtied: services.redirtied,
                width, height, depth, levels: chain, format, pool, usage,
                count: ()=>textureCount(pool, usage,
                    chainBytes(format, width, height, depth, chain)),
                allocate: storageFor(0, pool), free,
            });
            renderer?.trackTexture(texture, { width, height, depth, format, levels: chain, usage });
            out.texture = texture;
            return D3D_OK;
        },

        /**
         * @param {number} edgeLength
         * @param {number} levels
         * @param {number} usage
         * @param {number} format
         * @param {number} pool
         * @param {{ texture?: any }} out
         */
        CreateCubeTexture(edgeLength, levels, usage, format, pool, out){
            if (!blockAligned(format, edgeLength, edgeLength))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = createResult(SURFACE_TYPE.CUBE, format, pool, usage, caps);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            const chain = levels || fullChainOf(edgeLength, edgeLength);
            const texture = textureOf({
                redirtied: services.redirtied,
                width: edgeLength,
                height: edgeLength,
                levels: chain,
                format,
                pool,
                usage,
                count: ()=>textureCount(pool, usage,
                    chainBytes(format, edgeLength, edgeLength, 1, chain) * 6),
                allocate: storageFor(usage, pool),
                free,
                cube: true,
                rejectsMalformedRects: true,
                strictFaces: true,
            });
            renderer?.trackTexture(texture,
                { width: edgeLength, height: edgeLength, format, levels: chain, usage });
            out.texture = texture;
            return D3D_OK;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {boolean} lockable
         * @param {{ surface?: any }} out
         */
        CreateRenderTarget(width, height, format, lockable, out){
            const hr = createResult(
                SURFACE_TYPE.RENDER_TARGET, format, D3DPOOL.DEFAULT, D3DUSAGE.RENDERTARGET, caps);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.RENDER_TARGET,
                width,
                height,
                format,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.RENDERTARGET,
                divergence: services.divergence ?? null,
                lockable,
                pixels: targetPixels(),
                base: storageFor(D3DUSAGE.RENDERTARGET, D3DPOOL.DEFAULT, lockable)(
                    surfaceBytes(format, width, height)),
                count: explicitCount(D3DPOOL.DEFAULT, ()=>retireSurface(surface),
                    surfaceBytes(format, width, height)),
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {{ surface?: any }} out
         */
        CreateDepthStencilSurface(width, height, format, out){
            const hr = createResult(
                SURFACE_TYPE.DEPTH_STENCIL, format, D3DPOOL.DEFAULT, D3DUSAGE.DEPTHSTENCIL, caps);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.DEPTH_STENCIL,
                width,
                height,
                format,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.DEPTHSTENCIL,
                divergence: services.divergence ?? null,
                base: allocate(surfaceBytes(format, width, height)),
                count: explicitCount(D3DPOOL.DEFAULT, ()=>retireSurface(surface),
                    surfaceBytes(format, width, height)),
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * Where D3D9 has CreateOffscreenPlainSurface. The pool is not a
         * parameter: an image surface is always system memory with no usage,
         * which is also why it never blocks a Reset and always answers a lock.
         *
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {{ surface?: any }} out
         */
        CreateImageSurface(width, height, format, out){
            // A side of zero is no surface (Wine's d3d8 test_surface_dimensions).
            if (width === 0 || height === 0 || !blockAligned(format, width, height))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = imageSurfaceCreateResult(format, caps);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.PLAIN,
                width,
                height,
                format,
                pool: D3DPOOL.SYSTEMMEM,
                usage: 0,
                base: allocate(surfaceBytes(format, width, height)),
                count: explicitCount(D3DPOOL.SYSTEMMEM, ()=>retireSurface(surface)),
                // An image surface checks a lock's rectangle and clears a
                // refused lock's answer (Wine's d3d8 test_lockrect_invalid).
                checksRectsInEveryPool: true,
                clearsFailedLock: true,
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} length
         * @param {number} usage
         * @param {number} fvf
         * @param {number} pool
         * @param {{ buffer?: any }} out
         */
        CreateVertexBuffer(length, usage, fvf, pool, out){
            if (!bufferTakes(usage, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            out.buffer = new DeviceBuffer(bufferHome, D3DRTYPE.VERTEXBUFFER, length, usage, pool,
                fvf, undefined);
            return D3D_OK;
        },

        /**
         * @param {number} length
         * @param {number} usage
         * @param {number} format
         * @param {number} pool
         * @param {{ buffer?: any }} out
         */
        CreateIndexBuffer(length, usage, format, pool, out){
            if (!bufferTakes(usage, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            out.buffer = new DeviceBuffer(bufferHome, D3DRTYPE.INDEXBUFFER, length, usage, pool,
                undefined, format);
            return D3D_OK;
        },

        /**
         * The picture the last present showed, as A8R8G8B8, into an image
         * surface; the caller waits for it to come back from the GPU. The
         * front buffer of a windowed device is the desktop's, with the window
         * where it stands; here it is the window's picture at the surface's
         * top-left corner, and said so once. Without a renderer that can read
         * back there is no picture to copy, and the call is refused.
         *
         * @param {any} destination
         * @returns {number | Promise<number>}
         */
        GetFrontBuffer(destination){
            if (!destination)
            {
                return D3DERR_INVALIDCALL;
            }
            const desc = describe(destination);
            if (desc.Format !== D3DFMT.A8R8G8B8 || desc.Pool !== D3DPOOL.SYSTEMMEM)
            {
                return D3DERR_INVALIDCALL;
            }
            const { guest } = services;
            if (!renderer?.readFront || !guest)
            {
                reportOnce('frontbuffer', 'GetFrontBuffer was refused: this build draws nothing'
                    + ' it can read back');
                return D3DERR_INVALIDCALL;
            }
            if (presentParameters.windowed)
            {
                reportOnce('frontbuffer-windowed', 'GetFrontBuffer puts a windowed device\'s'
                    + ' picture at the surface\'s corner, not where the window stands on the'
                    + ' desktop');
            }
            return renderer.readFront().then((/** @type {any} */ image)=>{
                writeFrontBuffer(destination, image, guest);
                renderer.markDirty(destination);
                return D3D_OK;
            });
        },

        /**
         * A blit between two surfaces, which D3D9 does not have. Neither side
         * may be a depth stencil, and it cannot stretch.
         *
         * Between two surfaces that live on the GPU -- a render target, a
         * texture level -- the copy is made there, and no bytes move. Otherwise
         * the bytes are not moved here: both surfaces live in the guest's own
         * memory and this file cannot reach it, so what a successful call hands
         * back is where they are and how they are laid out; whoever can read
         * that memory does the moving. The destination is marked for upload
         * before it is written rather than after, because what the mark decides
         * is only whether the next draw re-reads it.
         *
         * @param {any} source
         * @param {readonly import('./validity.js').CopyRect[] | null} rects
         * @param {number} rectCount
         * @param {any} destination
         * @param {readonly { x: number, y: number }[] | null} points
         * @param {{ moves?: SurfaceMove[], readBack?: boolean }} [out]  `readBack`: whether a
         *     render target's pixels had to come from the GPU for it
         */
        CopyRects(source, rects, rectCount, destination, points, out = {}){
            /** A texture level or a render target: what the GPU draws into or from. */
            const onGpu = (/** @type {any} */ surface, /** @type {any} */ desc)=>
                Boolean(surface.container) || (desc.Usage & D3DUSAGE.RENDERTARGET) !== 0;
            // A source the program holds locked is refused (Wine's
            // test_mipmap_lock).
            if (!source || !destination || source.locked === true)
            {
                return D3DERR_INVALIDCALL;
            }
            const from = describe(source);
            const to = describe(destination);
            const chosen = rectCount > 0 ? (rects ?? []).slice(0, rectCount) : null;
            const targets = rectCount > 0 ? (points ?? []).slice(0, rectCount) : null;
            const hr = copyRectsResult(
                { type: surfaceTypeOf(from), format: from.Format, width: from.Width,
                    height: from.Height },
                { type: surfaceTypeOf(to), format: to.Format, width: to.Width,
                    height: to.Height },
                chosen, targets);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            drew(destination);
            const whole = { left: 0, top: 0, right: from.Width, bottom: from.Height };
            const copies = chosen && targets
                ? chosen.map((rect, index)=>({ rect, at: targets[index] }))
                : [{ rect: whole, at: { x: 0, y: 0 } }];
            // A destination whose bytes the program can lock keeps them in
            // memory -- system memory, a managed texture's copy there, a
            // dynamic one: copied into on the GPU alone, a lock of it read what
            // was there before, and its unlock sent that up over the copy.
            // A managed source is copied from memory too: its copy there is the
            // one the program wrote, which a lock without a dirty update kept
            // from the GPU's (Wine's d3d8 add_dirty_rect_test).
            const lockable = to.Pool === D3DPOOL.SYSTEMMEM || to.Pool === D3DPOOL.MANAGED
                || (to.Usage & D3DUSAGE.DYNAMIC) !== 0 || from.Pool === D3DPOOL.MANAGED;
            if (renderer?.copySurface && !lockable
                && copies.every(copy=>
                    renderer.copySurface(source, copy.rect, destination, copy.at)))
            {
                out.moves = [];
                return D3D_OK;
            }
            // Recording for a device that draws elsewhere, there is no renderer
            // here to ask: the played one copies between two surfaces its GPU
            // holds, not one texture, and their guest bytes hold no pixels --
            // read back and moved here, a target's worth of bytes crossed for
            // nothing (as Direct3D 9's StretchRect).
            if (services.renderedElsewhere === true && !lockable
                && onGpu(source, from) && onGpu(destination, to) && source !== destination
                && !(source.container && source.container === destination.container))
            {
                out.moves = [];
                return D3D_OK;
            }
            const bytesPerPixel = FORMAT_INFO[from.Format].bytesPerPixel;
            const describeMoves = ()=>{
                out.moves = chosen && targets
                    ? chosen.map((rect, index)=>({
                        from: source.base + rect.top * pitchOf(from) + rect.left * bytesPerPixel,
                        to: destination.base + targets[index].y * pitchOf(to)
                            + targets[index].x * bytesPerPixel,
                        rowBytes: (rect.right - rect.left) * bytesPerPixel,
                        rows: rect.bottom - rect.top,
                        fromPitch: pitchOf(from),
                        toPitch: pitchOf(to),
                    }))
                    : [wholeSurfaceMove(source, destination)];
                // A texture level written this way is written as a lock writes
                // it, which is what the next UpdateTexture from it carries.
                for (const copy of copies)
                {
                    const part = {
                        left: copy.at.x, top: copy.at.y,
                        right: copy.at.x + copy.rect.right - copy.rect.left,
                        bottom: copy.at.y + copy.rect.bottom - copy.rect.top,
                    };
                    destination.noteWritten?.(part);
                    renderer?.markDirty(destination, part);
                }
                return D3D_OK;
            };
            // A render target's pixels are the GPU's, and its memory holds
            // nothing drawn: copied from there, a back buffer read back through
            // an image surface -- how a program samples what it drew -- was
            // black. They are read back first, as a lock of the target reads.
            const drawn = surfaceTypeOf(from) === SURFACE_TYPE.RENDER_TARGET;
            const coming = drawn ? targetPixels()?.readBack?.(source) ?? null : null;
            out.readBack = drawn && pictures.asked(source);
            return coming ? coming.then(describeMoves) : describeMoves();
        },

        /**
         * A target's picture did not come from the device this one is recorded for: the next
         * copy asks again.
         *
         * @param {any} surface
         */
        pictureLost: surface=>pictures.lost(surface),

        /**
         * Every level a system-memory texture and a device-memory one share.
         *
         * The source is system memory and the destination video memory: a
         * managed or scratch one is refused (Wine's test_update_texture_pool). A smaller
         * destination starts from the source level of its own size, the
         * source's larger levels skipped, and takes as many levels as it has.
         * Windows also accepts a destination whose size no source level has,
         * and one of another format; this layer carries the overlap of the
         * level it lines up by the larger side, and bytes only between formats
         * of one texel size, and says so.
         *
         * As with CopyRects, the moves are described rather than made.
         *
         * @param {any} source
         * @param {any} destination
         * @param {{ moves?: SurfaceMove[] }} [out]
         */
        UpdateTexture(source, destination, out = {}){
            if (!source || !destination)
            {
                return D3DERR_INVALIDCALL;
            }
            if (source.volume || destination.volume)
            {
                const update = volumeUpdate;
                const taken = source.volume && destination.volume && source !== destination
                    && source.pool === D3DPOOL.SYSTEMMEM && destination.pool === D3DPOOL.DEFAULT
                    // A smaller source is taken too, as a copy of what it has
                    // (Wine's test_update_volumetexture, case 6).
                    && update.between(source, destination);
                if (!taken)
                {
                    return D3DERR_INVALIDCALL;
                }
                if (update.overlapped)
                {
                    reportOnce('update-size', 'UpdateTexture between volumes with no level of'
                        + ' one size: they were carried where they overlap');
                }
                if (update.converted)
                {
                    reportOnce('update-format', 'UpdateTexture between volume formats of two'
                        + ' texel sizes carried nothing: the texels are not converted');
                }
                for (const volume of update.written)
                {
                    renderer?.markDirty(volume);
                }
                out.moves = update.moves;
                return D3D_OK;
            }
            const top = levelSurface(source, 0);
            const into = levelSurface(destination, 0);
            if (!top || !into)
            {
                return D3DERR_INVALIDCALL;
            }
            const from = describe(top);
            const to = describe(into);
            if (from.Pool !== D3DPOOL.SYSTEMMEM || to.Pool !== D3DPOOL.DEFAULT
                || (source.cube ?? false) !== (destination.cube ?? false)
                || from.Width < to.Width || from.Height < to.Height)
            {
                return D3DERR_INVALIDCALL;
            }
            const sourceLevels = source.levels ?? 1;
            const sizeAt = (/** @type {number} */ level)=>[
                Math.max(1, from.Width >>> level), Math.max(1, from.Height >>> level)];
            let skip = 0;
            const side = Math.max(to.Width, to.Height);
            while (skip < sourceLevels - 1 && Math.max(...sizeAt(skip)) > side)
            {
                skip++;
            }
            const [skippedWidth, skippedHeight] = sizeAt(skip);
            if (skippedWidth !== to.Width || skippedHeight !== to.Height)
            {
                reportOnce('update-size', `UpdateTexture into ${to.Width}x${to.Height}, a size`
                    + ` no level of the ${from.Width}x${from.Height} source has: its level`
                    + ` ${skip} was carried where the two overlap`);
            }
            const sameTexel = from.Format === to.Format
                || FORMAT_INFO[from.Format]?.bytesPerPixel === FORMAT_INFO[to.Format]?.bytesPerPixel
                    && !isCompressed(from.Format) && !isCompressed(to.Format);
            if (!sameTexel)
            {
                reportOnce('update-format', `UpdateTexture from format ${from.Format} into`
                    + ` ${to.Format} carried nothing: the texels are not converted`);
            }
            const update = levelsUpdate;
            update.begin();
            const levels = Math.min(sourceLevels - skip, destination.levels ?? 1);
            for (let face = 0; face < (source.cube ? 6 : 1); face++)
            {
                // What the face was written in since it was last carried, and
                // nothing more: an update of a source nobody touched moves nothing.
                const region = source.takeDirtyRegion?.(face) ?? null;
                for (let level = 0; level < (region && sameTexel ? levels : 0); level++)
                {
                    const one = levelSurface(source, skip + level, face);
                    const other = levelSurface(destination, level, face);
                    if (one && other)
                    {
                        update.carry(one, other, region, skip + level);
                        renderer?.markDirty(other, update.parts[update.count - 1]);
                        drew(other);
                    }
                }
            }
            update.end();
            out.moves = update.moves;
            return D3D_OK;
        },

        /**
         * The fixed-function transform and lighting of `vertices` vertices,
         * read under the vertex format or the declaration bound, from
         * `start`, into a vertex buffer from `destinationIndex`, in the format
         * the buffer was made with (Wine's d3d8 visual.c test_sysmem_draw). A
         * vertex shader would run in software here, which nothing does, so it
         * is refused.
         *
         * @param {number} start @param {number} destinationIndex @param {number} vertices
         * @param {any} destination @param {number} flags D3DPV
         */
        ProcessVertices(start, destinationIndex, vertices, destination, flags){
            const processing = device.stageProcessing;
            const attributes = (processing.fvf & POSITION_MASK) !== 0
                ? decodeFvf(processing.fvf).attributes
                    .map(attribute=>({ ...attribute, stream: 0 }))
                : processing.fixedFunctionLayout?.attributes ?? null;
            if (!destination || destination.type !== D3DRTYPE.VERTEXBUFFER)
            {
                return D3DERR_INVALIDCALL;
            }
            if (processing.vertexShader !== 0 || !services.guest)
            {
                reportOnce('process', processing.vertexShader !== 0
                    ? 'ProcessVertices through a vertex shader was refused: no shader runs on'
                        + ' the processor'
                    : 'ProcessVertices was refused: this build cannot write guest memory');
                return D3DERR_INVALIDCALL;
            }
            if (!attributes)
            {
                return D3DERR_INVALIDCALL;
            }
            return processStreams({
                guest: services.guest,
                model,
                attributes,
                streamAt: index=>{
                    const source = streams.get(index);
                    return source?.buffer && source.stride > 0
                        ? {
                            base: source.buffer.base,
                            stride: source.stride,
                            vertices: Math.floor(source.buffer.length / source.stride),
                        }
                        : null;
                },
                start, count: vertices, destination, destinationIndex, flags,
                destinationFvf: destination.fvf ?? 0,
                renderer,
            });
        },

        // --- shaders, which in this version are handles rather than objects ---

        /**
         * Creating a shader takes no reference on the device: a handle is not
         * an object, so there is nothing for the device to outlive. The new
         * shader is not bound either, whatever the documentation says.
         *
         * A declaration alone is a fixed-function vertex stage reading the
         * registers it loads. With a function, the function is a vs_1_x of
         * no newer version than the caps claim, naming no constant past the
         * file (Wine's d3d8 test_shader and test_unsupported_shaders).
         *
         * @param {ArrayLike<number> | null} declaration
         * @param {ArrayLike<number> | null} functionCode
         * @param {{ handle?: number }} out
         */
        CreateVertexShader(declaration, functionCode, out){
            if (!declaration)
            {
                return D3DERR_INVALIDCALL;
            }
            const declared = parseDeclaration(declaration);
            if (declared.error)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {Uint32Array | null} */
            let tokens = null;
            if (functionCode)
            {
                tokens = functionOf(functionCode);
                const read = readPassing(tokens);
                if (!withinVersion(read, SHADER_KIND.VERTEX, caps.vertexShaderVersion)
                    || !constantsWithin(read, vertexConstants.floats.length / 4))
                {
                    return D3DERR_INVALIDCALL;
                }
                // A register the shader reads that the declaration loads
                // nothing into is refused (Wine's d3d8 test_vshader_input).
                const loaded = new Set(declared.elements.map(registerOf));
                const unloaded = read.instructions.some(instruction=>
                    instruction.sources.some(operand=>operand.type === REGISTER.INPUT
                        && operand.relative === null && !loaded.has(operand.index)));
                if (unloaded)
                {
                    return D3DERR_INVALIDCALL;
                }
            }
            else if (!readableByFixedFunction(declared))
            {
                return D3DERR_INVALIDCALL;
            }
            const handle = nextHandle();
            vertexShaders.set(handle, tokens
                ? Object.assign(new ShaderFunction(tokens, readDeclared),
                    { handle, declaration: declared, layout: null })
                : { handle, declaration: declared, tokens: null, facts: null,
                    layout: fixedFunctionLayoutOf({ id: handle, elements: declared.elements }) });
            out.handle = handle;
            return D3D_OK;
        },

        /**
         * The declaration a shader was made with, token for token. A caller
         * with no buffer is told its size in bytes; one whose buffer is too
         * small is refused and told nothing (Wine's d3d8 test_shader).
         *
         * @param {number} handle
         * @param {{ bytes?: number, tokens?: Uint32Array }} out
         * @param {number | null} room  The caller's buffer in bytes, or null for none.
         */
        GetVertexShaderDeclaration(handle, out, room){
            const shader = vertexShaders.get(handle);
            return shader ? handOver(shader.declaration.tokens, out, room) : D3DERR_INVALIDCALL;
        },

        /**
         * The function a shader was made with, as `GetVertexShaderDeclaration`
         * hands its declaration over: nothing, for a declaration made alone.
         *
         * @param {number} handle
         * @param {{ bytes?: number, tokens?: Uint32Array }} out
         * @param {number | null} room
         */
        GetVertexShaderFunction(handle, out, room){
            const shader = vertexShaders.get(handle);
            return shader
                ? handOver(shader.tokens ?? new Uint32Array(0), out, room)
                : D3DERR_INVALIDCALL;
        },

        /**
         * Four floats a register, refused past the file. Recording, the
         * registers go into the block and the device keeps its own (Wine's
         * d3d8 test_shader_constant_apply).
         *
         * @param {number} register @param {ArrayLike<number>} values @param {number} registers
         */
        SetVertexShaderConstant(register, values, registers){
            return setConstants(vertexConstants, 'vertexConstants', register, values, registers);
        },

        /**
         * @param {number} register @param {number} registers
         * @param {{ values?: Float32Array }} out
         */
        GetVertexShaderConstant(register, registers, out){
            return vertexConstants.getF(register, registers, out);
        },

        /**
         * One DWORD, two meanings. A value with D3DFVF_RESERVED0 clear is a
         * vertex format and is stored verbatim -- a program reads back exactly
         * what it wrote. A value with the bit set names a created shader and
         * has to be one. Zero clears the binding.
         *
         * Which of the two is bound decides whether the vertex stage is fixed
         * function, and it is the only thing that decides it: the pixel shader
         * is a separate question, and a fixed-function vertex stage with a
         * pixel shader bound is an ordinary combination rather than a
         * contradiction.
         *
         * Setting a shader loads the constants its declaration carries.
         *
         * @param {number} handle
         */
        SetVertexShader(handle){
            if (isShaderHandle(handle) && !vertexShaders.has(handle))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.vertexShader = handle >>> 0;
                return D3D_OK;
            }
            for (const { register, values } of vertexShaders.get(handle)?.declaration.constants
                ?? [])
            {
                vertexConstants.setF(register, values, values.length / 4);
            }
            if (boundVertexShader !== handle >>> 0)
            {
                boundVertexShader = handle >>> 0;
                marks.shaders.raise();
            }
            return D3D_OK;
        },

        /** @param {{ handle?: number }} out */
        GetVertexShader(out){
            out.handle = boundVertexShader;
            return D3D_OK;
        },

        /**
         * Deleting the bound shader unbinds it; deleting any other leaves the
         * binding alone. A handle that is not live fails, which is what makes a
         * double delete an error rather than a no-op.
         *
         * @param {number} handle
         */
        DeleteVertexShader(handle){
            if (!vertexShaders.delete(handle))
            {
                return D3DERR_INVALIDCALL;
            }
            if (boundVertexShader === handle)
            {
                boundVertexShader = 0;
                marks.shaders.raise();
            }
            return D3D_OK;
        },

        /**
         * A ps_1_x of no newer version than the caps claim, naming none of
         * c8 on; like a vertex shader, it is not bound by being made (Wine's
         * d3d8 test_shader and test_unsupported_shaders).
         *
         * @param {ArrayLike<number> | null} functionCode
         * @param {{ handle?: number }} out
         */
        CreatePixelShader(functionCode, out){
            if (!functionCode)
            {
                return D3DERR_INVALIDCALL;
            }
            const tokens = functionOf(functionCode);
            const parsed = readPassing(tokens);
            if (!withinVersion(parsed, SHADER_KIND.PIXEL, caps.pixelShaderVersion)
                || !constantsWithin(parsed, PIXEL_CONSTANTS))
            {
                return D3DERR_INVALIDCALL;
            }
            const handle = nextHandle();
            pixelShaders.set(handle, Object.assign(new ShaderFunction(tokens), { handle }));
            out.handle = handle;
            return D3D_OK;
        },

        /**
         * @param {number} handle
         * @param {{ bytes?: number, tokens?: Uint32Array }} out
         * @param {number | null} room  See `GetVertexShaderDeclaration`.
         */
        GetPixelShaderFunction(handle, out, room){
            const shader = pixelShaders.get(handle);
            return shader ? handOver(shader.tokens, out, room) : D3DERR_INVALIDCALL;
        },

        /**
         * c0 to c7, recorded into a state block as the vertex shader's are.
         *
         * @param {number} register @param {ArrayLike<number>} values @param {number} registers
         */
        SetPixelShaderConstant(register, values, registers){
            return setConstants(pixelConstants, 'pixelConstants', register, values, registers);
        },

        /**
         * @param {number} register @param {number} registers
         * @param {{ values?: Float32Array }} out
         */
        GetPixelShaderConstant(register, registers, out){
            return pixelConstants.getF(register, registers, out);
        },

        /** @param {number} handle */
        SetPixelShader(handle){
            if (handle !== 0 && !pixelShaders.has(handle))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.pixelShader = handle >>> 0;
                return D3D_OK;
            }
            if (boundPixelShader !== handle >>> 0)
            {
                boundPixelShader = handle >>> 0;
                marks.shaders.raise();
            }
            return D3D_OK;
        },

        /** @param {{ handle?: number }} out */
        GetPixelShader(out){
            out.handle = boundPixelShader;
            return D3D_OK;
        },

        /** @param {number} handle */
        DeletePixelShader(handle){
            if (!pixelShaders.delete(handle))
            {
                return D3DERR_INVALIDCALL;
            }
            if (boundPixelShader === handle)
            {
                boundPixelShader = 0;
                marks.shaders.raise();
            }
            return D3D_OK;
        },

        /**
         * What the two stages are running, decided once here so that no caller
         * has to read the vertex shader handle and reach its own conclusion.
         * The two answers are independent: a draw can have a fixed-function
         * vertex stage and a programmable fragment stage at the same time, and
         * a flag that looks only at the vertex side drops the pixel shader.
         */
        get stageProcessing(){
            const handle = isShaderHandle(boundVertexShader);
            const shader = handle ? vertexShaders.get(boundVertexShader) ?? null : null;
            const programmed = shader?.tokens ? shader : null;
            // A vertex format draws through the fixed function's pixel stage
            // too, whatever 1.0 to 1.3 pixel shader is bound, as the drivers
            // of the shader-model-1 generation did (decisions.md A46); Wine and
            // later drivers run the bound shader over the fixed vertex stage.
            const bound = pixelShaders.get(boundPixelShader) ?? null;
            const fvfAlone = services.driverRules !== 'current' && !handle && bound !== null
                && bound.version.major === 1
                && bound.version.minor <= 3;
            const pixel = fvfAlone ? null : bound;
            // Asked for by every draw: the answer is kept while the bindings
            // and the shader objects they name are the ones it was made from.
            const held = heldProcessing;
            const { answer, program } = stages;
            if (held.known && held.vertexShader === boundVertexShader
                && held.pixelShader === boundPixelShader && held.shader === shader
                && held.pixel === pixel)
            {
                return answer;
            }
            // A handle naming no live shader -- a block applied after a
            // delete -- is a stage nothing can draw, so it has no program.
            const drawable = (!handle || shader) && (boundPixelShader === 0 || pixel || fvfAlone);
            held.vertexShader = boundVertexShader;
            held.pixelShader = boundPixelShader;
            held.shader = shader;
            held.pixel = pixel;
            held.known = true;
            answer.vertexShader = programmed || (handle && !shader) ? boundVertexShader : 0;
            answer.fvf = handle ? 0 : boundVertexShader;
            answer.fixedFunctionLayout = shader && !programmed ? shader.layout : null;
            answer.fixedFunctionVertex = !programmed;
            answer.pixelShader = fvfAlone ? 0 : boundPixelShader;
            answer.program = drawable && (programmed || pixel) ? program : null;
            if (answer.program)
            {
                program.vertexShader = programmed;
                program.vertexId = programmed?.handle ?? 0;
                program.pixelShader = pixel;
                program.pixelId = pixel?.handle ?? 0;
                // The declaration a handle carries, or the one its vertex format
                // spells; a format is never odd, so its number is never a handle's.
                program.declaration = shader ? shader.declaration.elements
                    : elementsOfFormat(boundVertexShader);
                program.declarationId = shader ? shader.handle : boundVertexShader;
            }
            return answer;
        },
    };

    // A GPU that is gone takes the device with it, beyond a reset.
    stopWatchingLoss = services.onDeviceLost?.(()=>device.injectDeviceLoss(false));
    makeWhole(storage, device, [
        'CreateAdditionalSwapChain', 'CreateTexture', 'CreateVolumeTexture',
        'CreateCubeTexture', 'CreateRenderTarget', 'CreateDepthStencilSurface',
        'CreateImageSurface', 'CreateVertexBuffer', 'CreateIndexBuffer',
    ]);
    ringDevice = device;
    if (services.renderedElsewhere === true)
    {
        ringDevice = settlingFirst(device, ()=>owed?.settle());
        // SetVertexShader sets the constants its declaration carries: it settles.
        owed = createOwedStates(D3D8_COMMANDS, ringDevice, {
            SetVertexShaderConstant: [vertexConstants.floats.length / 4, 4],
            SetPixelShaderConstant: [pixelConstants.floats.length / 4, 4],
        }, refusedCommand, [], { room: services.walkRoom, known(of, asks){
            if (!stream(0).buffer)
            {
                return false;
            }
            if (!asks && readsWrittenAlone())
            {
                return leavesFit(renderStates);
            }
            of.afresh();
            for (let k = 0; k < streamRecords.length; k++)
            {
                streamRecords[k].buffer && of.reads(streamRecords[k].index);
            }
            return tellKnown(asks ? services.sentFrom : undefined, streamRecords, indices,
                renderStates, of);
        },
        moves: ()=>bindingMoves });
    }
    return device;
}

/** @param {number} format @returns {boolean} a format this layer lays out, and a colour one */
function isColourFormat(format){
    return FORMAT_INFO[format]?.depth === false && !FORMAT_INFO[format].driver
        && !FORMAT_INFO[format].held;
}

/** @param {number} format */
function isDepthFormat(format){
    return FORMAT_INFO[format]?.depth === true && !FORMAT_INFO[format].driver;
}

/**
 * Which kind of surface a plain resource of this usage would be, or null for a
 * kind of resource this build does not make at all.
 *
 * @param {number} resourceType D3DRTYPE
 * @param {number} usage
 * @returns {string | null}
 */
function surfaceTypeOfUsage(resourceType, usage){
    if (resourceType !== D3DRTYPE.SURFACE)
    {
        return null;
    }
    if ((usage & D3DUSAGE.DEPTHSTENCIL) !== 0)
    {
        return SURFACE_TYPE.DEPTH_STENCIL;
    }
    return (usage & D3DUSAGE.RENDERTARGET) !== 0
        ? SURFACE_TYPE.RENDER_TARGET
        : SURFACE_TYPE.PLAIN;
}

/**
 * @param {{ Usage: number, Pool: number, Type: number }} desc
 * @returns {string} the SURFACE_TYPE the validity tables distinguish
 */
function surfaceTypeOf(desc){
    if ((desc.Usage & D3DUSAGE.DEPTHSTENCIL) !== 0)
    {
        return SURFACE_TYPE.DEPTH_STENCIL;
    }
    if ((desc.Usage & D3DUSAGE.RENDERTARGET) !== 0)
    {
        return SURFACE_TYPE.RENDER_TARGET;
    }
    return SURFACE_TYPE.PLAIN;
}

