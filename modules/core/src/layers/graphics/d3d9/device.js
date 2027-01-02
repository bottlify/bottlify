/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { saysLost } from '../d3d8/kept-format.js';
import { writeRecords } from '../../../system/records.js';
/**
 * The Direct3D 9 device.
 *
 * Most of the file models what a program can find out about a device without
 * drawing: whether a scene is open, what a state reads back as, what a resource
 * costs in references, and whether the device is still usable. All of it is
 * what a title checks on startup and between frames, and all of it is wrong in
 * a way that is invisible until much later if it is guessed at.
 *
 * Drawing is optional and is not this file's own. A device built with a backend
 * hands every clear, draw and present to the fixed-function renderer; one built
 * without keeps modelling what the program can observe, so a headless build
 * behaves and a pure-state test needs no GPU double. Either way this file
 * decides whether a call is legal, and only a legal one reaches the renderer.
 *
 * That renderer, and the two constant tables the draw path needs, live under
 * `../d3d8/` today. D3D8 and D3D9 drive one fixed-function pipeline with one
 * set of numbers, and a second copy of either would drift from the first with
 * nothing to say which had gone wrong; where they belong is a shared directory,
 * which is a move rather than a rewrite.
 *
 * What the renderer does not draw, this device refuses or reports. A shader is
 * created only when the device advertises the version it is written for, and
 * the version advertised is the one the renderer's translator builds a
 * pipeline from whole: a program that checks -- most do -- takes a path the
 * renderer draws, and one asking past it is told no at the create rather
 * than drawn wrong at every frame after it. A fixed-function draw through a
 * vertex declaration is drawn when the declaration describes a flexible
 * vertex format, and reported once when it does not.
 *
 * Three conventions run through the whole file:
 *
 * - **A method returns an HRESULT.** Anything else it produces is written into
 *   a record the caller supplies, the way the guest passes a pointer. That is
 *   not decoration: a failed call must leave that record alone, programs read
 *   it back without checking, and a model that returns values instead cannot
 *   express the difference.
 * - **Reference counting is the object model's, spelled `addRef`/`release`.**
 *   The Direct3D names stay on the Direct3D methods.
 * - **A state set while a block is recording goes into the block, not the
 *   device.** That is this version's rule, and it is the opposite of Direct3D
 *   8's: a program that turns lighting off between Begin and End reads it
 *   back as on until it applies the block.
 */

import { transformGuestRecords } from '../../../system/port.js';
import { visitRecords } from '../internal/guest-records.js';
import { GuestSpan, putBytes } from '../internal/guest-span.js';
import { TEXTURES_BY_POOL } from '../internal/held-by.js';
import { createFilled } from '../internal/recorded.js';
import { E_OUTOFMEMORY, createRoom, makeWhole } from '../internal/room.js';
import { createShares } from '../internal/sharing.js';
import { TargetPictures } from '../internal/target-pictures.js';
import { describedShare } from '../d3d10/sharing.js';
import {
    D3DERR_DEVICELOST, D3DERR_DEVICENOTRESET, D3DERR_DEVICEREMOVED, D3DERR_INVALIDCALL,
    S_PRESENT_OCCLUDED,
    D3DERR_NOTAVAILABLE,
    D3DERR_NOTFOUND, D3DFMT, D3DLIGHTTYPE, D3DOK_NOAUTOGEN, D3DPOOL, D3DRS, D3DRTYPE, D3DUSAGE,
    D3D_OK, FORMAT_INFO, SIMULTANEOUS_TARGETS, blockAligned, isCompressed, storageBytes,
    surfaceBytes, surfacePitch, videoPoolAllowed, holdsStencil,
} from './constants.js';
import { D3DCLEAR, D3DTS } from '../d3d8/constants.js';
import { createOwedStates, settlingFirst } from '../d3d8/owed-states.js';
import { IDENTITY, multiplyMatrices } from '../d3d8/matrix.js';
import { DrawMarks } from '../d3d8/draw-marks.js';
import { createStageProcessing } from '../d3d8/stage-processing.js';
import { vertexCountOf } from '../d3d8/primitives.js';
import { STAGE_COUNT } from '../d3d8/constants.js';
import { gpuFormatOf, srgbViewFormats } from '../d3d8/kept-format.js';
import { rendererOf } from '../internal/renderer-of.js';
import { WORD_COLOUR } from '../d3d8/word-colour.js';
import { copyLight, copyMaterial, createViewports, depthWordsOf, sameLight, sameMaterial,
    samePlane, sameViewport, writeLight, writeMaterial } from '../d3d8/state-values.js';
import { createDefaultStageStates } from '../d3d8/stagestates.js';
import { createDefaultRenderStates } from './renderstates.js';
import {
    BindingMap, HeldBindings, chainBytes, createReferenceCount, createSurface,
    createTexture, createVideoMemory, createVolumeTexture, packColour, packerOf, rectMoveOf,
    LevelsUpdate, pixelsInto, rebound, VolumeUpdate, writeFrontBuffer,
} from './resources.js';
import {
    SURFACE_TYPE, reportedBackBufferCount, validatePresentParameters, volumeCreateResult,
    volumeLevelCount,
} from './validity.js';
import { createAdditionalChain } from './swapchain.js';
import { commandSlot, runCommands } from './commands.js';
import { commandRefusals } from '../d3d8/commands.js';
import { validateStages } from '../d3d8/validity.js';
import { processStreams } from '../d3d8/process.js';
import {
    createIndexRanges, leavesFit, readsWrittenAlone,
    tellKnown, reportDynamicReads, reportProcessorReads,
} from '../d3d8/drawn.js';
import { DeviceBuffer } from '../d3d8/device-buffer.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { fullTarget, viewportState, wholeTarget } from '../webgpu/internal/viewport.js';
import { formatTraits } from '../webgpu/internal/textures.js';
import {
    D3DDECLUSAGE, MAX_STREAMS, createVertexDeclaration, elementsOfFvf, fixedFunctionLayoutOf,
    fvfOfElements, validateElements,
} from './declaration.js';
import {
    CONSTANT_FILE, SHADER_KIND, createConstantFile, createShader, readPassing, validateShader,
    versionOf,
} from './shader.js';
import { BOUND, D3DDMAPSAMPLER } from '../seam/block.js';
import {
    D3DSBT, applyRecord, captureRecord, createStateBlock, emptyRecord, fillRecord,
} from './stateblock.js';
import {
    D3DSAMP, D3DTSS9, SAMPLER_STATE_KEY, addDirect3D9StageDefaults, isSampler,
} from './samplerstates.js';
import { copyFloats } from '../../../system/floats.js';
import { unsignedOf } from '../../../system/kept-numbers.js';

/** What a call tells of its moves where nobody asks. @type {{ moves?: SurfaceMove[] }} */
const UNREAD = {};
/** Where a texture says which surface a level is, asked again for the next. */
const HELD_LEVEL = { surface: /** @type {any} */ (null) };
/** The larger side of a surface. @param {import('./resources.js').SurfaceDesc} desc */
const largerSide = desc=>Math.max(desc.Width, desc.Height);
/** Where a StretchRect's copy goes to, filled again by each. */
const STRETCHED_TO = { x: 0, y: 0 };
/** @type {any} */
const NONE_MOVED = Object.freeze([]);
/** The GPU made the copy: no bytes of the program's moved.
 * @param {{ moves?: SurfaceMove[] } | undefined} out */
const nothingMoved = out=>{
    if (out)
    {
        out.moves = NONE_MOVED;
    }
};

/** A clip plane never set. */
const NO_PLANE = new Float32Array(4);

/** D3DUSAGE_QUERY_SRGBREAD and D3DUSAGE_QUERY_SRGBWRITE, asked of CheckDeviceFormat. */
const USAGE_QUERY_SRGBREAD = 0x00010000;
const USAGE_QUERY_SRGBWRITE = 0x00040000;
/**
 * D3DUSAGE_QUERY_FILTER, whether a texture of the format is filtered by more
 * than D3DTEXF_POINT, and D3DUSAGE_QUERY_POSTPIXELSHADER_BLENDING, whether a
 * target of it takes what comes after the pixel shader: the blend, the alpha
 * test, fog and the colour write mask.
 */
const USAGE_QUERY_FILTER = 0x00020000;
const USAGE_QUERY_POSTPIXELSHADER_BLENDING = 0x00080000;
/** What a draw through a vertex format reads: stream zero alone. */
const STREAM_ZERO = Object.freeze([0]);
/** No declaration bound: neither one nor a format it was made from. */
const NO_DECLARATION = Object.freeze({ declaration: null, fvf: 0 });
/** No elements, and no streams past the first, without a list made for each draw. */
const NO_ELEMENTS = Object.freeze(/** @type {any[]} */ ([]));
const NO_STREAMS = Object.freeze(/** @type {number[]} */ ([]));

/** The three states a device is ever in, as far as a program can tell. */
export const DEVICE_STATE = Object.freeze({
    OK: 'ok',
    LOST: 'lost',
    NOT_RESET: 'notreset',
});

/**
 * The value a light's enable flag reads back as once it has been enabled. Not
 * one: the flag is written as a boolean and read back as this.
 */
export const LIGHT_ENABLED = 128;

/** D3DDEVTYPE. */
export const D3DDEVTYPE = Object.freeze({ HAL: 1, REF: 2, SW: 3, NULLREF: 4 });

/** The behaviour flags CreateDevice takes. */
export const D3DCREATE = Object.freeze({
    FPU_PRESERVE: 0x00000002,
    MULTITHREADED: 0x00000004,
    PUREDEVICE: 0x00000010,
    SOFTWARE_VERTEXPROCESSING: 0x00000020,
    HARDWARE_VERTEXPROCESSING: 0x00000040,
    MIXED_VERTEXPROCESSING: 0x00000080,
});

/** D3DQUERYTYPE, the two this device answers and the rest it names. */
export const D3DQUERYTYPE = Object.freeze({
    VCACHE: 4,
    RESOURCEMANAGER: 5,
    VERTEXSTATS: 6,
    EVENT: 8,
    OCCLUSION: 9,
    TIMESTAMP: 10,
    TIMESTAMPDISJOINT: 11,
    TIMESTAMPFREQ: 12,
    PIPELINETIMINGS: 13,
    INTERFACETIMINGS: 14,
    VERTEXTIMINGS: 15,
    PIXELTIMINGS: 16,
    BANDWIDTHTIMINGS: 17,
    CACHEUTILIZATION: 18,
});

/** D3DISSUE flags. */
export const D3DISSUE = Object.freeze({ END: 1, BEGIN: 2 });

/** D3DGETDATA_FLUSH: send what was issued to the GPU. */
const D3DGETDATA_FLUSH = 1;

/**
 * D3DTEXF_LINEAR: a stretch filtered between texels; POINT and NONE take the
 * nearest. It is the last filter StretchRect accepts: ANISOTROPIC and the
 * rest are refused (Wine's d3d9 stretchrect_test).
 */
const D3DTEXF_LINEAR = 2;

/** D3DSTREAMSOURCE_INDEXEDDATA and D3DSTREAMSOURCE_INSTANCEDATA. */
const STREAMSOURCE_INDEXEDDATA = 0x40000000;
const STREAMSOURCE_INSTANCEDATA = 0x80000000;

/** The numbers this version's stage and sampler state types take. */
const STAGE_STATE_TYPES = new Set(/** @type {number[]} */ (Object.values(D3DTSS9)));
const SAMPLER_STATE_TYPES = new Set(/** @type {number[]} */ (Object.values(D3DSAMP)));


/** S_FALSE: a query whose answer is not ready yet. */
const S_FALSE = 1;

/** What GetAvailableTextureMem reports, rounded the way the call always is. */
const AVAILABLE_TEXTURE_MEMORY = 256 << 20;

/** How many entries each channel of a gamma ramp has. */
const GAMMA_RAMP_ENTRIES = 256;

/** A palette: 256 entries of PALETTEENTRY, four bytes each. */
export const PALETTE_BYTES = 256 * 4;

/** @typedef {Pick<import('../../cache/scratch.js').Held, 'bytes' | 'release'>} Palette */

/**
 * @param {DeviceServices['holds']} holds
 * @returns {Palette | null}
 */
function paletteStorage(holds){
    if (!holds)
    {
        // A standalone state-only device can be built without a run.
        return { bytes: new Uint8Array(PALETTE_BYTES), release(){} };
    }
    try
    {
        return holds('d3d/palette', PALETTE_BYTES);
    }
    catch (e){
        if (/** @type {any} */ (e)?.name !== 'NoRoom')
        {
            throw e;
        }
        return null;
    }
}

/** @param {boolean} opaque @param {number} offset @param {Uint8Array} part */
function opaquePalette(opaque, offset, part){
    for (let at = 3 - (offset & 3); opaque && at < part.length; at += 4)
    {
        opaque = part[at] === 0xff;
    }
    return opaque;
}

/**
 * Whether a side of a copy of blocks takes whole ones, or a part of one that ends where both
 * surfaces do.
 *
 * @param {number} block @param {number} start @param {number} end @param {number} size
 * @param {number} into @param {number} intoSize
 */
const blocksFit = (block, start, end, size, into, intoSize)=>start % block === 0
    && into % block === 0 && ((end - start) % block === 0
        || (end === size && into + end - start === intoSize));

const succeeded = ()=>D3D_OK;

/** @param {Rect} rect @param {any} desc */
const isWhole = (rect, desc)=>rect.left === 0 && rect.top === 0 && rect.right === desc.Width
    && rect.bottom === desc.Height;

/**
 * A query's count, where the program has room for it.
 *
 * @param {{ value?: number } | null} out @param {number} size @param {number} value
 */
const queryAnswered = (out, size, value)=>{
    if (out && size > 0)
    {
        out.value = value;
    }
    return D3D_OK;
};
/**
 * @param {Promise<number>} settled @param {{ value?: number } | null} out @param {number} size
 */
const answeredLater = (settled, out, size)=>settled.then(value=>queryAnswered(out, size, value));

/**
 * The texture palettes a program sets, by number, and which one is current.
 *
 * Nothing here is palettised, so no draw reads one; they are kept because a
 * program sets them and reads them back regardless. A device that does not
 * claim D3DPTEXTURECAPS_ALPHAPALETTE takes an entry only with its peFlags at
 * 0xff, fully opaque (Wine's d3d8 and d3d9 test_set_palette).
 * @param {DeviceServices['holds']} [holds]
 */
export function createPalettes(holds){
    /** @type {Map<number, Palette>} */
    const palettes = new Map();
    let current = 0;
    return {
        /**
         * @param {number} number
         * @param {import('../internal/guest-span.js').ByteSource} entries  256 PALETTEENTRY.
         */
        SetPaletteEntries(number, entries){
            if (!entries || entries.length !== PALETTE_BYTES)
            {
                return D3DERR_INVALIDCALL;
            }
            let next = paletteStorage(holds);
            if (!next)
            {
                // Invalid input is still INVALIDCALL when the cache is full.
                const opaque = entries instanceof GuestSpan
                    ? entries.guest.foldBytes(entries.address, entries.length, opaquePalette, true)
                    : opaquePalette(true, 0, entries);
                return opaque ? E_OUTOFMEMORY : D3DERR_INVALIDCALL;
            }
            try
            {
                // A late guest fault or a rejected alpha leaves the old colours intact.
                putBytes(next.bytes, 0, entries);
                if (!opaquePalette(true, 0, next.bytes))
                {
                    return D3DERR_INVALIDCALL;
                }
                const key = number >>> 0;
                const previous = palettes.get(key);
                palettes.set(key, next);
                next = null;
                previous?.release();
                return D3D_OK;
            }
            finally
            {
                next?.release();
            }
        },

        releasePalettes(){
            for (const held of palettes.values())
            {
                held.release();
            }
            palettes.clear();
        },

        /**
         * @param {number} number
         * @param {{ entries?: Uint8Array }} out
         */
        GetPaletteEntries(number, out){
            const held = palettes.get(number >>> 0);
            if (!held)
            {
                return D3DERR_INVALIDCALL;
            }
            out.entries = Uint8Array.from(held.bytes);
            return D3D_OK;
        },

        /** @param {number} number */
        SetCurrentTexturePalette(number){
            current = number >>> 0;
            return D3D_OK;
        },

        /** @param {{ number?: number }} out */
        GetCurrentTexturePalette(out){
            out.number = current;
            return D3D_OK;
        },
    };
}

/**
 * @typedef {Object} DeviceCaps
 * @property {number} maxPointSize     Decides the POINTSIZE_MAX default.
 * @property {boolean} depthTexture2d  Whether depth formats are usable as textures,
 * @property {boolean} depthCube       as cube maps,
 * @property {boolean} depthPlain      and as offscreen plain surfaces.
 * @property {number} [videoMemory]  Bytes GetAvailableTextureMem reports: the card's
 *           memory as the graphics layer gives every API.
 * @property {boolean} [astcTextures]  Whether it keeps them as ASTC's, having no BC
 * @property {boolean} [compressedTextures]  Whether an upload keeps DXT blocks as BC
 *           on the GPU (true) or decodes them to `bgra8unorm` (false); every DXT
 *           format is creatable either way.
 * @property {{ major: number, minor: number }} vertexShaderVersion
 *     The highest vertex shader a create accepts, which is the highest the
 *     renderer's translator builds a pipeline from.
 * @property {{ major: number, minor: number }} pixelShaderVersion
 * @property {number} maxUserClipPlanes
 * @property {number} maxActiveLights
 * @property {number} maxTextureWidth
 * @property {number} maxTextureHeight
 * @property {number} maxVolumeExtent
 * @property {number} maxAnisotropy
 * @property {number} maxPrimitiveCount
 * @property {number} maxVertexIndex
 * @property {number} maxStreamStride
 * @property {number} maxTextureBlendStages
 * @property {number} maxSimultaneousTextures
 * @property {number} maxVertexBlendMatrices
 * @property {number} maxVertexBlendMatrixIndex
 * @property {number} maxVertexW
 * @property {readonly string[]} driverFormats  The drivers' own formats it has (`FORMAT_INFO`).
 * @property {boolean} [fullscreenGamma]
 *     Whether a full-screen device's gamma ramp reaches the picture, which
 *     D3DCAPS2_FULLSCREENGAMMA claims. Decided by the display, not asked for.
 */

/** @type {DeviceCaps} */
export const DEFAULT_CAPS = Object.freeze({
    maxPointSize: 64.0,
    driverFormats: Object.freeze(['INTZ', 'NULL']),
    // A shadow map: a depth texture drawn into as the depth buffer and
    // sampled as the comparison of a reference with what it holds (Wine's
    // d3d9 visual.c shadow_test), in the depth formats the table knows: D16,
    // D24X8 and D24S8, the era's hardware ones. Not a cube map.
    depthTexture2d: true,
    compressedTextures: false,
    astcTextures: false,
    depthCube: false,
    depthPlain: false,
    // Model 3, which the translator turns into a pipeline whole: predication,
    // subroutines, indexed outputs and vertex texture reads among it, held
    // to the reference machine by the shader gate.
    vertexShaderVersion: Object.freeze({ major: 3, minor: 0 }),
    pixelShaderVersion: Object.freeze({ major: 3, minor: 0 }),
    // None: the renderer clips against no user plane, and a plane a program
    // sets and finds not clipping is worse than a plane it is refused.
    maxUserClipPlanes: 6,
    maxActiveLights: 8,
    maxTextureWidth: 4096,
    maxTextureHeight: 4096,
    maxVolumeExtent: 256,
    // WebGPU's ceiling for a sampler's maxAnisotropy.
    maxAnisotropy: 16,
    maxPrimitiveCount: 0xffff,
    // Thirty-two-bit indices are read, so the highest index is not sixteen bits.
    maxVertexIndex: 0x00ffffff,
    maxStreamStride: 256,
    maxTextureBlendStages: 8,
    maxSimultaneousTextures: 8,
    maxVertexBlendMatrices: 4,
    maxVertexBlendMatrixIndex: 255,
    maxVertexW: 1e10,
});

/**
 * @typedef {Object} Light
 * @property {number} Type
 * @property {{ r: number, g: number, b: number, a: number }} Diffuse
 * @property {{ r: number, g: number, b: number, a: number }} Specular
 * @property {{ r: number, g: number, b: number, a: number }} Ambient
 * @property {{ x: number, y: number, z: number }} Position
 * @property {{ x: number, y: number, z: number }} Direction
 * @property {number} Range
 * @property {number} Falloff
 * @property {number} Attenuation0
 * @property {number} Attenuation1
 * @property {number} Attenuation2
 * @property {number} Theta
 * @property {number} Phi
 */

/**
 * What a light holds before anything has been written into it -- which is not
 * what an unwritten light reads back as. There is no such thing: reading a
 * light index that was never written fails. This is the record enabling one
 * brings into existence.
 *
 * @returns {Light}
 */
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
 * Not all zeros, which is what an unseeded structure would be. Geometry that
 * never calls SetMaterial and carries no vertex colour takes every term from
 * here, so a black default lights it to black -- and the whole model
 * disappears while every state a program can read back still says what it
 * expects. The ambient term costs nothing by default because D3DRS_AMBIENT
 * starts black; it matters the moment a program sets one.
 */
function defaultMaterial(){
    const white = ()=>({ r: 1, g: 1, b: 1, a: 1 });
    const black = ()=>({ r: 0, g: 0, b: 0, a: 0 });
    return { Diffuse: white(), Ambient: white(), Specular: black(), Emissive: black(), Power: 0 };
}

/**
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * @typedef {Object} GammaRamp
 * @property {Uint16Array} red
 * @property {Uint16Array} green
 * @property {Uint16Array} blue
 */

/**
 * A guest D3DGAMMARAMP fills the device's three channels in one pass.
 * Direct device callers keep ownership of their channel arrays.
 *
 * @param {GammaRamp | import('../internal/guest-span.js').ByteSource} ramp @returns {GammaRamp}
 */
export function copyGammaRamp(ramp){
    if (!(ramp instanceof GuestSpan) && !(ramp instanceof Uint8Array))
    {
        return {
            red: Uint16Array.from(ramp.red),
            green: Uint16Array.from(ramp.green),
            blue: Uint16Array.from(ramp.blue),
        };
    }
    const words = new Uint16Array(GAMMA_RAMP_ENTRIES * 3);
    putBytes(new Uint8Array(words.buffer), 0, ramp);
    return {
        red: words.subarray(0, GAMMA_RAMP_ENTRIES),
        green: words.subarray(GAMMA_RAMP_ENTRIES, GAMMA_RAMP_ENTRIES * 2),
        blue: words.subarray(GAMMA_RAMP_ENTRIES * 2),
    };
}

/** @returns {GammaRamp} the identity ramp: each entry is its own index, scaled to sixteen bits */
function identityRamp(){
    const channel = ()=>Uint16Array.from({ length: GAMMA_RAMP_ENTRIES }, (_, i)=>i * 257);
    return { red: channel(), green: channel(), blue: channel() };
}

/**
 * @param {import("./validity.js").PresentParameters} parameters
 * @returns {import("./validity.js").PresentParameters}
 */
function normalisePresentParameters(parameters){
    return {
        swapEffect: parameters.swapEffect,
        backBufferCount: reportedBackBufferCount(parameters),
        windowed: parameters.windowed ?? true,
        backBufferWidth: parameters.backBufferWidth ?? 640,
        backBufferHeight: parameters.backBufferHeight ?? 480,
        backBufferFormat: parameters.backBufferFormat ?? D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: parameters.enableAutoDepthStencil ?? false,
        autoDepthStencilFormat: parameters.autoDepthStencilFormat ?? D3DFMT.D24S8,
        lockableBackBuffer: parameters.lockableBackBuffer === true,
        hDeviceWindow: parameters.hDeviceWindow ?? 0,
        flags: parameters.flags ?? 0,
        presentationInterval: parameters.presentationInterval ?? 0,
    };
}

/** @param {number} format */
const isColourFormat = format=>FORMAT_INFO[format] !== undefined && !FORMAT_INFO[format].depth;

/**
 * The same layout with or without its alpha: A8R8G8B8 for X8R8G8B8 and back. @type {Map<number,
 * number>}
 */
const ALPHA_TWINS = new Map([
    [D3DFMT.A8R8G8B8, D3DFMT.X8R8G8B8], [D3DFMT.X8R8G8B8, D3DFMT.A8R8G8B8],
    [D3DFMT.A1R5G5B5, D3DFMT.X1R5G5B5], [D3DFMT.X1R5G5B5, D3DFMT.A1R5G5B5],
    [D3DFMT.A4R4G4B4, D3DFMT.X4R4G4B4], [D3DFMT.X4R4G4B4, D3DFMT.A4R4G4B4],
]);
/** @param {number} format @returns {number | undefined} */
const alphaTwin = format=>ALPHA_TWINS.get(format);

/** The formats a display can be in. @type {ReadonlySet<number>} */
const DISPLAY_FORMATS = new Set(/** @type {number[]} */ ([D3DFMT.R5G6B5, D3DFMT.X1R5G5B5,
    D3DFMT.X8R8G8B8, D3DFMT.A2R10G10B10]));
/**
 * The display formats the adapter lists modes in: 32-bit and 16-bit.
 *
 * @type {ReadonlySet<number>}
 */
export const DISPLAY_MODE_FORMATS = new Set(/** @type {number[]} */ ([D3DFMT.X8R8G8B8,
    D3DFMT.R5G6B5]));
/**
 * The colour formats StretchRect converts between in guest bytes, each
 * pixel through its D3DCOLOR (`WORD_COLOUR`, `packerOf`).
 */
const CONVERTED =
    new Set(/** @type {number[]} */ ([D3DFMT.A8R8G8B8, D3DFMT.X8R8G8B8, D3DFMT.R5G6B5,
        D3DFMT.A1R5G5B5,
        D3DFMT.X1R5G5B5, D3DFMT.A4R4G4B4, D3DFMT.X4R4G4B4]));
/** @param {number} format */
const isDepthFormat = format=>FORMAT_INFO[format] !== undefined && FORMAT_INFO[format].depth;

/**
 * @typedef {DeviceServices & { storage: ReturnType<typeof createRoom>,
 *     sharing: import('../internal/sharing.js').Sharing }} HeldServices
 *     `storage`: where what a root's devices make keeps its bytes.
 */

/**
 * @typedef {Object} DeviceServices
 *     Everything a device needs from outside itself. All of it is optional, and
 *     a device given none of it draws nothing while still answering every
 *     question about its own state.
 * @property {() => void} [gone]  told as the object that makes devices is let go of for
 *     good, by the program and by every device of it
 * @property {any} [backend]
 * @property {typeof import('../d3d8/render.js').createRenderer} [direct3dRenderer]
 *     What draws through the backend, required with one: a device whose drawing is another's
 *     has neither.
 *     What draws. Its absence is what makes a headless build work.
 * @property {import('../../../system/port.js').Port} [guest]
 *     The program's memory. Required alongside a backend: the bytes a draw
 *     reads are the guest's; a fill or a copy between surfaces writes there.
 * @property {(address: number, length: number) => (import('../webgpu/internal/changed.js').Watch | null)} [watchWrites]
 *     Which pages of a range were written since a look: what a dynamic buffer
 *     uploads, compared against nothing. Absent where nothing can say.
 * @property {(address: number, length: number) => number | null} [lastWrite]
 *     The number of the last write to a range's pages, another after any.
 * @property {import('../d3d8/drawn.js').IndexReads} [indexReads]  Counted into.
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
 *     Where a resource's storage goes. It has to be memory the guest can write
 *     through, because a lock hands the program this address and the unlock
 *     reads back exactly what it wrote there. Cleared unless `cleared` is
 *     false, for bytes nobody reads before they are written (`storageFor`).
 * @property {(address: number)=>void} [free]
 * @property {(api: string, detail: string, severity?: 'loss')=>void} [divergence]
 *     Where "this call succeeded and did not do all of what it promises" goes.
 * @property {boolean} [keepsFloat32]  Whether the GPU keeps 32-bit floats whole, where the
 *     renderer is another's: else its `backend` says.
 * @property {boolean} [dumpDraws]
 * @property {number} [dumpEvery]
 * @property {{ dumpFrames: number }} [liveDump]
 *     Set on a running program to have its next frames with draws written
 *     down as `dumpDraws` writes them; counts down as they are.
 * @property {number} [maxDraws]
 * @property {string} [skipTexture]
 * @property {string} [probeTexture]
 * @property {boolean} [fog]
 * @property {import('../internal/texel-store.js').TexelCache | null} [texelCache]  The
 *     renderer's (`createRenderer`).
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held} [holds]
 *     The renderer's (`createRenderer`).
 * @property {import('../internal/sharing.js').Sharing} [sharing]  What the root shares with
 *     the process's others; with none given, what its own devices share.
 * @property {(name: string) => import('../../cache/scratch.js').Scratch} [scratches]  The
 *     renderer's (`createRenderer`).
 * @property {'legacy' | 'current'} [driverRules]  The renderer's (`createRenderer`).
 * @property {boolean} [rectangleBump]  The renderer's (`createRenderer`).
 * @property {boolean} [keepConstantBlocks]  The renderer's (`createRenderer`).
 * @property {boolean} [keepSampled]  The renderer's, as well.
 * @property {boolean} [keepStates]  The renderer's, as well.
 * @property {boolean} [verifyDynamic]  The renderer's (`createRenderer`).
 * @property {boolean} [drawsNothing]  Nothing is drawn on purpose (the graphics
 *     setting `draw: false`): an occlusion query without a renderer counts every
 *     pixel of the target rather than none, and a copy between two surfaces whose
 *     pixels only a GPU would hold moves nothing.
 * @property {boolean} [mips]
 * @property {(watcher: () => void) => () => void} [onDeviceLost]
 *     Calls the watcher once the GPU underneath is gone for good, at once if it
 *     already is; returns how to stop watching. Absent, the GPU never goes.
 * @property {import('../webgpu/internal/presenter.js').DisplayGamma} [gamma]
 *     Where a full-screen device's gamma ramp reaches the picture. Absent, a
 *     ramp is kept and read back only.
 * @property {boolean} [countsInGuest]  Whether the side that draws writes occlusion counts
 *     into the guest's query blocks itself (`storeCount` there).
 * @property {(block: number, measurement: number, count: number) => void} [storeCount]
 *     Writes a count into a query's block in guest memory, for the measurement it
 *     was made for only (`QUERY`, `COUNT_STATE`).
 * @property {() => void} [occlusionCounted]
 *     Told whenever an occlusion count has come back from the GPU: where the
 *     program is told counts across a thread, so they can go to it unasked.
 * @property {import('../webgpu/internal/latency.js').FrameBound} [frames]
 *     Told of every frame a present queues; what it answers is what the
 *     present waits on before it answers the program. Absent, a present never
 *     waits.
 * @property {boolean} [extendedVertexFloats]  Rust owns an additional SWVP float bank.
 * @property {boolean} [renderedElsewhere]  the device records for one that draws in
 *     another thread, which makes the GPU's copies there
 * @property {(address: number, length: number) => void} [drawReads]  what the processor of a
 *     device that draws elsewhere reads to make a draw (`drawn.js` reportProcessorReads)
 * @property {(device: any, guest: any, model: any, ...args: any[]) => number} [processRecorded]
 *     Optional synchronous vertex processor for a device recording for a worker.
 * @property {(buffer: any, at: number) => { low: number, high: number } | null} [sentFrom]
 *     the bytes of a dynamic buffer around one that `drawsFrom` or an unlock told of since they
 *     were written
 * @property {(words: number) => import('../remote/ring-walk.js').WalkRoom} [walkRoom]
 * @property {(buffer: any, from: number, to: number) => boolean | void} [drawsFrom]
 *     Told the bytes of each dynamic buffer a draw reads (`drawn.js`), by a
 *     device that records for one drawing elsewhere, which has to be sent
 *     what the program wrote there after the unlock.
 * @property {boolean} [takesSources]  whoever draws takes an update of a texture nobody can lock
 *     from the memory it comes from, and the texture is made with no storage (`kept`)
 * @property {(address: number, length: number) => void} [updatesFrom]  told that memory, by a
 *     device that records for one drawing elsewhere
 * @property {(texture: any, base: number) => void} [redirtied]  `TextureOptions`'
 * @property {(address: number, length: number, buffer: any) => void} [leftStorage]
 *     Told of a storage a buffer moved off (`storages.js`), by a device that
 *     records for one drawing elsewhere: what was lent of it is claimed before
 *     the program may write there again.
 */

/**
 * @typedef {Object} CreationParameters
 * @property {number} AdapterOrdinal
 * @property {number} DeviceType
 * @property {number} hFocusWindow
 * @property {number} BehaviorFlags
 */

/** The targets past the first while none is bound. @type {readonly any[]} */
const NO_TARGETS = Object.freeze([]);

/** The RGB formats a device converts between (`CheckDeviceFormatConversion`). */
/** @type {Set<number>} */
const CONVERTED_RGB = new Set([D3DFMT.A8R8G8B8, D3DFMT.X8R8G8B8, D3DFMT.R5G6B5, D3DFMT.X1R5G5B5,
    D3DFMT.A1R5G5B5, D3DFMT.A4R4G4B4, D3DFMT.X4R4G4B4, D3DFMT.A2R10G10B10]);

/**
 * The object a program gets from Direct3DCreate9. It exists here for one
 * reason: device creation can fail on its parameters, and the caller has to be
 * able to see that failure without already holding a device.
 *
 * @param {Partial<DeviceCaps> & DeviceServices} [options]
 */
export function createDirect3D9(options = {}){
    const {
        backend, direct3dRenderer, guest, createSampler, allocate: guestMemory,
        free: giveBack, divergence, keepsFloat32,
        dumpDraws, dumpEvery, liveDump, maxDraws, skipTexture,
        probeTexture, fog, mips, driverRules, onDeviceLost, gamma, frames, renderedElsewhere,
        occlusionCounted, countsInGuest, storeCount,
        drawsFrom, sentFrom, walkRoom, drawReads, updatesFrom, takesSources, leftStorage,
        redirtied, rectangleBump,
        drawsNothing,
        processRecorded, extendedVertexFloats,
        watchWrites, lastWrite, indexReads, tookIn, handed, readHanded, takers,
        keepConstantBlocks, keepSampled, keepStates, verifyDynamic, texelCache, scratches, holds,
        sharing = createShares().of(0, options.backend), gone, ...caps
    } = options;
    /** @type {DeviceCaps} */
    const resolved = { ...DEFAULT_CAPS, ...caps, fullscreenGamma: gamma?.applies() === true };
    /** @type {HeldServices} */
    const services = {
        backend, direct3dRenderer, guest, createSampler, allocate: guestMemory,
        free: giveBack, divergence, keepsFloat32, dumpDraws, dumpEvery,
        liveDump, maxDraws, skipTexture,
        probeTexture, fog, mips, driverRules, onDeviceLost, gamma, frames, renderedElsewhere,
        occlusionCounted, countsInGuest, storeCount,
        drawsFrom, sentFrom, walkRoom, drawReads, updatesFrom, takesSources, leftStorage,
        redirtied, rectangleBump,
        drawsNothing,
        processRecorded, extendedVertexFloats,
        watchWrites, lastWrite, indexReads, tookIn, handed, readHanded, takers,
        keepConstantBlocks, keepSampled, keepStates, verifyDynamic, texelCache, scratches, holds,
        sharing,
        storage: createRoom({ allocate: guestMemory, free: giveBack,
            lost: detail=>divergence?.('Direct3D 9', detail, 'loss') }),
    };
    if (backend && !guest)
    {
        throw new Error('graphics/d3d9: a device that draws needs the guest\'s memory as well as a'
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
         * Whether a resource of this kind could be made in this format, from
         * the same table the creates consult, so that a program told yes here
         * is told yes there.
         *
         * @param {number} usage
         * @param {number} resourceType  D3DRTYPE
         * @param {number} format
         * @param {number} [adapterFormat]  The display format asked about.
         * @returns {number} D3D_OK, D3DERR_NOTAVAILABLE, or D3DERR_INVALIDCALL for
         *     no adapter format at all
         */
        CheckDeviceFormat(usage, resourceType, format, adapterFormat = D3DFMT.X8R8G8B8){
            // Asked against no display format at all, the question is not
            // one (Wine's test_check_device_format: D3DFMT_UNKNOWN).
            if (adapterFormat === D3DFMT.UNKNOWN)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!DISPLAY_FORMATS.has(adapterFormat))
            {
                return D3DERR_NOTAVAILABLE;
            }
            // A buffer has no format to ask about: the question is not one.
            if (resourceType === D3DRTYPE.VERTEXBUFFER || resourceType === D3DRTYPE.INDEXBUFFER)
            {
                return D3DERR_INVALIDCALL;
            }
            const info = FORMAT_INFO[format];
            if (!info || info.video)
            {
                return D3DERR_NOTAVAILABLE;
            }
            // A driver's own format is one kind of resource, on a card that has it: INTZ a
            // depth texture, which no sampler filters, NULL a target, a texture's or its own
            // (Wine's d3d9 test_surface_format_null).
            if (info.driver)
            {
                const kind = resourceType === D3DRTYPE.TEXTURE
                    || (!info.depth && resourceType === D3DRTYPE.SURFACE);
                const as = info.depth ? D3DUSAGE.DEPTHSTENCIL : D3DUSAGE.RENDERTARGET;
                return resolved.driverFormats.includes(info.driver) && kind && usage === as
                    ? D3D_OK : D3DERR_NOTAVAILABLE;
            }
            // D3DUSAGE_QUERY_SRGBREAD and _SRGBWRITE: the eight-bit and DXT
            // formats, whose GPU surface has an sRGB twin a stage reads
            // through (D3DSAMP_SRGBTEXTURE) and whose target a shader writes
            // encoded (D3DRS_SRGBWRITEENABLE); a floating-point one is neither.
            if ((usage & (USAGE_QUERY_SRGBREAD | USAGE_QUERY_SRGBWRITE)) !== 0
                && (info.depth || srgbViewFormats(gpuFormatOf(format, 4, 4, true)).length === 0))
            {
                return D3DERR_NOTAVAILABLE;
            }
            // A plain surface is written encoded only as a target (Wine's
            // test_check_device_format).
            if ((usage & USAGE_QUERY_SRGBWRITE) !== 0 && resourceType === D3DRTYPE.SURFACE
                && (usage & D3DUSAGE.RENDERTARGET) === 0)
            {
                return D3DERR_NOTAVAILABLE;
            }
            // Answered by what the WebGPU format the surface is made in does,
            // not by what a card of the era did with the format: A32B32G32R32F
            // narrowed to half floats is filtered and blended, where an
            // unfiltered answer would only send a program to filter it by hand.
            // A depth format's filter answer is left as it was; nothing blends
            // into one.
            const traits = info.depth ? null : formatTraits(gpuFormatOf(format, 4, 4, true));
            if ((usage & USAGE_QUERY_FILTER) !== 0 && traits && !traits.filterable)
            {
                return D3DERR_NOTAVAILABLE;
            }
            if ((usage & USAGE_QUERY_POSTPIXELSHADER_BLENDING) !== 0 && !traits?.blendable)
            {
                return D3DERR_NOTAVAILABLE;
            }
            const wantsTarget = (usage & D3DUSAGE.RENDERTARGET) !== 0;
            const wantsDepth = (usage & D3DUSAGE.DEPTHSTENCIL) !== 0;
            // Wine's d3d9 test_mipmap_gen: never for a dynamic texture, and
            // for a format no level is drawn into the texture is made
            // without them, which D3DOK_NOAUTOGEN says.
            if ((usage & D3DUSAGE.AUTOGENMIPMAP) !== 0)
            {
                if ((usage & D3DUSAGE.DYNAMIC) !== 0
                    || (resourceType !== D3DRTYPE.TEXTURE && resourceType !== D3DRTYPE.CUBETEXTURE))
                {
                    return D3DERR_NOTAVAILABLE;
                }
                const plain = root.CheckDeviceFormat(usage & ~D3DUSAGE.AUTOGENMIPMAP,
                    resourceType, format);
                return plain === D3D_OK && !generatesMips(format) ? D3DOK_NOAUTOGEN : plain;
            }
            // Legal on every device of the era regardless of `compressedTextures`,
            // which only chooses how a created texture's bytes travel to the
            // GPU; nothing draws into blocks, so a target or depth usage is
            // still refused.
            if ((isCompressed(format) || info.signed) && (wantsTarget || wantsDepth))
            {
                return D3DERR_NOTAVAILABLE;
            }
            switch (resourceType)
            {
                case D3DRTYPE.TEXTURE:
                    return (info.depth ? resolved.depthTexture2d && !wantsTarget : !wantsDepth)
                        ? D3D_OK
                        : D3DERR_NOTAVAILABLE;
                case D3DRTYPE.CUBETEXTURE:
                    return (info.depth ? resolved.depthCube && !wantsTarget : !wantsDepth)
                        ? D3D_OK
                        : D3DERR_NOTAVAILABLE;
                // A volume is sampled, never drawn into, and never made in
                // blocks here.
                case D3DRTYPE.VOLUMETEXTURE:
                    return !info.depth && !isCompressed(format) && !wantsTarget && !wantsDepth
                        ? D3D_OK
                        : D3DERR_NOTAVAILABLE;
                case D3DRTYPE.SURFACE:
                    if (wantsTarget)
                    {
                        return info.depth ? D3DERR_NOTAVAILABLE : D3D_OK;
                    }
                    if (wantsDepth)
                    {
                        return info.depth ? D3D_OK : D3DERR_NOTAVAILABLE;
                    }
                    // ATI1 and ATI2 are texture formats: no plain surface in
                    // them but a scratch one (test_resource_access,
                    // test_surface_blocks).
                    if (format === D3DFMT.ATI1 || format === D3DFMT.ATI2)
                    {
                        return D3DERR_NOTAVAILABLE;
                    }
                    return !info.depth || resolved.depthPlain ? D3D_OK : D3DERR_NOTAVAILABLE;
                default:
                    // Buffers have no format to ask about.
                    return D3DERR_NOTAVAILABLE;
            }
        },

        /**
         * @param {number} adapterFormat
         * @param {number} backBufferFormat
         * @param {boolean} [windowed]
         */
        CheckDeviceType(adapterFormat, backBufferFormat, windowed = true){
            // The four display formats; A2R10G10B10 only full screen
            // (Wine's test_display_formats).
            if (!DISPLAY_FORMATS.has(adapterFormat)
                || (windowed && adapterFormat === D3DFMT.A2R10G10B10))
            {
                return D3DERR_NOTAVAILABLE;
            }
            if (windowed)
            {
                // D3DFMT_UNKNOWN as the back buffer means "the adapter's".
                // Any target colour format a present converts from will do.
                const back = backBufferFormat === D3DFMT.UNKNOWN ? adapterFormat
                    : backBufferFormat;
                return this.CheckDeviceFormat(D3DUSAGE.RENDERTARGET, D3DRTYPE.SURFACE, back)
                    === D3D_OK
                    && this.CheckDeviceFormatConversion(back, adapterFormat) === D3D_OK
                    ? D3D_OK
                    : D3DERR_NOTAVAILABLE;
            }
            // Full screen the display has to have modes in the format, and the
            // back buffer is that format or the same with alpha.
            return DISPLAY_MODE_FORMATS.has(adapterFormat)
                && (backBufferFormat === adapterFormat
                    || backBufferFormat === alphaTwin(adapterFormat))
                ? D3D_OK
                : D3DERR_NOTAVAILABLE;
        },

        /**
         * One sample per pixel and no other count: this build renders no
         * multisampled target, which is the answer that keeps a program from
         * asking for one.
         *
         * @param {number} multiSampleType
         * @param {{ qualityLevels?: number }} [out]
         */
        CheckDeviceMultiSampleType(multiSampleType, out = {}){
            if (multiSampleType !== 0)
            {
                return D3DERR_NOTAVAILABLE;
            }
            out.qualityLevels = 1;
            return D3D_OK;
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
         * Whether StretchRect or a present converts one format into another:
         * any format into itself, whatever it is; an RGB format of eight bits
         * a channel or fewer, or a video one, into such an RGB format; and
         * nothing else -- no float, luminance, alpha-only or bump format into
         * another (Wine's d3d9 test_format_conversion).
         *
         * @param {number} sourceFormat
         * @param {number} targetFormat
         */
        CheckDeviceFormatConversion(sourceFormat, targetFormat){
            if ((sourceFormat >>> 0) === (targetFormat >>> 0))
            {
                return D3D_OK;
            }
            return (CONVERTED_RGB.has(sourceFormat) || sourceFormat === D3DFMT.YUY2
                || sourceFormat === D3DFMT.UYVY) && CONVERTED_RGB.has(targetFormat)
                ? D3D_OK
                : D3DERR_NOTAVAILABLE;
        },

        /**
         * @param {import("./validity.js").PresentParameters} parameters
         * @param {{ device?: ReturnType<typeof createDeviceObject> }} out
         * @param {number} [behaviourFlags]
         * @param {Partial<CreationParameters>} [creation]
         * @param {boolean} [extended]  Made through IDirect3D9Ex: see `createDeviceObject`.
         * @returns {number}
         */
        CreateDevice(parameters, out, behaviourFlags = 0, creation = {}, extended = false){
            const hr = validatePresentParameters(parameters, extended);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            out.device = made = createDeviceObject(
                normalisePresentParameters(parameters), resolved, services, {
                    direct3D: root,
                    AdapterOrdinal: creation.AdapterOrdinal ?? 0,
                    DeviceType: creation.DeviceType ?? D3DDEVTYPE.HAL,
                    hFocusWindow: creation.hFocusWindow ?? 0,
                    BehaviorFlags: behaviourFlags,
                    filled: filled.leave,
                }, extended);
            // A device holds a reference on the object that made it, which it
            // gives back when it goes: a program may release that object at
            // once and still reach it through GetDirect3D (Wine's d3d8 and
            // d3d9 test_refcount).
            root.addRef();
            return D3D_OK;
        },
    };
    makeWhole(services.storage, root, ['CreateDevice']);
    return root;
}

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

/** The resources one CheckResourceResidency may ask about. */
const MAX_RESIDENCY_QUERY = 65535;
/** The frames a device may queue ahead of the display, and how many it starts with. */
const MAX_FRAME_LATENCY = 30;
const DEFAULT_FRAME_LATENCY = 3;
/** What an Ex create's usage may carry beside the surface's own. */
export const EX_SURFACE_USAGE = D3DUSAGE.RESTRICTED_CONTENT | D3DUSAGE.RESTRICT_SHARED_RESOURCE
    | D3DUSAGE.RESTRICT_SHARED_RESOURCE_DRIVER;

/**
 * A device made through IDirect3D9Ex -- `extended` -- is Direct3D 9Ex's:
 * never lost (TestCooperativeLevel always succeeds, and a GPU that went away
 * is D3DERR_DEVICEREMOVED), with no managed pool, resources a reset does not
 * wait for, and a reset that keeps the state (Wine's d3d9ex.c test_lost_device,
 * test_resource_access, test_reset_resources and test_reset_ex).
 *
 * @param {import("./validity.js").PresentParameters} parameters
 * @param {DeviceCaps} caps
 * @param {HeldServices} services
 * @param {CreationParameters & { direct3D: any, filled?: (sent: Promise<void>) => void }} identity
 * @param {boolean} [extended]
 */
function createDeviceObject(parameters, caps, services, identity, extended = false){
    let presentParameters = parameters;
    /** Presents that reached the display, for GetLastPresentCount. */
    let presents = 0;
    let gpuThreadPriority = 0;
    let frameLatency = DEFAULT_FRAME_LATENCY;
    /** What a device that cannot be used answers: lost, or for an Ex device removed. */
    const lostAnswer = ()=>(extended ? D3DERR_DEVICEREMOVED : D3DERR_DEVICELOST);
    /**
     * A create in the managed pool, which an Ex device does not have (Wine's
     * d3d9ex.c test_resource_access).
     *
     * @param {number} pool
     */
    const unmanaged = pool=>extended && pool === D3DPOOL.MANAGED;
    /**
     * Whether a buffer can be made with this usage in this pool: none is a
     * render target or a depth-stencil, and none lives in the scratch pool
     * (Wine's test_resource_access).
     *
     * @param {number} usage @param {number} pool
     */
    const bufferTakes = (usage, pool)=>pool !== D3DPOOL.SCRATCH
        && (usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) === 0;
    /** @type {string} */
    let deviceState = DEVICE_STATE.OK;
    /** Whether the application lost the activation while the device was full screen. */
    let occluded = false;
    let inScene = false;
    // Where what the program makes keeps its bytes: a lock hands their address out, and the
    // unlock reads them back.
    const { storage } = services;
    const { allocate, free } = storage;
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
    /** What has already been reported, so a divergence in a loop says it once. */
    const reported = new Set();

    /**
     * @param {string} key   What makes the report one of a kind.
     * @param {string} detail
     */
    const report = (key, detail)=>{
        if (!services.divergence || reported.has(key))
        {
            return;
        }
        reported.add(key);
        services.divergence('Direct3D 9', detail);
    };

    /** @type {Map<number, number>} */
    let renderStates = createDefaultRenderStates({
        enableAutoDepthStencil: presentParameters.enableAutoDepthStencil === true,
        maxPointSize: caps.maxPointSize,
    });

    /** @type {Map<number, { light: Light, enabled: boolean }>} */
    let lights = new Map();
    let lightsVersion = 0;
    /** What of the state changed, raised by the setters where a value differs. */
    const marks = new DrawMarks();

    /** By stage, a sampler's past them, each made on first touch. @type {Map<number, number>[]} */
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
    /** @type {Map<number, Float32Array>} */
    let clipPlanes = new Map();
    /** @param {number} index @returns {number} the plane an index names */
    const clipPlaneAt = index=>Math.min(index >>> 0, caps.maxUserClipPlanes - 1);
    let nPatchMode = 0;
    let clipStatus = { ClipUnion: 0, ClipIntersection: 0 };
    let gammaRamp = identityRamp();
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
    let dialogBoxMode = false;
    let softwareVertexProcessing =
        (identity.BehaviorFlags & D3DCREATE.SOFTWARE_VERTEXPROCESSING) !== 0;
    const mixedVertexProcessing =
        (identity.BehaviorFlags & D3DCREATE.MIXED_VERTEXPROCESSING) !== 0;
    /** @type {{ hotSpot: { x: number, y: number }, surface: any, shown: boolean }} */
    let cursor = { hotSpot: { x: 0, y: 0 }, surface: null, shown: false };

    /**
     * The vertex layout: a declaration, and the format it was made from when
     * SetFVF made it. Both null and zero means nothing is set.
     *
     * @type {{ declaration: any, fvf: number }}
     */
    let vertexDeclaration = NO_DECLARATION;
    /**
     * What `stageProcessing` last answered, and the bindings it answered for:
     * the shader objects and the declaration record, each replaced, never
     * written into, when it changes.
     *
     * @type {{ vertexShader: unknown, pixelShader: unknown, declaration: unknown }}
     */
    const heldProcessing = { vertexShader: null, pixelShader: null, declaration: null };
    /**
     * The declarations SetFVF has made, one per format, so that setting the
     * same format twice hands back the same object.
     *
     * @type {Map<number, any>}
     */
    const fvfDeclarations = new Map();
    /** How often a binding moved that no table of them counts (`ringState`). */
    let bindingMoves = 0;
    /** @type {any} */
    let vertexShader = null;
    // The recorder must return the mixed-device HRESULT before the worker
    // receives the draw. Only the worker decides which pipeline to run.
    const checkMixed = services.drawsFrom && services.extendedVertexFloats && mixedVertexProcessing;
    let refusedSoftwareShader = false;
    /** @type {any} */
    let pixelShader = null;
    const vertexConstants = createConstantFile(services.extendedVertexFloats
        && (softwareVertexProcessing || mixedVertexProcessing)
        ? { ...CONSTANT_FILE.vertex, floats: 2048 } : CONSTANT_FILE.vertex);
    const pixelConstants = createConstantFile(CONSTANT_FILE.pixel);
    /** The record `stageProcessing` answers with. */
    const stages = createStageProcessing(vertexConstants, pixelConstants);

    /** @type {BindingMap<{ buffer: any, offset: number, stride: number }>} */
    const streams = new BindingMap();
    /** @type {Map<number, number>} */
    const streamFrequencies = new Map();
    /** Each held while a sampler binds it. @type {HeldBindings} */
    const textures = new HeldBindings();
    /** By index, null for none. @type {any[]} */
    const renderTargets = new Array(SIMULTANEOUS_TARGETS).fill(null);
    /**
     * The targets bound past the first, by index less one, as the renderer
     * reads them (`extraTargets`): empty while only the first is bound, the
     * same array while they stay as they are.
     *
     * @type {readonly any[]}
     */
    let extraTargets = NO_TARGETS;
    const noteExtraTargets = ()=>{
        let last = SIMULTANEOUS_TARGETS - 1;
        while (last > 0 && !renderTargets[last])
        {
            last--;
        }
        let same = extraTargets.length === last;
        for (let index = 0; index < last && same; index++)
        {
            same = extraTargets[index] === renderTargets[index + 1];
        }
        if (!same)
        {
            extraTargets = last === 0 ? NO_TARGETS : renderTargets.slice(1, last + 1);
        }
    };
    /** Lets go of the targets past the first, as a reset and the last release do. */
    const unbindExtraTargets = ()=>{
        for (let index = 1; index < SIMULTANEOUS_TARGETS; index++)
        {
            renderTargets[index] = rebound(renderTargets[index], null);
        }
        extraTargets = NO_TARGETS;
    };
    /** @type {any} */
    let indices = null;
    let baseVertexIndex = 0;

    /** @type {import('./stateblock.js').StateBlockRecord | null} */
    let recording = null;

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
    /** @type {import('../d3d8/drawn.js').IndexedRead | undefined} */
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
            sharing: services.sharing,
            dumpDraws: services.dumpDraws,
            dumpEvery: services.dumpEvery,
            liveDump: services.liveDump,
            maxDraws: services.maxDraws,
            divergence: services.divergence,
            skipTexture: services.skipTexture,
            probeTexture: services.probeTexture,
            fog: services.fog,
            texelCache: services.texelCache ?? null,
            scratches: services.scratches,
            holds: services.holds,
            mips: services.mips,
            driverRules: services.driverRules,
            rectangleBump: services.rectangleBump,
            occlusionCounted: services.occlusionCounted,
            frames: services.frames,
            filled: identity.filled,
            storeCount: services.storeCount,
            verifyDynamic: services.verifyDynamic === true,
            compressedTextures: caps.compressedTextures,
            astcTextures: caps.astcTextures,
            keepConstantBlocks: services.keepConstantBlocks,
            keepSampled: services.keepSampled,
            keepStates: services.keepStates,
        })
        : null;
    // Made before the device's surfaces, which may find no room.
    storage.ifRefused(()=>renderer?.dispose?.());

    const pictures = new TargetPictures();
    /** Every target bound may be written on the GPU. */
    const drewTargets = ()=>{
        pictures.drew(renderTargets[0]);
        for (let index = 0; index < extraTargets.length; index++)
        {
            pictures.drew(extraTargets[index]);
        }
    };

    /**
     * How a lockable render target reaches its pixels: read back off the GPU
     * before the lock, uploaded after the unlock. Absent when the renderer
     * cannot do either, and the lock then says so as a divergence.
     *
     * @returns {import('./resources.js').TargetPixels | undefined}
     */
    const targetPixels = ()=>{
        const { guest } = services;
        const asked = (/** @type {any} */ surface)=>pictures.asked(surface);
        const lost = (/** @type {any} */ surface)=>pictures.lost(surface);
        if (services.renderedElsewhere === true)
        {
            // The played device reads it back where `asked` says so.
            return { readBack: surface=>pictures.bring(surface, ()=>null), asked, lost,
                written(){} };
        }
        if (!renderer?.readSurface || !guest)
        {
            return undefined;
        }
        return {
            asked,
            lost,
            readBack: surface=>pictures.bring(surface,
                ()=>pixelsInto(renderer, surface, surface, guest)),
            written: surface=>renderer.markDirty?.(surface),
        };
    };

    /**
     * Where a resource of this usage keeps its bytes. A render target the
     * program cannot lock, drawn by another device -- one the graphics worker
     * plays, or none at all -- is left as the heap had it: what a target holds
     * before it is drawn into is undefined, and its pixels live on that
     * device's GPU, whose texture starts out as zeroes. Crysis made and let go
     * of four targets, 22 MB, every frame of a view toward the sea, and the
     * program's thread cleared all of them each time.
     *
     * @param {number} usage @param {number} pool @param {boolean} [lockable]
     * @returns {(bytes: number) => number}
     */
    const storageFor = (usage, pool, lockable = false)=>{
        if ((usage & D3DUSAGE.RENDERTARGET) === 0)
        {
            return TEXTURE_STORAGE[pool] ?? TEXTURE_STORAGE[0];
        }
        return !lockable && (services.renderedElsewhere === true || services.drawsNothing === true)
            ? unread : cleared;
    };
    const TEXTURE_STORAGE = TEXTURES_BY_POOL.map(kind=>(/** @type {number} */ bytes)=>
        allocate(bytes, true, kind));
    /** @param {number} bytes */
    const cleared = bytes=>allocate(bytes, true, 'target');
    /** @param {number} bytes */
    const unread = bytes=>allocate(bytes, false, 'target');

    /** What a surface answers `describe` in. @type {{ desc?: any }} */
    const described = {};
    /**
     * @param {any} surface
     * @returns {import('./resources.js').SurfaceDesc}
     */
    const describe = surface=>{
        surface.GetDesc(described);
        return described.desc;
    };

    /**
     * Why a StretchRect was refused: a program told INVALIDCALL carries on without the copy, and
     * the picture it meant to show is simply not there.
     *
     * @param {any} from @param {any} to  their descriptions @param {string} key @param {string} why
     */
    const refuseStretch = (from, to, key, why)=>{
        report(`stretch-${key}`, `StretchRect from format ${from.Format} to ${
            to.Format} refused: ${why}`);
        return D3DERR_INVALIDCALL;
    };

    /** @param {number} stage @returns {Map<number, number>} */
    const stageStatesFor = stage=>stageStates[stage] ?? madeStageStates(stage);
    /** @param {number} stage */
    const madeStageStates = stage=>{
        while (stageStates.length <= stage)
        {
            stageStates.push(/** @type {any} */ (undefined));
        }
        return stageStates[stage] = addDirect3D9StageDefaults(createDefaultStageStates(stage));
    };

    /**
     * Every resource the program holds that lives in the default pool, and so
     * has to be released before a reset: a buffer itself, or another's count.
     *
     * @type {Set<{ pool: number, counter: import('./resources.js').ReferenceCount }>}
     */
    const pooled = new Set();

    const videoMemory = createVideoMemory(caps.videoMemory ?? AVAILABLE_TEXTURE_MEMORY);

    /**
     * A resource that the program owns: it took a reference on the device.
     *
     * @param {number} [pool]
     * @param {() => void} [onGone]  What the resource gives back when its last
     *     reference goes, before the device's is released.
     */
    const explicitCount = (pool = D3DPOOL.MANAGED, onGone = ()=>{}, bytes = 0)=>{
        // The reference a resource holds on the device follows the program's
        // count: one the device keeps bound past the program's last Release
        // holds none, and taking it back takes one again (Wine's d3d9ex
        // test_reset_ex ends with the device's count at zero).
        count.addRef();
        videoMemory.counts(pool, bytes);
        const made = createReferenceCount({
            onFirstRef: ()=>count.addRef(),
            onZero: ()=>count.release(),
            // Out of the set as soon as it is gone, not at the next reset: a
            // program that makes and releases buffers while it loads, and never
            // resets, would otherwise keep one entry for every buffer it made.
            onLastRef: ()=>{
                pooled.delete(entry);
                videoMemory.counts(pool, -bytes);
                onGone();
            },
        });
        const entry = { pool, counter: made };
        pooled.add(entry);
        return made;
    };

    /**
     * A texture's, its bytes counted by pool. @param {number} pool @param {number} usage @param
     * {number} bytes
     */
    const textureCount = (pool, usage, bytes)=>explicitCount(pool,
        videoMemory.takeTexture(pool, usage, bytes), bytes);

    /** A resource the device owns: its first reference is one on the device. */
    const implicitCount = ()=>createReferenceCount({ implicit: true, owner: count });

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

    /**
     * Whether a default-pool resource is still held by the program, which is
     * what a reset is refused for.
     */
    const defaultPoolResourcesHeld = ()=>{
        for (const entry of pooled)
        {
            if (entry.counter.destroyed)
            {
                pooled.delete(entry);
            }
            else if (entry.pool === D3DPOOL.DEFAULT && entry.counter.value > 0)
            {
                return true;
            }
        }
        return backBuffers.some(surface=>surface.refCount > 0)
            || (autoDepthStencil !== null && autoDepthStencil.refCount > 0);
    };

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
            report(`released-while-bound:${what}`, `${what} answers NULL for a resource released `
                + 'to nothing while bound, which Windows keeps until it is unbound');
            return null;
        }
        resource.addRef();
        return resource;
    };

    /** @type {any[]} */
    let backBuffers = [];
    /** @type {any} */
    let autoDepthStencil = null;

    /**
     * The device's own surfaces give their storage back: those a Reset
     * replaces, and all of them when the device's last reference goes -- no
     * program can hold one then, since each it holds is a reference on the
     * device.
     */
    const retireImplicitSurfaces = ()=>{
        for (const surface of backBuffers)
        {
            retireSurface(surface);
            // A back buffer a program still holds past a reset is the
            // chain's no longer: its container is the device (Wine's
            // d3d9ex test_backbuffer_resize).
            surface.container = null;
        }
        if (autoDepthStencil)
        {
            retireSurface(autoDepthStencil);
        }
        backBuffers = [];
        autoDepthStencil = null;
    };

    /**
     * The implicit surfaces at the size the presentation wanted name.
     *
     * @param {import('./validity.js').PresentParameters} wanted
     */
    const makeImplicitSurfaces = wanted=>{
        const width = wanted.backBufferWidth ?? 640;
        const height = wanted.backBufferHeight ?? 480;
        const format = wanted.backBufferFormat ?? D3DFMT.X8R8G8B8;
        const buffers = [];
        for (let index = 0; index < (wanted.backBufferCount ?? 1); index++)
        {
            buffers.push(surfaceOf({
                type: SURFACE_TYPE.RENDER_TARGET,
                width,
                height,
                format,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.RENDERTARGET,
                lockable: wanted.lockableBackBuffer === true,
                base: allocate(surfaceBytes(format, width, height)),
                count: implicitCount(),
                rejectsMalformedRects: true,
                divergence: services.divergence ?? null,
                pixels: targetPixels(),
            }));
        }
        const depthFormat = wanted.autoDepthStencilFormat ?? D3DFMT.D24S8;
        const depth = wanted.enableAutoDepthStencil
            ? surfaceOf({
                type: SURFACE_TYPE.DEPTH_STENCIL,
                width,
                height,
                format: depthFormat,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.DEPTHSTENCIL,
                base: allocate(surfaceBytes(depthFormat, width, height)),
                count: implicitCount(),
                rejectsMalformedRects: true,
            })
            : null;
        return { buffers, depth };
    };
    /**
     * They take the place of those there were, which give their storage back.
     *
     * @param {ReturnType<typeof makeImplicitSurfaces>} made
     */
    const adoptImplicitSurfaces = made=>{
        retireImplicitSurfaces();
        backBuffers = made.buffers;
        autoDepthStencil = made.depth;
    };
    adoptImplicitSurfaces(makeImplicitSurfaces(presentParameters));

    /**
     * What a draw tests and writes depth against, which starts as the automatic
     * one and is a separate binding in this version -- D3D8 changed both
     * targets in one call, D3D9 has one call for each.
     *
     * @type {any}
     */
    let depthStencil = autoDepthStencil;

    /** @type {import('../webgpu/contract.js').ViewportState} */
    let viewport = fullTarget({
        width: presentParameters.backBufferWidth ?? 640,
        height: presentParameters.backBufferHeight ?? 480,
    });
    /** @type {Rect} */
    let scissor = {
        left: 0, top: 0,
        right: presentParameters.backBufferWidth ?? 640,
        bottom: presentParameters.backBufferHeight ?? 480,
    };

    const swapChainCount = implicitCount();
    const swapChain = {
        get refCount(){
            return swapChainCount.value;
        },
        get destroyed(){
            return swapChainCount.destroyed;
        },
        addRef: ()=>swapChainCount.addRef(),
        release: ()=>swapChainCount.release(),
        // The device keeps its implicit chain: a program that released the one
        // GetSwapChain answered may call through it while the device lives
        // (Wine's d3d9 test_swapchain does), so its pointer outlives its count.
        reachable: ()=>count.value > 0,

        /**
         * The type is not looked at: a stereo buffer asked for is the mono
         * one (Wine's d3d9 test_swapchain).
         *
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

        /** @param {{ parameters?: import("./validity.js").PresentParameters }} out */
        GetPresentParameters(out){
            out.parameters = { ...presentParameters };
            return D3D_OK;
        },

        Present: (/** @type {boolean | undefined} */ shown)=>device.Present(shown),

        get presentCount(){
            return presents;
        },

        /** @param {any} destination */
        GetFrontBufferData: destination=>device.GetFrontBufferData(0, destination),

        /** @param {{ device?: any }} out */
        GetDevice(out){
            device.addRef();
            out.device = device;
            return D3D_OK;
        },
    };

    /** The back buffers are the swap chain's, which is what GetContainer answers. */
    const adoptBackBuffers = ()=>{
        for (const surface of backBuffers)
        {
            surface.container = swapChain;
        }
    };
    adoptBackBuffers();

    renderTargets[0] = backBuffers[0];

    /** @param {number} index */
    const stream = index=>{
        const existing = streams.get(index);
        if (existing)
        {
            return existing;
        }
        const record = { buffer: null, offset: 0, stride: 0 };
        streams.set(index, record);
        return record;
    };

    /**
     * What its buffers have of the device. @type {import('../d3d8/device-buffer.js').BufferHome}
     */
    const bufferHome = {
        renderer, allocate, free,
        left: services.leftStorage, vertexFormat: D3DFMT.UNKNOWN, reachable: true,
        flags: identity.BehaviorFlags,
        spare: (bytes, kind)=>storage.whole(()=>allocate(bytes, true, kind), 0),
        more: 0,
        counts: videoMemory.counts,
        refers: (_, by)=>void (by > 0 ? count.addRef() : count.release()),
        gone: buffer=>void pooled.delete(buffer),
    };
    /**
     * @param {number} type  D3DRTYPE @param {number} length @param {number} usage
     * @param {number} pool @param {number} [fvf] @param {number} [format]
     */
    const createBuffer = (type, length, usage, pool, fvf, format)=>{
        const buffer = new DeviceBuffer(bufferHome, type, length, usage, pool, fvf, format);
        pooled.add(buffer);
        return buffer;
    };

    /**
     * The flexible vertex format a fixed-function draw reads its stream with:
     * the one SetFVF set, or the one a program's own declaration describes.
     * Zero when the declaration describes no format, which is a draw the
     * renderer cannot read.
     */
    const effectiveFvf = ()=>{
        const declaration = vertexDeclaration.declaration;
        if (!declaration)
        {
            return 0;
        }
        if (vertexDeclaration.fvf)
        {
            return vertexDeclaration.fvf;
        }
        // Asked on every draw; a declaration never changes, and working the
        // format out makes the elements the format would spell to compare.
        let fvf = declaredFvfs.get(declaration);
        if (fvf === undefined)
        {
            fvf = fvfOfElements(declaration.elements);
            declaredFvfs.set(declaration, fvf);
        }
        return fvf;
    };
    /** @type {WeakMap<object, number>} */
    const declaredFvfs = new WeakMap();

    /**
     * Whether a matrix a program is setting is the one already there, bit for
     * bit: a zero's sign is a different matrix to read back.
     *
     * @param {Float32Array} held @param {ArrayLike<number>} given
     */
    const sameMatrix = (held, given)=>{
        for (let at = 0; at < 16; at++)
        {
            const value = given[at];
            if (held[at] !== value || (value === 0 && 1 / held[at] !== 1 / value))
            {
                return false;
            }
        }
        return true;
    };

    /** @type {WeakMap<object, boolean>} */
    const transformedDeclarations = new WeakMap();
    /**
     * The vertex shader a draw runs: the bound one, unless the bound
     * declaration carries a POSITIONT element. Vertices already in target
     * pixels skip vertex processing altogether, a bound shader included --
     * which stays bound for the next draw through untransformed vertices. A
     * program that draws its screen quads that way without unbinding its
     * shader would otherwise run the shader on a position it never feeds.
     */
    const drawnVertexShader = ()=>{
        const declaration = vertexDeclaration.declaration;
        if (!vertexShader || !declaration)
        {
            return vertexShader;
        }
        let transformed = transformedDeclarations.get(declaration);
        if (transformed === undefined)
        {
            transformed = /** @type {boolean} */ (declaration.elements.some(
                (/** @type {any} */ element)=>element.Usage === D3DDECLUSAGE.POSITIONT));
            transformedDeclarations.set(declaration, transformed);
        }
        return transformed ? null : vertexShader;
    };

    /**
     * The layout the fixed-function pipeline reads the bound declaration
     * through when no vertex format spells it, worked out once per declaration.
     *
     * @type {WeakMap<object, import('./declaration.js').FixedFunctionLayout | null>}
     */
    const fixedFunctionLayouts = new WeakMap();
    const fixedFunctionLayout = ()=>{
        const declaration = vertexDeclaration.declaration;
        if (!declaration || drawnVertexShader() || effectiveFvf() !== 0)
        {
            return null;
        }
        let layout = fixedFunctionLayouts.get(declaration);
        if (layout === undefined)
        {
            layout = fixedFunctionLayoutOf(declaration);
            fixedFunctionLayouts.set(declaration, layout);
        }
        return layout;
    };

    /**
     * What the renderer reads at the moment of a draw. Live views, so that a
     * state set after this object was made is the state a later draw sees.
     *
     * @type {import('../d3d8/render.js').RenderModel}
     */
    const model = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        textures,
        // Which streams step by instance, and how many instances a draw has.
        streamFrequencies,
        get stream(){
            return stream(0);
        },
        streamAt: stream,
        get scissor(){
            return scissor;
        },
        get indices(){
            return indices;
        },
        /** How many vertices of stream zero's offset the draw being made folded into its first. */
        get streamZeroBias(){
            return foldedBias;
        },
        get baseVertexIndex(){
            return baseVertexIndex;
        },
        get viewport(){
            return viewport;
        },
        get renderTarget(){
            return renderTargets[0];
        },
        /** The targets bound at indices 1 to 3, null where none is; empty for none. */
        get extraTargets(){
            return extraTargets;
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
     * The device's state as a block reads and writes it.
     *
     * @type {import('./stateblock.js').StateView}
     */
    const view = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        textures,
        get transforms(){
            return transforms;
        },
        get lights(){
            return lights;
        },
        lightsChanged: ()=>{
            lightsVersion++;
        },
        defaultLight,
        vertexConstants,
        pixelConstants,
        streams,
        streamFrequencies,
        get clipPlanes(){
            return clipPlanes;
        },
        maxClipPlanes: caps.maxUserClipPlanes,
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
        get scissor(){
            return { ...scissor };
        },
        set scissor(value){
            scissor = { ...value };
        },
        get vertexDeclaration(){
            return vertexDeclaration;
        },
        set vertexDeclaration(value){
            bindDeclaration(value);
        },
        get vertexShader(){
            return vertexShader;
        },
        set vertexShader(value){
            if (vertexShader !== value)
            {
                refusedSoftwareShader = false;
            }
            bindingMoves++;
            vertexShader = rebound(vertexShader, value);
        },
        get pixelShader(){
            return pixelShader;
        },
        set pixelShader(value){
            bindingMoves++;
            pixelShader = rebound(pixelShader, value);
        },
        get indices(){
            return indices;
        },
        set indices(value){
            bindingMoves++;
            indices = rebound(indices, value);
        },
        get nPatchMode(){
            return nPatchMode;
        },
        set nPatchMode(value){
            nPatchMode = value;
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
        // Each refusal says which: the draw is simply missing from the picture otherwise.
        // A draw outside BeginScene and EndScene is not one: the runtime
        // draws it (Wine's d3d9 draws check no scene), and a loading screen
        // drawn between two Presents without a scene is on screen on Windows.
        if (vertexCountOf(type, primitiveCount) === 0)
        {
            report('draw-count', `a draw of no vertices (type ${type}, ${primitiveCount}`
                + ' primitives) was refused');
            return D3DERR_INVALIDCALL;
        }
        if (!vertexDeclaration.declaration)
        {
            report('draw-declaration', 'a draw with no vertex declaration or FVF was refused');
            return D3DERR_INVALIDCALL;
        }
        // A format without one of the three position bits is not a format: a
        // program that set one is refused, where one whose own declaration
        // has no position is drawing something this device reports instead.
        if (vertexDeclaration.fvf !== 0 && (vertexDeclaration.fvf & 0xe) === 0)
        {
            report('draw-fvf', `a draw through FVF 0x${vertexDeclaration.fvf.toString(16)},`
                + ' which has no position, was refused');
            return D3DERR_INVALIDCALL;
        }
        if (checkMixed && vertexShader?.mixedSoftware && !softwareVertexProcessing
            && !refusedSoftwareShader && drawnVertexShader())
        {
            refusedSoftwareShader = true;
            return D3DERR_INVALIDCALL;
        }
        return D3D_OK;
    };

    /**
     * Whether the renderer can read the vertices a draw is about to hand it.
     *
     * A draw the renderer cannot read still succeeds -- the program has done
     * nothing wrong -- and is reported once per cause, so a picture with
     * something missing says what is missing. The renderer counts the draw
     * as declined on its own.
     */
    const noteUndrawable = ()=>{
        if (drawnVertexShader() || pixelShader)
        {
            // The renderer builds the program and says what it could not.
            return;
        }
        if (vertexDeclaration.declaration && effectiveFvf() === 0 && !fixedFunctionLayout())
        {
            report('declaration',
                'a draw through a vertex declaration the fixed-function stage cannot read'
                + ' was not drawn');
        }
    };

    /**
     * How many whole vertices into its buffer stream zero starts.
     *
     * D3D9's stream binding carries a byte offset D3D8's does not. The whole
     * vertices of it are folded into the first vertex, and the renderer binds
     * the buffer at what is left (`streamZeroBias`). WebGPU binds a vertex
     * buffer only at a multiple of four bytes, so a remainder that is not one
     * is the one offset refused.
     *
     * @returns {number | null} null when the binding is unusable, DRAWS_NOTHING for
     *     a stream zero the declaration reads with no buffer there
     */
    /** What `streamBias` answers for a draw that reads a stream zero holding no buffer. */
    const DRAWS_NOTHING = -1;
    /** The whole vertices the last draw folded into its first (`streamBias`), for the renderer. */
    let foldedBias = 0;
    /**
     * Whether a declaration's elements read stream zero, and the other
     * streams they read, each once: found once a declaration, where every
     * draw walked the elements again.
     *
     * @type {WeakMap<object, { zero: boolean, others: number[] }>}
     */
    const streamsByDeclaration = new WeakMap();
    /** @param {readonly any[]} elements */
    const streamsOf = elements=>{
        let read = streamsByDeclaration.get(elements);
        if (read === undefined)
        {
            const all = [...new Set(elements.map((/** @type {any} */ e)=>e.Stream))];
            read = { zero: all.includes(0), others: all.filter(number=>number !== 0) };
            streamsByDeclaration.set(elements, read);
        }
        return read;
    };
    /**
     * The vertices stream zero's offset folds into the first one, or null or
     * DRAWS_NOTHING for a draw that cannot read it -- said as a divergence
     * when `drawn`: a draw is being made, not asked about (`ringState`).
     *
     * @param {boolean} [drawn]
     */
    const streamBias = (drawn = true)=>{
        // Read, not made: `stream` keeps an entry for the index it is asked,
        // and a state block of everything captures every entry there is.
        const source = streams.get(0);
        // A declaration that reads nothing from stream zero -- none of its elements there, as
        // a vertex shader that makes its vertices from constants has it -- draws whatever
        // stream zero holds, nothing included, as Direct3D does.
        const elements = vertexDeclaration.declaration?.elements ?? NO_ELEMENTS;
        const reads = vertexDeclaration.fvf === 0 ? streamsOf(elements) : null;
        if (reads !== null && !reads.zero)
        {
            foldedBias = 0;
            return 0;
        }
        if (!source?.buffer || !(source.stride > 0))
        {
            // Direct3D does not check that a stream the declaration reads holds
            // a buffer: a draw with one unbound answers D3D_OK (Wine's d3d9
            // test_null_stream). Its vertices come from no buffer -- positions of
            // nothing, which the hardware of the time drew as nothing -- and
            // here it is not drawn.
            if (drawn)
            {
                const read = [...new Set(elements.map((/** @type {any} */ e)=>e.Stream))]
                    .join(',');
                report(`draw-stream-${source?.buffer ? 'stride' : 'buffer'}-${read}`,
                    `a draw with ${source?.buffer ? `stride ${source.stride}` : 'no vertex buffer'}`
                    + ` on stream 0 drew nothing, as vertices read from no buffer do; its`
                    + ` declaration reads streams ${read || 'none'}`
                    + ` (FVF 0x${(vertexDeclaration.fvf ?? 0).toString(16)})`);
            }
            return source?.buffer ? null : DRAWS_NOTHING;
        }
        // The first vertex moves every stream that steps with it, so no more
        // vertices are folded than each further stream the declaration reads
        // has whole in its own offset: one bound at its start beside a stream
        // zero far into a shared buffer would otherwise begin before its
        // buffer, and the renderer dropped the draw.
        let bias = Math.floor(source.offset / source.stride);
        const others = reads === null ? NO_STREAMS : reads.others;
        for (let index = 0; index < others.length; index++)
        {
            const number = others[index];
            const further = streams.get(number);
            const instanced = ((streamFrequencies.get(number) ?? 1)
                & STREAMSOURCE_INSTANCEDATA) !== 0;
            if (further?.buffer && further.stride > 0 && !instanced)
            {
                bias = Math.min(bias, Math.floor(further.offset / further.stride));
            }
        }
        if ((source.offset - bias * source.stride) % 4 !== 0)
        {
            if (drawn)
            {
                report('draw-offset', `a draw from stream 0 at offset ${source.offset}, stride`
                    + ` ${source.stride}, was refused: what is left past whole vertices is not`
                    + ' a whole number of four bytes');
            }
            return null;
        }
        foldedBias = bias;
        return bias;
    };

    /**
     * The streams each declaration's elements read, found once: a set and two
     * arrays made per draw were a fair share of what the engine allocated.
     *
     * @type {WeakMap<object, number[]>}
     */
    const streamsRead = new WeakMap();
    /**
     * What `drawnStreams` answers, filled again on each draw: the reader
     * (`reportDynamicReads`) is done with it before the draw returns.
     *
     * @type {{ index: number, buffer: any, offset: number, stride: number,
     *     whole: boolean }[]}
     */
    const drawn = [];
    /** @type {{ index: number, buffer: any, offset: number, stride: number,
     *     whole: boolean }[]} */
    const drawnSlots = [];

    /**
     * The streams a draw reads, for `drawsFrom`: those its declaration names,
     * or stream zero's for a vertex format.
     *
     * @returns {{ index: number, buffer: any, offset: number, stride: number,
     *     whole: boolean }[]}
     */
    const drawnStreams = ()=>{
        const elements = vertexDeclaration.declaration?.elements;
        /** @type {readonly number[]} */
        let read = STREAM_ZERO;
        if (elements && vertexDeclaration.fvf === 0)
        {
            read = streamsRead.get(elements) ?? [];
            if (read.length === 0)
            {
                const found = [...new Set(elements.map((/** @type {any} */ e)=>e.Stream))];
                streamsRead.set(elements, found);
                read = found;
            }
        }
        let filled = 0;
        for (let k = 0; k < read.length; k++)
        {
            const index = read[k];
            const bound = streams.get(index);
            if (bound?.buffer)
            {
                const entry = drawnSlots[filled]
                    ??= { index: 0, buffer: null, offset: 0, stride: 0, whole: false };
                entry.index = index;
                entry.buffer = bound.buffer;
                entry.offset = bound.offset;
                entry.stride = bound.stride;
                // D3DSTREAMSOURCE_INSTANCEDATA: read once per instance.
                entry.whole = ((streamFrequencies.get(index) ?? 1) & 0x80000000) !== 0;
                drawn[filled++] = entry;
            }
        }
        drawn.length = filled;
        return drawn;
    };

    /**
     * A user-pointer draw leaves stream zero empty: the data it drew came from
     * no buffer, and a program that draws from one afterwards binds it again.
     * Only DrawIndexedPrimitiveUP empties the indices as well
     * (`unbindIndices`); DrawPrimitiveUP drew none and keeps them.
     */
    const unbindStreamZero = ()=>{
        const zero = stream(0);
        bindingMoves++;
        zero.buffer = rebound(zero.buffer, null);
        // Its offset and stride go too (Wine's d3d9 test_draw_indexed).
        zero.offset = 0;
        zero.stride = 0;
    };
    /** Bound, and held as the shaders are. @param {{ declaration: any, fvf: number }} next */
    const bindDeclaration = next=>{
        bindingMoves++;
        rebound(vertexDeclaration.declaration, next.declaration);
        vertexDeclaration = next;
    };
    /** The format of what is bound, one the program's own declaration never says it has. */
    const boundFormat = ()=>vertexDeclaration.fvf
        || (vertexDeclaration.declaration?.reportedFvf ?? 0);
    /**
     * What is bound as the program holds it: the recording device's stand-in for it.
     * @param {any} object @param {((object: any) => any) | undefined} proxyOf
     */
    const boundAs = (object, proxyOf)=>(object ? proxyOf?.(object) ?? object : null);

    const unbindShaders = ()=>{
        bindDeclaration(NO_DECLARATION);
        bindingMoves++;
        vertexShader = rebound(vertexShader, null);
        pixelShader = rebound(pixelShader, null);
    };
    const unbindIndices = ()=>{
        bindingMoves++;
        indices = rebound(indices, null);
        baseVertexIndex = 0;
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
        const held = HELD_LEVEL;
        held.surface = null;
        if (!texture || typeof texture.GetSurfaceLevel !== 'function'
            || (texture.cube
                ? texture.GetCubeMapSurface(face, level, held)
                : texture.GetSurfaceLevel(level, held)) !== D3D_OK || !held.surface)
        {
            return null;
        }
        const { surface } = held;
        // Shared by every device of the module: what it held on to kept the run's memory.
        held.surface = null;
        surface.release();
        return surface;
    };

    /** @param {import('./resources.js').SurfaceDesc} desc */
    const pitchOf = desc=>surfacePitch(desc.Format, desc.Width);

    const rectMove = rectMoveOf;

    /**
     * Makes the moves, when this device can reach guest memory; otherwise
     * leaves them for the caller, which is how the seam without a writer and a
     * test without a machine both get them.
     *
     * @param {SurfaceMove[]} moves
     * @param {{ moves?: SurfaceMove[] }} out
     */
    const deliverMoves = (moves, out)=>{
        out.moves = moves;
        const { guest } = services;
        if (!guest)
        {
            return;
        }
        for (let k = 0; k < moves.length; k++)
        {
            const move = moves[k];
            if (move.rowBytes === move.fromPitch && move.rowBytes === move.toPitch)
            {
                guest.copy(move.to, move.from, move.rowBytes * move.rows);
                continue;
            }
            for (let row = 0; row < move.rows; row++)
            {
                guest.copy(move.to + row * move.toPitch, move.from + row * move.fromPitch,
                    move.rowBytes);
            }
        }
    };

    /**
     * Whether an update of a texture goes to the renderer from where it comes from: into one with
     * no storage of its own (`kept`), its texels as they are.
     *
     * @param {any} texture  null for a surface of its own @param {boolean} sameFormat
     */
    const takenFromSource = (texture, sameFormat)=>sameFormat && texture?.kept === false;

    /** Textures of system memory carried and not written since: what a report says of them. */
    const IDLE = 'texture-systemmem-idle';
    const idle = (/** @type {number} */ bytes)=>storage.took(IDLE, bytes);
    const resumed = (/** @type {number} */ bytes)=>storage.gave(IDLE, bytes);

    /** Who draws: another core (`d3d9-core`), or its own renderer. @returns {any} */
    const drawer = ()=>/** @type {any} */ (device).drawnBy ?? renderer;

    /** @param {LevelsUpdate} update  what it carries, taken up now */
    const giveFrom = update=>{
        for (let k = 0; k < update.count; k++)
        {
            const { from, rows, fromPitch, rowBytes } = update.moves[k];
            services.updatesFrom?.(from, (rows - 1) * fromPitch + rowBytes);
            pictures.drew(update.written[k]);
        }
        drawer()?.takeFrom?.(update);
    };

    /**
     * Whether a surface is one the renderer keeps on the GPU, as it decides
     * (`onGpu` in d3d8/render.js): a colour surface that is a texture's level
     * or a render target.
     *
     * @param {any} surface
     */
    const drawnOnGpu = surface=>{
        const desc = describe(surface);
        return !FORMAT_INFO[desc.Format].depth
            && (Boolean(surface.container) || (desc.Usage & D3DUSAGE.RENDERTARGET) !== 0);
    };

    /**
     * One surface on both sides, which the GPU cannot draw from into itself: no stretch is made.
     * Two levels or faces of one texture are two subresources, which a pass
     * reads one of and draws into the other: XNA resolves a target with a
     * chain by stretching each level into the next.
     *
     * @param {any} a @param {any} b
     */
    const oneTexture = (a, b)=>a === b;

    /**
     * Whether a copy between two surfaces is made on the GPU of the device this one records
     * for, or nowhere as it draws nothing on purpose. The guest's bytes of the destination hold
     * no pixels: moving them there cost the program's thread a target's worth of bytes.
     *
     * @param {any} source @param {any} destination
     */
    const copiedElsewhere = (source, destination)=>
        (services.renderedElsewhere === true || services.drawsNothing === true)
        && drawnOnGpu(source) && drawnOnGpu(destination);

    /**
     * A surface that lives on the GPU: what was drawn into it is not in the
     * guest's bytes, and a copy out of those bytes copies something else.
     *
     * @param {any} surface
     */
    const isGpuResident = surface=>{
        const desc = describe(surface);
        return (desc.Usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) !== 0;
    };

    /**
     * Whether a rectangle lies within a surface, edges the right way round.
     *
     * @param {Rect} rect @param {import('./resources.js').SurfaceDesc} desc
     */
    const rectWithin = (rect, desc)=>rect.left >= 0 && rect.top >= 0 && rect.right > rect.left
        && rect.bottom > rect.top && rect.right <= desc.Width && rect.bottom <= desc.Height;

    /** @param {import('./resources.js').SurfaceDesc} desc @returns {Rect} */
    const wholeOf = desc=>({ left: 0, top: 0, right: desc.Width, bottom: desc.Height });

    /**
     * Copies a rectangle between two colour formats in guest bytes, each
     * pixel through its colour: what StretchRect does between the formats
     * CheckDeviceFormatConversion names when neither surface is on the GPU.
     * False, and nothing written, where a format is not one of them or guest
     * memory is out of reach.
     *
     * @param {any} source @param {Rect} rect @param {any} destination
     * @param {{ x: number, y: number }} point
     */
    const convertBytes = (source, rect, destination, point)=>{
        const { guest } = services;
        const from = describe(source);
        const to = describe(destination);
        if (!guest || !CONVERTED.has(from.Format)
            || !CONVERTED.has(to.Format))
        {
            return false;
        }
        const fromBytes = FORMAT_INFO[from.Format].bytesPerPixel;
        const toBytes = FORMAT_INFO[to.Format].bytesPerPixel;
        const width = rect.right - rect.left;
        const unpack = WORD_COLOUR[from.Format];
        const opaque = from.Format === D3DFMT.X8R8G8B8 ? 0xff000000 : 0;
        const pack = packerOf(to.Format);
        for (let y = 0; y < rect.bottom - rect.top; y++)
        {
            const at = source.base + (rect.top + y) * pitchOf(from) + rect.left * fromBytes;
            const dest = destination.base + (point.y + y) * pitchOf(to) + point.x * toBytes;
            transformGuestRecords(guest, at, dest, width, fromBytes, toBytes, (out, start)=>{
                const into = new DataView(out.buffer, out.byteOffset, out.length);
                visitRecords(guest.foldBytes, at + start * fromBytes, out.length / toBytes,
                    fromBytes, (part, first)=>{
                        const input = new DataView(part.buffer, part.byteOffset, part.length);
                        let offset = first * toBytes;
                        for (let i = 0; i < part.length; i += fromBytes)
                        {
                            const colour = fromBytes === 2 ? unpack(input.getUint16(i, true))
                                : input.getUint32(i, true) | opaque;
                            if (toBytes === 2)
                            {
                                into.setUint16(offset, pack(colour), true);
                            }
                            else
                            {
                                into.setUint32(offset, colour, true);
                            }
                            offset += toBytes;
                        }
                    });
            });
        }
        return true;
    };

    /**
     * What a surface is to StretchRect: a render target (a target surface or
     * a target texture's level), a depth surface, a texture's level that is
     * not a target, or an offscreen plain surface.
     *
     * @param {any} surface @returns {'target' | 'depth' | 'texture' | 'plain'}
     */
    const stretchKindOf = surface=>{
        const desc = describe(surface);
        return FORMAT_INFO[desc.Format].depth ? 'depth'
            : (desc.Usage & D3DUSAGE.RENDERTARGET) !== 0 ? 'target'
                : surface.container ? 'texture' : 'plain';
    };

    /**
     * Repeat a packed pixel or compressed block. Consecutive rows use a single
     * stream, with the last partial chunk clipped to a whole pattern.
     *
     * @param {any} surface @param {Rect} rect @param {Uint8Array} pattern
     * @param {number} unit  pixels along a block edge
     */
    const fillPattern = (surface, rect, pattern, unit)=>{
        const { guest } = services;
        if (!guest)
        {
            return;
        }
        const pitch = pitchOf(describe(surface));
        const start = surface.base + rect.top / unit * pitch + rect.left / unit * pattern.length;
        const row = (Math.ceil(rect.right / unit) - rect.left / unit) * pattern.length;
        const rows = Math.ceil(rect.bottom / unit) - rect.top / unit;
        /** @param {Uint8Array} out */
        const repeat = out=>{
            out.set(pattern);
            for (let size = pattern.length; size < out.length; size *= 2)
            {
                out.copyWithin(size, 0, size);
            }
        };
        if (row === pitch)
        {
            writeRecords(guest, start, rows * row, repeat, pattern.length);
            return;
        }
        for (let y = 0; y < rows; y++)
        {
            writeRecords(guest, start + y * pitch, row, repeat, pattern.length);
        }
    };

    /** @param {any} surface @param {Rect} rect @param {number} colour */
    const fillBytes = (surface, rect, colour)=>
        fillPattern(surface, rect, packColour(describe(surface).Format, colour), 1);

    /**
     * One block of a DXT format holding a single colour, D3DCOLOR in: its two
     * end colours that colour as R5G6B5 and every index the first; the alpha
     * four bits a texel (DXT2, DXT3) or two equal end alphas (DXT4, DXT5).
     *
     * @param {number} format @param {number} colour
     * @returns {Uint8Array | null}  null for a compressed format with no such block here
     */
    const solidBlock = (format, colour)=>{
        const r = (colour >>> 16) & 0xff;
        const g = (colour >>> 8) & 0xff;
        const b = colour & 0xff;
        const a = colour >>> 24;
        const packed = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
        const colourBlock = [packed & 0xff, packed >> 8, packed & 0xff, packed >> 8, 0, 0, 0, 0];
        switch (format)
        {
            case D3DFMT.DXT1:
                return Uint8Array.from(colourBlock);
            case D3DFMT.DXT2:
            case D3DFMT.DXT3:
                return Uint8Array.from([...new Array(8).fill(((a >> 4) << 4) | (a >> 4)),
                    ...colourBlock]);
            case D3DFMT.DXT4:
            case D3DFMT.DXT5:
                return Uint8Array.from([a, a, 0, 0, 0, 0, 0, 0, ...colourBlock]);
            default:
                return null;
        }
    };

    /**
     * Fills a rectangle of a compressed surface's guest bytes with blocks of
     * one colour: a rectangle on whole blocks, or reaching the surface's edge.
     *
     * @param {any} surface @param {Rect} rect @param {Uint8Array} block
     */
    const fillBlocks = (surface, rect, block)=>fillPattern(surface, rect, block, 4);

    /**
     * A texture's storage, for whoever needs to know what a lock hands out.
     *
     * @param {{ width: number, height: number, levels: number, format: number, pool: number,
     *           usage: number, cube?: boolean, faceForgivesUnlock?: boolean,
     *           allocate?: (bytes: number) => number,
     *           free?: (address: number) => void }} spec
     *        `allocate` and `free`: where the levels are kept, when not in
     *        memory of the device's own.
     */
    const makeTexture = spec=>{
        // One of the NULL format is only drawn into: it has no pixels, and its levels, which
        // nobody can lock, no memory.
        const none = spec.format === D3DFMT.NULL;
        const kept = storageFor(spec.usage, spec.pool);
        const texture = textureOf({
            unkept: !none && services.takesSources === true && spec.pool === D3DPOOL.DEFAULT
                && (spec.usage & (D3DUSAGE.DYNAMIC | D3DUSAGE.RENDERTARGET
                    | D3DUSAGE.DEPTHSTENCIL)) === 0 && !FORMAT_INFO[spec.format].depth,
            redirtied: services.redirtied,
            ...spec,
            count: ()=>textureCount(spec.pool, spec.usage, none ? 0 :
                chainBytes(spec.format, spec.width, spec.height, 1, spec.levels)
                * (spec.cube ? 6 : 1)),
            allocate: spec.allocate ?? (none ? ()=>kept(4) : kept),
            free: spec.free ?? free,
            // This version refuses a lock rectangle that is not one.
            rejectsMalformedRects: true,
        });
        renderer?.trackTexture?.(texture, spec);
        return texture;
    };

    /**
     * A share is held as long as the program holds an object over it.
     *
     * @param {import('../internal/sharing.js').Share} share @param {any} resource
     */
    const heldTo = (share, resource)=>{
        const { release } = resource;
        let held = true;
        resource.release = ()=>{
            const left = release.call(resource);
            if (left === 0 && held)
            {
                held = false;
                services.sharing.letGo(share, device);
            }
            return left;
        };
    };

    /** @type {(() => void) | undefined} */
    let stopWatchingLoss;

    const { releasePalettes, ...palettes } = createPalettes(services.holds);

    /** What the device's last reference takes with it. */
    const teardown = ()=>{
        stopWatchingLoss?.();
        releasePalettes();
        showGamma(true);
        // What it kept bound goes with it.
        textures.clear();
        streams.clear();
        bindingMoves++;
        indices = rebound(indices, null);
        unbindShaders();
        recording?.letGo();
        rebound(renderTargets[0], null);
        unbindExtraTargets();
        renderTargets.fill(null);
        depthStencil = rebound(depthStencil, null);
        retireImplicitSurfaces();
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
        // An extended device whose application is not the active one is told
        // its window is covered, the frame made all the same.
        const answer = extended && occluded ? S_PRESENT_OCCLUDED : D3D_OK;
        return held ? answeredAfter(held, answer) : answer;
    };
    /** @param {Promise<void>} held @param {number} answer */
    const answeredAfter = (held, answer)=>held.then(()=>answer);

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
            backBuffers.forEach(surface=>pictures.drew(surface));
        }
    };

    /** The model with another chain's back buffer as its own. @param {any} backBuffer */
    const modelOf = backBuffer=>Object.create(model, { backBuffer: { get: ()=>backBuffer } });

    /**
     * A swap chain's back buffer presented: onto the display when the window
     * it goes into shows it, and otherwise drawn and kept, as a present into
     * a hidden window is. Which it is is the caller's to say, since only the
     * caller knows the windows.
     *
     * @param {any} backBuffer @param {boolean} shown
     * @returns {number | Promise<number>}
     */
    const presentChain = (backBuffer, shown)=>{
        if (deviceState !== DEVICE_STATE.OK)
        {
            return lostAnswer();
        }
        const own = backBuffer === backBuffers[0];
        shown ? renderer?.present(own ? model : modelOf(backBuffer)) : renderer?.submit(true);
        if (own)
        {
            flip();
        }
        return presented();
    };

    /** The state a plain device's reset puts back to what a new device has. */
    const resetState = ()=>{
        renderStates = createDefaultRenderStates({
            enableAutoDepthStencil: presentParameters.enableAutoDepthStencil === true,
            maxPointSize: caps.maxPointSize,
        });
        lights = new Map();
        lightsVersion++;
        stageStates.length = 0;
        transforms = new Map();
        writeMaterial(material, defaultMaterial());
        materialVersion++;
        clipPlanes = new Map();
        nPatchMode = 0;
        refusedSoftwareShader = false;
        unbindShaders();
        vertexConstants.clear();
        pixelConstants.clear();
        streams.clear();
        streamFrequencies.clear();
        textures.clear();
        bindingMoves++;
        indices = rebound(indices, null);
        baseVertexIndex = 0;
    };

    /**
     * What a front buffer holds, as A8R8G8B8, into a system-memory surface:
     * the display's picture, or what an additional swap chain last presented
     * -- black before it presented anything.
     *
     * @param {any} destination
     * @param {any} chain  An additional swap chain, or null for the display.
     * @returns {number | Promise<number>}
     */
    const readFrontInto = (destination, chain)=>{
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
            report('frontbuffer', 'GetFrontBufferData was refused: this build draws nothing'
                + ' it can read back');
            return D3DERR_INVALIDCALL;
        }
        if (presentParameters.windowed)
        {
            report('frontbuffer-windowed', 'GetFrontBufferData puts a windowed device\'s'
                + ' picture at the surface\'s corner, not where the window stands on the'
                + ' desktop');
        }
        const read = chain
            ? chain.presented ? renderer.readFront(chain.presented) : Promise.resolve(null)
            : renderer.readFront();
        return read.then((/** @type {any} */ image)=>{
            writeFrontBuffer(destination, image, guest);
            renderer.markDirty?.(destination);
            return D3D_OK;
        });
    };

    const refusedCommand = commandRefusals(report);
    /** What the ring's calls are made on: the device, or its methods with no settling first. */
    let ringDevice = /** @type {any} */ (null);
    /** The states of the ring owed to a device that only records, null where one draws. */
    let owed = /** @type {ReturnType<typeof createOwedStates> | null} */ (null);
    const device = {
        caps,
        get refCount(){
            return count.value;
        },
        get destroyed(){
            return count.destroyed;
        },
        addRef: ()=>count.addRef(),
        release: ()=>count.release(),
        // Where the guest's AddRef and Release find the device's count, and
        // its implicit resources' crossings of zero move it (`owner`).
        counter: count,

        /** The state machine's only input, and deliberately not a D3D method. */
        injectDeviceLoss(restorable = false){
            deviceState = restorable ? DEVICE_STATE.NOT_RESET : DEVICE_STATE.LOST;
        },

        /**
         * Whether the application has lost the activation, which a full-screen
         * extended device answers as its window being covered.
         *
         * @param {boolean} covered
         */
        occlude(covered){
            occluded = covered;
        },

        get deviceState(){
            return deviceState;
        },

        get recording(){
            return recording !== null;
        },

        TestCooperativeLevel(){
            if (extended)
            {
                return D3D_OK;
            }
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

        /** @param {{ direct3D?: any }} out */
        GetDirect3D(out){
            identity.direct3D.addRef();
            out.direct3D = identity.direct3D;
            return D3D_OK;
        },

        /** @param {{ parameters?: CreationParameters }} out */
        GetCreationParameters(out){
            out.parameters = {
                AdapterOrdinal: identity.AdapterOrdinal,
                DeviceType: identity.DeviceType,
                hFocusWindow: identity.hFocusWindow,
                BehaviorFlags: identity.BehaviorFlags,
            };
            return D3D_OK;
        },

        /**
         * Bytes, rounded the way this call always reports them. An extended
         * device's video memory is virtual: what its resources take is not
         * subtracted (Wine's d3d9ex test_vidmem_accounting).
         *
         * @returns {number}
         */
        GetAvailableTextureMem(){
            return extended
                ? (caps.videoMemory ?? AVAILABLE_TEXTURE_MEMORY) & ~0xfffff
                : videoMemory.available();
        },

        /**
         * A managed texture's storage is the guest's own memory: evicting it
         * takes every level up again from there on its next use, which is
         * what the program's locks without a dirty update wrote.
         */
        EvictManagedResources(){
            renderer?.evictManaged?.();
            return D3D_OK;
        },

        GetNumberOfSwapChains(){
            return 1;
        },

        /**
         * A device that can be reset still cannot present: the two answers
         * differ, and a program that resets on the strength of Present alone
         * never learns that the device came back.
         */
        /**
         * @param {boolean} [shown]  Whether the window it presents into shows the picture.
         * @returns {number | Promise<number>}
         */
        Present(shown = true){
            if (deviceState !== DEVICE_STATE.OK)
            {
                return lostAnswer();
            }
            presents++;
            return presentChain(backBuffers[0], shown);
        },

        /** Made through IDirect3D9Ex. */
        get extended(){
            return extended;
        },

        // --- Direct3D 9Ex's own ---

        /**
         * D3D_OK while the device can be used, D3DERR_DEVICEREMOVED once its
         * GPU is gone, S_PRESENT_OCCLUDED for a window while a full-screen
         * device's application is not the active one (`occlude`); asked of no
         * window, the device itself can be used. Whether a window is covered
         * by another is not known here.
         *
         * @param {number} [window]
         */
        CheckDeviceState(window = 0){
            if (deviceState !== DEVICE_STATE.OK)
            {
                return D3DERR_DEVICEREMOVED;
            }
            return occluded && window !== 0 ? S_PRESENT_OCCLUDED : D3D_OK;
        },

        /** @param {{ priority?: number }} out */
        GetGPUThreadPriority(out){
            out.priority = gpuThreadPriority;
            return D3D_OK;
        },

        /** @param {number} priority  -7 to 7. */
        SetGPUThreadPriority(priority){
            if (priority < -7 || priority > 7)
            {
                return D3DERR_INVALIDCALL;
            }
            gpuThreadPriority = priority;
            return D3D_OK;
        },

        /**
         * The device's own chain is the one there is to wait on; the wait is
         * the display's and not this device's to make.
         *
         * @param {number} chain
         */
        WaitForVBlank(chain){
            return chain === 0 ? D3D_OK : D3DERR_INVALIDCALL;
        },

        /**
         * Every resource is resident: a texture's storage is the guest's own
         * memory and its GPU copy lives as long as it does.
         *
         * @param {number} resources  How many were asked about.
         */
        CheckResourceResidency(resources){
            return resources > MAX_RESIDENCY_QUERY ? D3DERR_INVALIDCALL : D3D_OK;
        },

        /**
         * Up to 30 frames; zero stands for the default of three (Wine's
         * d3d9ex.c test_frame_latency).
         *
         * @param {number} latency
         */
        SetMaximumFrameLatency(latency){
            if (latency > MAX_FRAME_LATENCY)
            {
                return D3DERR_INVALIDCALL;
            }
            frameLatency = latency || DEFAULT_FRAME_LATENCY;
            return D3D_OK;
        },

        /** @param {{ latency?: number }} out */
        GetMaximumFrameLatency(out){
            out.latency = frameLatency;
            return D3D_OK;
        },

        /**
         * The Ex creates: the plain ones with a usage beside, which may only
         * be the restrictions on sharing and protected content (Wine's
         * d3d9ex.c test_create_depth_stencil_surface_ex).
         *
         * @param {number} width @param {number} height @param {number} format
         * @param {boolean} lockable @param {number} usage @param {{ surface?: any }} out
         */
        CreateRenderTargetEx(width, height, format, lockable, usage, out){
            return (usage & ~EX_SURFACE_USAGE) !== 0
                ? D3DERR_INVALIDCALL
                : device.CreateRenderTarget(width, height, format, lockable, out, usage);
        },

        /**
         * @param {number} width @param {number} height @param {number} format
         * @param {number} usage @param {{ surface?: any }} out
         */
        CreateDepthStencilSurfaceEx(width, height, format, usage, out){
            return (usage & ~EX_SURFACE_USAGE) !== 0
                ? D3DERR_INVALIDCALL
                : device.CreateDepthStencilSurface(width, height, format, out, usage);
        },

        /**
         * @param {number} width @param {number} height @param {number} format
         * @param {number} pool @param {number} usage @param {{ surface?: any }} out
         * @param {number} [userMemory]  The program's own memory to keep it in, 0 for none.
         */
        CreateOffscreenPlainSurfaceEx(width, height, format, pool, usage, out, userMemory = 0){
            return (usage & ~EX_SURFACE_USAGE) !== 0
                ? D3DERR_INVALIDCALL
                : device.CreateOffscreenPlainSurface(width, height, format, pool, out, usage,
                    userMemory);
        },

        /**
         * What Direct3D 9Ex shares: the handle of a resource just made, which every device of
         * the process that opens it has an object of its own over (`internal/sharing.js`).
         *
         * @param {any} resource
         * @param {number} [width] @param {number} [height] @param {number} [format]  of one that
         *     another device may open here: a texture of two dimensions, or a render target
         * @returns {number}
         */
        ShareResource(resource, width = 0, height = 0, format = 0){
            const { sharing } = services;
            const levels = resource.levels ?? 1;
            const share = sharing.share(resource, { format, size: { width, height, levels },
                desc: describedShare(width, height, levels, format) });
            if (format !== 0)
            {
                drawer()?.share(resource, share);
            }
            heldTo(share, resource);
            return share.key;
        },

        /**
         * A texture over what another device made shared, or a render target: of its size and
         * format, or refused.
         *
         * @param {number} key @param {number} width @param {number} height
         * @param {number} levels @param {number} usage @param {number} format
         * @param {{ texture?: any, surface?: any }} out @param {boolean} [target]
         * @returns {number}
         */
        OpenSharedResource(key, width, height, levels, usage, format, out, target = false){
            const { sharing } = services;
            const share = sharing.find(key);
            if (!share || share.nt || share.format !== format
                || share.size.width !== width || share.size.height !== height
                || share.size.levels !== (levels || fullMipCount(width, height)))
            {
                services.divergence?.('Direct3D 9', 'a shared handle is opened as a resource it is'
                    + ' not of, or of a kind only its own device has: refused');
                return D3DERR_INVALIDCALL;
            }
            const hr = target ? device.CreateRenderTarget(width, height, format, false, out)
                : device.CreateTexture(width, height, levels, usage, format, D3DPOOL.DEFAULT, out);
            if (hr === D3D_OK)
            {
                const made = target ? out.surface : out.texture;
                sharing.hold(share);
                drawer()?.share(made, share);
                heldTo(share, made);
            }
            return hr;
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

        /** What the renderer has done and declined to do. Null without a backend. */
        /** What a live view reads once a frame (`figures.js`). Null without a backend. */
        figures: ()=>renderer?.figures() ?? null,

        diagnostics(){
            return renderer
                // cold: for a report. A ramp of zeros is a black screen no draw explains.
                ? Object.assign(renderer.diagnostics(), { held: storage.held(), shadersMade,
                    gamma: { set: gammaSet, shown: gammaShown, windowed: presentParameters.windowed,
                        red: [gammaRamp.red[0], gammaRamp.red[128], gammaRamp.red[255]] } })
                : null;
        },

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
                return runCommands(ringDevice, records, objects,
                    refusedCommand, from, to, null, owed);
            }
            finally
            {
                textures.settle();
            }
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
         * What the command ring's routines check a call against in the guest
         * (`seam/shadow.js`) includes the conditions checked in streamBias.
         * Only a draw can report a stream the device cannot read.
         * @param {import('../seam/shadow.js').RingWriter} write
         * @param {(surface: object) => object} [proxyOf]
         */
        ringState(write, proxyOf){
            const declared = vertexDeclaration.declaration !== null
                && (vertexDeclaration.fvf === 0 || (vertexDeclaration.fvf & 0xe) !== 0);
            const target = renderTargets[0];
            const size = target ? describe(target) : null;
            const zero = streams.get(0);
            const drawable = (inScene ? 1 : 0) | (declared ? 2 : 0)
                | ((streamBias(false) ?? DRAWS_NOTHING) >= 0 ? 4 : 0) | (indices ? 8 : 0)
                | (zero?.buffer && zero.stride > 0 && (zero.offset % zero.stride) % 4 === 0
                    ? 64 : 0)
                | (depthStencil ? 16 : 0)
                | (depthStencil && holdsStencil(describe(depthStencil).Format) ? 32 : 0);
            write.draw(drawable, size?.Width ?? 0, size?.Height ?? 0, caps.maxUserClipPlanes,
                device.TestCooperativeLevel() === D3D_OK ? 0 : 1,
                services.renderedElsewhere === true || services.drawsNothing === true ? 1 : 0);
            write.validate(0, vertexDeclaration.fvf >>> 0);
            write.scissor(scissor);
            write.software(softwareVertexProcessing);
            write.targets(proxyOf && target ? proxyOf(target) : target ?? null,
                proxyOf && depthStencil ? proxyOf(depthStencil) : depthStencil ?? null);
            if (write.rebound(bindingMoves + textures.moves + streams.moves))
            {
                for (let stage = 0; stage < BOUND.STAGE_COUNT; stage++)
                {
                    write.bound(BOUND.STAGES + stage, boundAs(textures.get(stage), proxyOf));
                }
                for (let sampler = 0; sampler < BOUND.SAMPLER_COUNT; sampler++)
                {
                    write.bound(BOUND.SAMPLERS + sampler,
                        boundAs(textures.get(D3DDMAPSAMPLER + sampler), proxyOf));
                }
                for (let index = 0; index < BOUND.STREAM_COUNT; index++)
                {
                    const held = streams.get(index);
                    write.bound(BOUND.STREAMS + index, boundAs(held?.buffer, proxyOf));
                    write.streamPlace(index, held?.offset ?? 0, held?.stride ?? 0);
                }
                write.bound(BOUND.INDICES, boundAs(indices, proxyOf));
                write.bound(BOUND.DECLARATION, boundAs(vertexDeclaration.declaration, proxyOf));
                write.bound(BOUND.VERTEX_SHADER, boundAs(vertexShader, proxyOf));
                write.bound(BOUND.PIXEL_SHADER, boundAs(pixelShader, proxyOf));
                write.vertexFormat(boundFormat());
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
            if (!extended && deviceState !== DEVICE_STATE.LOST)
            {
                deviceState = DEVICE_STATE.NOT_RESET;
            }
            return D3DERR_INVALIDCALL;
        },

        /**
         * Reset puts the device back to what it was created as: no scene open,
         * default state, implicit surfaces at the new size, usable again.
         *
         * Two refusals. A device lost beyond recovery cannot be reset at all.
         * And a reset while the program still holds a default-pool resource --
         * its own, or one of the device's back buffers -- fails and leaves the
         * device needing a reset, which is how a program that forgot to
         * release something finds out: it sees DEVICENOTRESET from then on.
         *
         * An Ex device's resources outlive a reset, so none stops one, and its
         * state is kept but for the targets, the viewport's rectangle and the
         * scissor, which take the new back buffer.
         *
         * A Reset played from a recording (`asRecorded`) has already been
         * answered to the program by the recording device, which counts what
         * the program holds: one this side still counts held is a reference
         * of its own the program never took, said once rather than refused.
         *
         * @param {import("./validity.js").PresentParameters} [next]
         * @param {boolean} [asRecorded]
         */
        Reset(next, asRecorded = false){
            if (deviceState === DEVICE_STATE.LOST)
            {
                return lostAnswer();
            }
            if (next)
            {
                const hr = validatePresentParameters(next, extended);
                if (hr !== D3D_OK)
                {
                    return hr;
                }
            }
            if (!extended && defaultPoolResourcesHeld() && asRecorded)
            {
                report('reset-held', 'a Reset the program was answered D3D_OK went ahead here'
                    + ' with a default-pool resource or back buffer held that the program does'
                    + ' not hold');
            }
            else if (!extended && defaultPoolResourcesHeld())
            {
                deviceState = DEVICE_STATE.NOT_RESET;
                return D3DERR_INVALIDCALL;
            }
            // Beside the surfaces there are: a Reset with no room for its own keeps those,
            // and is to be asked for again (A321).
            const wanted = next ? normalisePresentParameters(next) : presentParameters;
            const made = storage.whole(()=>makeImplicitSurfaces(wanted), null, 'Reset');
            if (made === null)
            {
                deviceState = DEVICE_STATE.NOT_RESET;
                return E_OUTOFMEMORY;
            }
            presentParameters = wanted;
            // An extended device's scene outlives a reset (Wine's d3d9ex
            // test_scene); a plain one's ends with it.
            if (!extended)
            {
                inScene = false;
            }
            recording?.letGo();
            recording = null;
            deviceState = DEVICE_STATE.OK;
            if (!extended)
            {
                resetState();
            }
            adoptImplicitSurfaces(made);
            adoptBackBuffers();
            renderTargets[0] = rebound(renderTargets[0], backBuffers[0]);
            // A reset leaves the back buffer the only target (Wine's d3d9
            // test_reset_resources).
            unbindExtraTargets();
            depthStencil = rebound(depthStencil, autoDepthStencil);
            const target = describe(backBuffers[0]);
            // An extended device keeps the depth range it had.
            viewport = viewportState({
                x: 0, y: 0, width: target.Width, height: target.Height,
                ...(extended
                    ? { minDepth: viewport.rect.minDepth, maxDepth: viewport.rect.maxDepth }
                    : {}),
            });
            scissor = wholeOf(target);
            marks.raiseAll();
            // The ramp outlasts the reset; whether it is shown follows the mode.
            showGamma();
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
            // A program sets the value already there constantly; doing nothing
            // keeps a renderer's preparation of the state it already has.
            if (!recording && renderStates.get(state) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.renderStates.set(state, unsignedOf(value));
                return D3D_OK;
            }
            renderStates.set(state, unsignedOf(value));
            marks.states.raise();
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
            if (!light)
            {
                return D3DERR_INVALIDCALL;
            }
            // Set again with what it holds, as a program that sets its lights
            // before every model does: observably nothing, and a new version
            // would have every draw after it name its state again.
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index,
                    { light: copyLight(light), enabled: held?.enabled ?? false });
                return D3D_OK;
            }
            const existing = lights.get(index);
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
         * existence, so the read that follows succeeds.
         *
         * @param {number} index
         * @param {boolean} enable
         */
        LightEnable(index, enable){
            if (!recording && lights.get(index)?.enabled === (enable === true))
            {
                return D3D_OK;
            }
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index,
                    { light: held?.light ?? null, enabled: enable === true });
                return D3D_OK;
            }
            const record = lights.get(index) ?? { light: defaultLight(), enabled: false };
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
         * @param {number} stage
         * @param {any} texture
         */
        SetTexture(stage, texture){
            if (stage < 0 || (stage >= STAGE_COUNT && !isSampler(stage)))
            {
                return D3DERR_INVALIDCALL;
            }
            if (!recording && (textures.get(stage) ?? null) === (texture ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.textures.set(stage, texture ?? null);
                return D3D_OK;
            }
            if (texture)
            {
                textures.set(stage, texture);
            }
            else
            {
                textures.delete(stage);
            }
            marks.textures.raise();
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {{ texture?: any }} out
         */
        GetTexture(stage, out){
            if (stage < 0 || (stage >= STAGE_COUNT && !isSampler(stage)))
            {
                return D3DERR_INVALIDCALL;
            }
            out.texture = handOut(textures.get(stage) ?? null, 'GetTexture');
            return D3D_OK;
        },

        /**
         * A type outside this version's list is accepted and ignored, which is
         * what the runtime does with one; a stage past the last is refused.
         *
         * @param {number} stage
         * @param {number} type   D3DTSS, as Direct3D 9 numbers them
         * @param {number} value
         */
        SetTextureStageState(stage, type, value){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!STAGE_STATE_TYPES.has(type))
            {
                return D3D_OK;
            }
            if (!recording && stageStatesFor(stage).get(type) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.stageStates.set((stage << 8) | type, unsignedOf(value));
                return D3D_OK;
            }
            stageStatesFor(stage).set(type, unsignedOf(value));
            marks.states.raise();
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
            if (!STAGE_STATE_TYPES.has(type))
            {
                return D3D_OK;
            }
            out.value = stageStatesFor(stage).get(type) ?? 0;
            return D3D_OK;
        },

        /**
         * @param {number} sampler
         * @param {number} type   D3DSAMP
         * @param {number} value
         */
        SetSamplerState(sampler, type, value){
            if (!isSampler(sampler) || !SAMPLER_STATE_TYPES.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            if (!recording
                && stageStatesFor(sampler).get(SAMPLER_STATE_KEY[type]) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.samplerStates.set((sampler << 8) | type, unsignedOf(value));
                return D3D_OK;
            }
            stageStatesFor(sampler).set(SAMPLER_STATE_KEY[type], unsignedOf(value));
            marks.states.raise();
            return D3D_OK;
        },

        /**
         * @param {number} sampler
         * @param {number} type   D3DSAMP
         * @param {{ value?: number }} out
         */
        GetSamplerState(sampler, type, out){
            if (!isSampler(sampler) || !SAMPLER_STATE_TYPES.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            out.value = stageStatesFor(sampler).get(SAMPLER_STATE_KEY[type]) ?? 0;
            return D3D_OK;
        },

        /**
         * @param {number} type      D3DTS
         * @param {ArrayLike<number>} matrix  Sixteen floats, row-major as D3DMATRIX lays them.
         */
        SetTransform(type, matrix){
            if (!matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.transforms.set(type, new Float32Array(matrix));
                return D3D_OK;
            }
            // Setting the matrix already there is nothing, as for every other
            // state. The world moves before most draws, and the renderer
            // reads it afresh on every draw rather than by the version; nothing
            // keeps the matrix the device holds past the call that reads it
            // -- a state block, GetTransform and the renderer copy it -- so a
            // new world is written over it rather than made.
            const held = transforms.get(type);
            if (held && sameMatrix(held, matrix))
            {
                return D3D_OK;
            }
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
         *        A type never written reads back as the identity, which is what
         *        an untouched transform is, rather than as a failure.
         */
        GetTransform(type, out){
            // A seam consumes the read-only matrix before returning to the program.
            const matrix = transforms.get(type) ?? IDENTITY;
            out.matrix = out.borrow ? matrix : new Float32Array(matrix);
            return D3D_OK;
        },

        /**
         * The given matrix times the current one, as Direct3D documents it
         * ("pMatrix times" the state) and Wine computes it: the given matrix
         * is applied first, inside what was there.
         *
         * @param {number} type
         * @param {ArrayLike<number>} matrix
         */
        MultiplyTransform(type, matrix){
            if (!matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            const product = multiplyMatrices(matrix, transforms.get(type) ?? IDENTITY);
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
         * A plane past the device's last is the last: any index is taken,
         * and every one from MaxUserClipPlanes - 1 up is the same plane
         * (test_clip_planes_limits).
         *
         * @param {number} index
         * @param {ArrayLike<number>} plane  Four floats.
         */
        SetClipPlane(index, plane){
            if (!plane || plane.length !== 4 || caps.maxUserClipPlanes === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const at = clipPlaneAt(index);
            if (recording)
            {
                recording.clipPlanes.set(at, new Float32Array(plane));
                return D3D_OK;
            }
            const held = clipPlanes.get(at);
            if (held === undefined || !samePlane(held, plane))
            {
                clipPlanes.set(at, new Float32Array(plane));
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ plane?: Float32Array }} out
         */
        GetClipPlane(index, out){
            if (caps.maxUserClipPlanes === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            out.plane = new Float32Array(clipPlanes.get(clipPlaneAt(index)) ?? NO_PLANE);
            return D3D_OK;
        },

        /** @param {{ ClipUnion: number, ClipIntersection: number }} status */
        SetClipStatus(status){
            if (!status)
            {
                return D3DERR_INVALIDCALL;
            }
            clipStatus = { ClipUnion: status.ClipUnion >>> 0,
                ClipIntersection: status.ClipIntersection >>> 0 };
            return D3D_OK;
        },

        /** @param {{ status?: { ClipUnion: number, ClipIntersection: number } }} out */
        GetClipStatus(out){
            out.status = { ...clipStatus };
            return D3D_OK;
        },

        /**
         * The rectangle is kept as given: a program sets one larger than the
         * target and expects it back, and the clip to the target is the
         * renderer's business at the draw.
         *
         * @param {Rect} rect
         */
        SetScissorRect(rect){
            if (!rect)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.scissor = { ...rect };
                return D3D_OK;
            }
            scissor.left = rect.left;
            scissor.top = rect.top;
            scissor.right = rect.right;
            scissor.bottom = rect.bottom;
            return D3D_OK;
        },

        /** @param {{ rect?: Rect }} out */
        GetScissorRect(out){
            out.rect = { ...scissor };
            return D3D_OK;
        },

        /**
         * Only a device created for mixed processing can switch; the others
         * are what they were created as.
         *
         * @param {boolean} software
         */
        SetSoftwareVertexProcessing(software){
            if (!mixedVertexProcessing)
            {
                return software === softwareVertexProcessing ? D3D_OK : D3DERR_INVALIDCALL;
            }
            if (softwareVertexProcessing !== (software === true))
            {
                refusedSoftwareShader = false;
            }
            softwareVertexProcessing = software === true;
            return D3D_OK;
        },

        /** @returns {boolean} */
        GetSoftwareVertexProcessing(){
            return softwareVertexProcessing;
        },

        /**
         * Kept and read back; nothing tessellates. A program that checks the
         * capability block finds no N-patch support and never sets this.
         *
         * @param {number} segments
         */
        SetNPatchMode(segments){
            if (recording)
            {
                recording.nPatchMode = segments;
                return D3D_OK;
            }
            nPatchMode = segments;
            return D3D_OK;
        },

        /** @returns {number} */
        GetNPatchMode(){
            return nPatchMode;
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

        /** @param {{ ramp?: GammaRamp }} out */
        GetGammaRamp(out){
            out.ramp = {
                red: Uint16Array.from(gammaRamp.red),
                green: Uint16Array.from(gammaRamp.green),
                blue: Uint16Array.from(gammaRamp.blue),
            };
        },

        ...palettes,

        /**
         * Noted and nothing else. The mode exists so that a GDI dialog can be
         * drawn over a full-screen device; here the window is the browser's
         * and every dialog is drawn by the same path as the frame.
         *
         * @param {boolean} enable
         */
        SetDialogBoxMode(enable){
            dialogBoxMode = enable === true;
            return D3D_OK;
        },

        get dialogBoxMode(){
            return dialogBoxMode;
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
            const desc = describe(surface);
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

        /**
         * The vertex format: in this version a declaration made from it, so
         * that a program reading the declaration back gets one. Zero is
         * accepted and does nothing, which is what the runtime does with it.
         *
         * @param {number} value
         */
        SetFVF(value){
            const fvf = value >>> 0;
            // Set again as well: its routine leaves the declaration for the host to say.
            bindingMoves++;
            if (fvf === 0)
            {
                return D3D_OK;
            }
            let declaration = fvfDeclarations.get(fvf);
            if (!declaration)
            {
                const elements = elementsOfFvf(fvf, { asDirect3D9: true });
                if (!elements)
                {
                    return D3DERR_INVALIDCALL;
                }
                // Owned by the device, which holds no reference a program
                // counts: the same object comes back every time, and its count
                // is the program's alone, as an implicit surface's is (Wine's
                // test_fvf_decl_management: three Gets, a count of three).
                declaration = createVertexDeclaration({
                    elements, fvf, count: implicitCount(),
                });
                fvfDeclarations.set(fvf, declaration);
            }
            if (!recording && vertexDeclaration.declaration === declaration)
            {
                return D3D_OK;
            }
            const next = declaration.asBound;
            if (recording)
            {
                recording.vertexDeclaration = next;
                return D3D_OK;
            }
            bindDeclaration(next);
            marks.shaders.raise();
            return D3D_OK;
        },

        /**
         * The format the current declaration was made from. A declaration the
         * program made itself has none, even when its elements describe one.
         *
         * @param {{ fvf?: number }} out
         */
        GetFVF(out){
            out.fvf = boundFormat();
            return D3D_OK;
        },

        /**
         * @param {readonly import('./declaration.js').VertexElement[] | null} elements
         *        Without the sentinel.
         * @param {{ declaration?: any }} out
         */
        CreateVertexDeclaration(elements, out){
            if (!elements || !out)
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = validateElements(elements);
            if (hr !== D3D_OK)
            {
                return hr;
            }
            out.declaration = createVertexDeclaration({ elements, count: explicitCount() });
            return D3D_OK;
        },

        /** @param {any} declaration  null unbinds. */
        SetVertexDeclaration(declaration){
            // Set again, it changes nothing a draw reads. A program that sets
            // its declaration before every draw would otherwise move the
            // state's version every draw, and every preparation keyed to it.
            bindingMoves++;
            if (!recording && vertexDeclaration.declaration === (declaration ?? null))
            {
                return D3D_OK;
            }
            const next = declaration?.asBound ?? NO_DECLARATION;
            if (recording)
            {
                recording.vertexDeclaration = next;
                return D3D_OK;
            }
            bindDeclaration(next);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ declaration?: any }} out */
        GetVertexDeclaration(out){
            const declaration = vertexDeclaration.declaration;
            if (declaration)
            {
                declaration.addRef();
            }
            out.declaration = declaration;
            return D3D_OK;
        },

        /**
         * A shader is made only when the device advertises its version: a
         * program that checked the capability block has already taken the other
         * path, and one that did not is told at the create rather than drawn
         * wrong at every frame after it.
         *
         * @param {Uint32Array | ArrayLike<number> | null} tokens
         * @param {{ shader?: any }} out
         */
        CreateVertexShader(tokens, out){
            return createShaderObject(SHADER_KIND.VERTEX, caps.vertexShaderVersion, tokens, out);
        },

        /** @param {any} shader  null unbinds. */
        SetVertexShader(shader){
            if (!recording && vertexShader === (shader ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.vertexShader = shader ?? null;
                return D3D_OK;
            }
            refusedSoftwareShader = false;
            bindingMoves++;
            vertexShader = rebound(vertexShader, shader ?? null);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ shader?: any }} out */
        GetVertexShader(out){
            if (vertexShader)
            {
                vertexShader.addRef();
            }
            out.shader = vertexShader;
            return D3D_OK;
        },

        /**
         * @param {Uint32Array | ArrayLike<number> | null} tokens
         * @param {{ shader?: any }} out
         */
        CreatePixelShader(tokens, out){
            return createShaderObject(SHADER_KIND.PIXEL, caps.pixelShaderVersion, tokens, out);
        },

        /** @param {any} shader */
        SetPixelShader(shader){
            if (!recording && pixelShader === (shader ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.pixelShader = shader ?? null;
                return D3D_OK;
            }
            bindingMoves++;
            pixelShader = rebound(pixelShader, shader ?? null);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ shader?: any }} out */
        GetPixelShader(out){
            if (pixelShader)
            {
                pixelShader.addRef();
            }
            out.shader = pixelShader;
            return D3D_OK;
        },

        // The six constant setters and their readers. A set while recording
        // goes into the block one register at a time; a get reads the device.

        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantF: (start, values, n)=>setConstants(
            vertexConstants, 'floats', start, values, n, 'vertexConstantsF'),
        /** @param {number} start @param {number} n @param {{ values?: Float32Array }} out */
        GetVertexShaderConstantF: (start, n, out)=>vertexConstants.getF(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantI: (start, values, n)=>setConstants(
            vertexConstants, 'ints', start, values, n, 'vertexConstantsI'),
        /** @param {number} start @param {number} n @param {{ values?: Int32Array }} out */
        GetVertexShaderConstantI: (start, n, out)=>vertexConstants.getI(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantB: (start, values, n)=>setConstants(
            vertexConstants, 'bools', start, values, n, 'vertexConstantsB'),
        /** @param {number} start @param {number} n @param {{ values?: Uint32Array }} out */
        GetVertexShaderConstantB: (start, n, out)=>vertexConstants.getB(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantF: (start, values, n)=>setConstants(
            pixelConstants, 'floats', start, values, n, 'pixelConstantsF'),
        /** @param {number} start @param {number} n @param {{ values?: Float32Array }} out */
        GetPixelShaderConstantF: (start, n, out)=>pixelConstants.getF(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantI: (start, values, n)=>setConstants(
            pixelConstants, 'ints', start, values, n, 'pixelConstantsI'),
        /** @param {number} start @param {number} n @param {{ values?: Int32Array }} out */
        GetPixelShaderConstantI: (start, n, out)=>pixelConstants.getI(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantB: (start, values, n)=>setConstants(
            pixelConstants, 'bools', start, values, n, 'pixelConstantsB'),
        /** @param {number} start @param {number} n @param {{ values?: Uint32Array }} out */
        GetPixelShaderConstantB: (start, n, out)=>pixelConstants.getB(start, n, out),

        /**
         * What the two stages are running: the format a fixed-function draw
         * reads, and -- when a shader is bound -- everything the renderer
         * needs to build the program: the parsed shaders, the declaration
         * and the constant files, all live views.
         */
        get stageProcessing(){
            // Asked for by every draw: the answer is kept while the shaders and
            // the declaration it was made from are the ones bound.
            const held = heldProcessing;
            const { answer, program } = stages;
            if (held.vertexShader === vertexShader && held.pixelShader === pixelShader
                && held.declaration === vertexDeclaration)
            {
                return answer;
            }
            held.vertexShader = vertexShader;
            held.pixelShader = pixelShader;
            held.declaration = vertexDeclaration;
            const vertex = drawnVertexShader();
            answer.vertexShader = vertex ? vertex.id : 0;
            answer.fvf = effectiveFvf();
            answer.fixedFunctionLayout = fixedFunctionLayout();
            answer.fixedFunctionVertex = !vertex;
            answer.pixelShader = pixelShader ? pixelShader.id : 0;
            answer.program = vertex || pixelShader ? program : null;
            program.vertexShader = vertex ?? null;
            program.vertexId = vertex?.id ?? 0;
            program.pixelShader = pixelShader ?? null;
            program.pixelId = pixelShader?.id ?? 0;
            program.declaration = vertexDeclaration.declaration?.elements ?? null;
            program.declarationId = vertexDeclaration.declaration?.id ?? 0;
            return answer;
        },

        /**
         * Clears the viewport, or the given rectangles within it, and within
         * the scissor rectangle when the scissor test is on: a viewport smaller
         * than the target leaves everything outside it alone, and so does the
         * scissor. An array with a count of zero names no rectangle and clears
         * nothing; a count without an array is the whole viewport.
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
                    && !holdsStencil(describe(depthStencil).Format))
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
                drewTargets();
            }
            const cut = (renderStates.get(D3DRS.SCISSORTESTENABLE) ?? 0) !== 0;
            renderer?.clear(model, rects, flags, color >>> 0, z, stencil, rectCount,
                cut ? scissor : undefined);
            return D3D_OK;
        },

        /**
         * @param {number} type D3DPRIMITIVETYPE
         * @param {number} startVertex
         * @param {number} primitiveCount
         */
        DrawPrimitive(type, startVertex, primitiveCount){
            const bias = streamBias();
            if (drawPreconditions(type, primitiveCount) !== D3D_OK || bias === null)
            {
                return D3DERR_INVALIDCALL;
            }
            if (bias === DRAWS_NOTHING)
            {
                return D3D_OK;
            }
            noteUndrawable();
            drewTargets();
            if (services.drawsFrom)
            {
                reportDynamicReads(services.drawsFrom, drawnStreams(), startVertex,
                    vertexCountOf(type, primitiveCount));
            }
            renderer?.drawPrimitive(model, type, startVertex + bias, primitiveCount);
            return D3D_OK;
        },

        /**
         * The base vertex is an argument of the draw in this version, where
         * D3D8 carried it on the index binding. The minimum index and vertex
         * count are hints, which say only which bytes a later lock must not
         * overwrite under the draw.
         *
         * @param {number} type
         * @param {number} base
         * @param {number} minIndex
         * @param {number} numVertices
         * @param {number} startIndex
         * @param {number} primitiveCount
         */
        DrawIndexedPrimitive(type, base, minIndex, numVertices, startIndex, primitiveCount){
            const bias = streamBias();
            if (drawPreconditions(type, primitiveCount) !== D3D_OK || bias === null)
            {
                return D3DERR_INVALIDCALL;
            }
            // No index buffer is not checked either: the draw answers D3D_OK
            // and, reading indices from nothing, draws nothing (Wine's d3d9
            // test_draw_indexed).
            if (!indices)
            {
                report('draw-indices', 'an indexed draw with no index buffer drew nothing');
                return D3D_OK;
            }
            if (bias === DRAWS_NOTHING)
            {
                return D3D_OK;
            }
            noteUndrawable();
            drewTargets();
            baseVertexIndex = base + bias;
            if (services.drawsFrom)
            {
                if (indexedRead)
                {
                    indexedRead.base = base;
                }
                reportDynamicReads(services.drawsFrom, drawnStreams(), base + minIndex, numVertices,
                    indices, startIndex, vertexCountOf(type, primitiveCount),
                    indexedRead);
                reportProcessorReads(services.drawReads, services.guest, renderStates, type,
                    model.stream, base + minIndex, numVertices, indices, startIndex,
                    vertexCountOf(type, primitiveCount));
            }
            renderer?.drawIndexedPrimitive(model, type, startIndex, primitiveCount, minIndex,
                numVertices);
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
            if (drawPreconditions(type, primitiveCount) !== D3D_OK || !vertexData || !(stride > 0)
                || vertexData.length < vertexCountOf(type, primitiveCount) * stride)
            {
                // Refused, it has let stream zero's buffer go all the same,
                // keeping its offset and stride (Wine's d3d9 test_draw_indexed).
                bindingMoves++;
                stream(0).buffer = rebound(stream(0).buffer, null);
                return D3DERR_INVALIDCALL;
            }
            noteUndrawable();
            drewTargets();
            renderer?.drawPrimitiveUp(model, type, primitiveCount, vertexData, stride);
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
            // The indices count from the first vertex; minIndex only says where
            // the range they use begins.
            const reach = minIndex + numVertices;
            if (drawPreconditions(type, primitiveCount) !== D3D_OK || !vertexData || !indexData
                || !(stride > 0) || vertexData.length < reach * stride)
            {
                // Refused, it has let the index buffer go all the same.
                unbindIndices();
                return D3DERR_INVALIDCALL;
            }
            noteUndrawable();
            drewTargets();
            renderer?.drawIndexedPrimitiveUp(model, type, reach, primitiveCount, indexData,
                indexFormat, vertexData, stride);
            unbindStreamZero();
            unbindIndices();
            return D3D_OK;
        },

        // Nothing tessellates: the capability block claims no patches, and a
        // program that draws one anyway is refused rather than drawn wrong.
        DrawRectPatch: ()=>D3DERR_INVALIDCALL,
        DrawTriPatch: ()=>D3DERR_INVALIDCALL,
        DeletePatch: ()=>D3DERR_INVALIDCALL,

        /**
         * The fixed-function transform and lighting of `vertices` vertices from
         * `start`, read through the bound declaration as a draw reads them,
         * into a vertex buffer from `destinationIndex`, laid out as
         * `declaration` describes or, without one, as the buffer's own format
         * (Wine's d3d9 visual.c test_sysmem_draw). A vertex shader would run
         * in software here, which nothing does, so it is refused.
         *
         * @param {number} start @param {number} destinationIndex @param {number} vertices
         * @param {any} destination @param {any} declaration @param {number} flags D3DPV
         */
        ProcessVertices(start, destinationIndex, vertices, destination, declaration, flags){
            if (!destination || destination.type !== D3DRTYPE.VERTEXBUFFER)
            {
                return D3DERR_INVALIDCALL;
            }
            if (vertexShader || !services.guest)
            {
                report('process', vertexShader
                    ? 'ProcessVertices through a vertex shader was refused: no shader runs on'
                        + ' the processor'
                    : 'ProcessVertices was refused: this build cannot write guest memory');
                return D3DERR_INVALIDCALL;
            }
            if (services.processRecorded && services.renderedElsewhere && services.drawsFrom)
            {
                return services.processRecorded(device, services.guest, model, start,
                    destinationIndex, vertices, destination, declaration, flags);
            }
            const fvf = effectiveFvf();
            const attributes = fvf !== 0
                ? decodeFvf(fvf).attributes.map(attribute=>({ ...attribute, stream: 0 }))
                : fixedFunctionLayout()?.attributes ?? null;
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
                            base: source.buffer.base + source.offset,
                            stride: source.stride,
                            vertices: Math.floor(
                                (source.buffer.length - source.offset) / source.stride),
                        }
                        : null;
                },
                start, count: vertices, destination, destinationIndex, flags,
                destinationFvf: declaration
                    ? declaration.fvf || fvfOfElements(declaration.elements)
                    : destination.fvf ?? 0,
                renderer,
            });
        },

        /** @param {any} buffer */
        SetIndices(buffer){
            if (!recording && indices === (buffer ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.indices = buffer ?? null;
                return D3D_OK;
            }
            // Which buffer the indices come from shapes no preparation.
            bindingMoves++;
            indices = rebound(indices, buffer ?? null);
            return D3D_OK;
        },

        /** @param {{ buffer?: any }} out */
        GetIndices(out){
            out.buffer = handOut(indices, 'GetIndices');
            return D3D_OK;
        },

        /**
         * Unbinding leaves the stride and offset where they were. That is not
         * tidiness lost: a program reads them back after unbinding and expects
         * the previous values, so clearing the whole record is a defect.
         *
         * @param {number} index
         * @param {any} buffer
         * @param {number} offset
         * @param {number} stride
         */
        SetStreamSource(index, buffer, offset, stride){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            const bound = stream(index);
            if (!recording && bound.buffer === (buffer ?? null)
                && (!buffer || (bound.offset === offset && bound.stride === stride)))
            {
                return D3D_OK;
            }
            if (recording)
            {
                const held = recording.streams.get(index) ?? bound;
                recording.streams.set(index, {
                    buffer: buffer ?? null,
                    offset: buffer ? offset : held.offset,
                    stride: buffer ? stride : held.stride,
                });
                return D3D_OK;
            }
            // Another buffer at the stride the stream had is a binding: a
            // preparation reads the stride, never the buffer. A stream with
            // none is read at a stride of zero, but for the first, whose
            // stride each draw names.
            const sameStride = index === 0 ? !buffer || bound.stride === stride
                : (bound.buffer ? bound.stride : 0) === (buffer ? stride : 0);
            if (!sameStride)
            {
                marks.streams.raise();
            }
            bindingMoves++;
            bound.buffer = rebound(bound.buffer, buffer ?? null);
            if (buffer)
            {
                bound.offset = offset;
                bound.stride = stride;
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ buffer?: any, offset?: number, stride?: number }} out
         */
        GetStreamSource(index, out){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = stream(index);
            out.buffer = handOut(record.buffer, 'GetStreamSource');
            out.offset = record.offset;
            out.stride = record.stride;
            return D3D_OK;
        },

        /**
         * A frequency is a count, or a count with one of two flags; both flags
         * at once is nothing, and instance data on stream zero is refused
         * because that stream carries the geometry.
         *
         * @param {number} index
         * @param {number} frequency
         */
        SetStreamSourceFreq(index, frequency){
            const both = (STREAMSOURCE_INDEXEDDATA | STREAMSOURCE_INSTANCEDATA) >>> 0;
            const flags = (frequency & both) >>> 0;
            const divider = (frequency & ~both) >>> 0;
            // A divider of zero is refused alone and taken with a flag
            // (Wine's d3d9 stream_test: INDEXEDDATA | 0, INSTANCEDATA | 0).
            if (index < 0 || index >= MAX_STREAMS || (divider === 0 && flags === 0)
                || flags === both
                || (index === 0 && flags === STREAMSOURCE_INSTANCEDATA))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.streamFrequencies.set(index, frequency >>> 0);
                return D3D_OK;
            }
            streamFrequencies.set(index, frequency >>> 0);
            marks.streams.raise();
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ frequency?: number }} out
         */
        GetStreamSourceFreq(index, out){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            out.frequency = streamFrequencies.get(index) ?? 1;
            return D3D_OK;
        },

        /**
         * A target at one of the indices a pixel shader's oC0 to oC3 write.
         * The first is never none; a later one may be let go of, and only the
         * first resets the viewport and the scissor (Wine's d3d9
         * multiple_rendertargets_test, test_set_rt_vp_scissor).
         *
         * @param {number} index
         * @param {any} surface
         */
        SetRenderTarget(index, surface){
            if (index >= SIMULTANEOUS_TARGETS || (index === 0 && !surface))
            {
                return D3DERR_INVALIDCALL;
            }
            if (!surface)
            {
                renderTargets[index] = rebound(renderTargets[index], null);
                noteExtraTargets();
                marks.targets.raise();
                return D3D_OK;
            }
            const target = describe(surface);
            if ((target.Usage & D3DUSAGE.RENDERTARGET) === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            renderTargets[index] = rebound(renderTargets[index], surface);
            if (index > 0)
            {
                noteExtraTargets();
                marks.targets.raise();
                return D3D_OK;
            }
            // A new target resets the viewport and the scissor to all of it,
            // so that one left over from a smaller target cannot stay latched.
            viewport = wholeTarget(target.Width, target.Height);
            // The device's own rectangle, written over as SetScissorRect does.
            scissor.left = scissor.top = 0;
            scissor.right = target.Width;
            scissor.bottom = target.Height;
            marks.targets.raise();
            marks.viewport.raise();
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
         * this device never stores a rectangle: it stores the paired value, and
         * there is no accessor that hands back one half without the other.
         *
         * @param {{ X: number, Y: number, Width: number, Height: number,
         *           MinZ?: number, MaxZ?: number }} value
         */
        SetViewport(value){
            // A viewport may reach past the target: what falls outside it is
            // not drawn, and what falls inside keeps the viewport's mapping.
            // Direct3D 8 refuses the same rectangle; this version takes it.
            if (!value || !(value.Width > 0) || !(value.Height > 0) || value.X < 0 || value.Y < 0)
            {
                // Which rectangle: a program that keeps asking draws nowhere.
                report(`viewport:${value?.X},${value?.Y},${value?.Width},${value?.Height}`,
                    `SetViewport refused X=${value?.X} Y=${value?.Y} Width=${value?.Width} Height=${
                        value?.Height}`);
                return D3DERR_INVALIDCALL;
            }
            // The same rectangle again keeps the object a renderer names the
            // state by, so the state it names is still the one it has.
            const next = viewportOf(value);
            if (recording)
            {
                recording.viewport = next;
                return D3D_OK;
            }
            if (sameViewport(viewport, next))
            {
                return D3D_OK;
            }
            viewport = next;
            marks.viewport.raise();
            return D3D_OK;
        },

        /** @param {{ viewport?: any, depthWords?: [number, number] }} out */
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
         * @param {number} index
         * @param {{ surface?: any }} out
         */
        GetRenderTarget(index, out){
            if (index >= SIMULTANEOUS_TARGETS)
            {
                return D3DERR_INVALIDCALL;
            }
            const surface = handOut(renderTargets[index], 'GetRenderTarget');
            if (!surface)
            {
                return D3DERR_NOTFOUND;
            }
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} swapChainIndex
         * @param {number} backBufferIndex
         * @param {number} type
         * @param {{ surface?: any }} out
         */
        GetBackBuffer(swapChainIndex, backBufferIndex, type, out){
            if (swapChainIndex !== 0)
            {
                return D3DERR_INVALIDCALL;
            }
            return swapChain.GetBackBuffer(backBufferIndex, type, out);
        },

        /**
         * The depth stencil is bound on its own here, and unbinding it is what
         * a null means -- unlike D3D8, where one call changed both targets and
         * a null colour target meant "keep the current one". A surface that is
         * not a depth stencil is refused.
         *
         * @param {any} surface
         */
        SetDepthStencilSurface(surface){
            if (surface && (describe(surface).Usage & D3DUSAGE.DEPTHSTENCIL) === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            depthStencil = rebound(depthStencil, surface ?? null);
            marks.targets.raise();
            return D3D_OK;
        },

        /** @param {{ surface?: any }} out */
        GetDepthStencilSurface(out){
            if (!depthStencil)
            {
                // The caller's pointer is cleared, not left alone. Programs pass
                // a variable that already holds a live surface and then test it
                // rather than the HRESULT, so leaving it stale hands them a
                // pointer they go on to release.
                out.surface = null;
                return D3DERR_NOTFOUND;
            }
            out.surface = handOut(depthStencil, 'GetDepthStencilSurface');
            return out.surface ? D3D_OK : D3DERR_NOTFOUND;
        },

        /**
         * @param {number} index
         * @param {{ swapChain?: any }} out
         */
        GetSwapChain(index, out){
            if (index !== 0)
            {
                return D3DERR_INVALIDCALL;
            }
            swapChain.addRef();
            out.swapChain = swapChain;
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
         * @param {number} [userMemory]  An Ex device's memory of the program's
         *     own for the texture's one level, in the system-memory pool alone.
         */
        CreateTexture(width, height, levels, usage, format, pool, out, userMemory = 0){
            if (unmanaged(pool) || !blockAligned(format, width, height))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = checkTextureArguments(usage, format, pool, caps, false);
            if (hr !== D3D_OK)
            {
                reportRefusedFormat(format);
                return hr;
            }
            if (!(width > 0) || !(height > 0) || !autoGenAllowed(usage, levels, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            if (userMemory !== 0 && (pool !== D3DPOOL.SYSTEMMEM || levels !== 1))
            {
                return D3DERR_INVALIDCALL;
            }
            out.texture = makeTexture({
                width, height, format, pool, usage,
                ...chainOf(usage, format, levels, fullMipCount(width, height)),
                ...userMemory === 0 ? {} : { allocate: ()=>userMemory, free: ()=>{}, tight: true },
            });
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
            if (unmanaged(pool) || !blockAligned(format, edgeLength, edgeLength))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = checkTextureArguments(usage, format, pool, caps, true);
            if (hr !== D3D_OK)
            {
                reportRefusedFormat(format);
                return hr;
            }
            if (!(edgeLength > 0) || !autoGenAllowed(usage, levels, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            out.texture = makeTexture({
                width: edgeLength,
                height: edgeLength,
                format,
                pool,
                usage,
                cube: true,
                faceForgivesUnlock: true,
                ...chainOf(usage, format, levels, fullMipCount(edgeLength, edgeLength)),
            });
            return D3D_OK;
        },

        /**
         * @param {number} width @param {number} height @param {number} depth
         * @param {number} levels  Zero for the whole chain.
         * @param {number} usage @param {number} format @param {number} pool
         * @param {{ texture?: any }} out
         */
        CreateVolumeTexture(width, height, depth, levels, usage, format, pool, out){
            if (unmanaged(pool))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = volumeCreateResult({
                width, height, depth, levels, usage, format, pool,
                maxExtent: caps.maxVolumeExtent,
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
            renderer?.trackTexture?.(texture,
                { width, height, depth, format, levels: chain, usage });
            out.texture = texture;
            return D3D_OK;
        },

        /**
         * The multisample type is dropped rather than refused: this device
         * renders one sample per pixel whatever it is asked for, and a target
         * that differs from the back buffer only in that is still a target it
         * can draw into.
         *
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {boolean} lockable
         * @param {{ surface?: any }} out
         * @param {number} [usage]  What an Ex create adds to the target's own.
         */
        CreateRenderTarget(width, height, format, lockable, out, usage = 0){
            const info = FORMAT_INFO[format];
            // A target of the NULL format holds no pixels; one made to be locked has memory all
            // the same, which a lock hands out and nothing else reads.
            const none = info?.driver === 'NULL';
            if (!info || info.depth || info.signed || isCompressed(format)
                || (none && !caps.driverFormats.includes('NULL'))
                || !(width > 0) || !(height > 0))
            {
                return D3DERR_INVALIDCALL;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.RENDER_TARGET,
                width,
                height,
                format,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.RENDERTARGET | usage,
                lockable,
                base: storageFor(D3DUSAGE.RENDERTARGET, D3DPOOL.DEFAULT, lockable)(
                    none && !lockable ? 4 : surfaceBytes(format, width, height)),
                count: explicitCount(D3DPOOL.DEFAULT, ()=>retireSurface(surface),
                    none ? 0 : surfaceBytes(format, width, height)),
                rejectsMalformedRects: true,
                divergence: services.divergence ?? null,
                pixels: none ? undefined : targetPixels(),
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {{ surface?: any }} out
         * @param {number} [usage]  What an Ex create adds to the surface's own.
         */
        CreateDepthStencilSurface(width, height, format, out, usage = 0){
            const info = FORMAT_INFO[format];
            if (!info || !info.depth || info.driver || !(width > 0) || !(height > 0))
            {
                return D3DERR_INVALIDCALL;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.DEPTH_STENCIL,
                width,
                height,
                format,
                pool: D3DPOOL.DEFAULT,
                usage: D3DUSAGE.DEPTHSTENCIL | usage,
                base: allocate(surfaceBytes(format, width, height)),
                count: explicitCount(D3DPOOL.DEFAULT, ()=>retireSurface(surface),
                    surfaceBytes(format, width, height)),
                rejectsMalformedRects: true,
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {number} pool
         * @param {{ surface?: any }} out
         * @param {number} [usage]  What an Ex create adds.
         * @param {number} [userMemory]  An Ex device's memory of the program's own
         *     for the surface, in the system-memory pool alone.
         */
        CreateOffscreenPlainSurface(width, height, format, pool, out, usage = 0, userMemory = 0){
            const info = FORMAT_INFO[format];
            if (!info || info.driver || pool === D3DPOOL.MANAGED
                || (info.depth && !caps.depthPlain)
                // A packed video surface needs the driver's support in system
                // memory as in video memory; only scratch holds one without it
                // (test_surface_blocks).
                || (info.video && !videoPoolAllowed(pool, false))
                // ATI1 and ATI2 are texture formats: a plain surface in them
                // is only a scratch one (test_resource_access).
                || ((format === D3DFMT.ATI1 || format === D3DFMT.ATI2) && pool !== D3DPOOL.SCRATCH)
                || !(width > 0) || !(height > 0) || !blockAligned(format, width, height)
                || (userMemory !== 0 && pool !== D3DPOOL.SYSTEMMEM))
            {
                return D3DERR_INVALIDCALL;
            }
            const surface = surfaceOf({
                type: SURFACE_TYPE.PLAIN,
                width,
                height,
                format,
                pool,
                usage,
                base: userMemory || allocate(storageBytes(format, width, height)),
                tight: userMemory !== 0,
                // The program's own memory stays the program's.
                count: explicitCount(pool, ()=>(userMemory === 0 ? retireSurface(surface)
                    : renderer?.retire(surface)), storageBytes(format, width, height)),
                rejectsMalformedRects: true,
            });
            out.surface = surface;
            return D3D_OK;
        },

        /**
         * The format is kept and nothing reads it: a draw takes its layout from
         * the device's own vertex declaration, which is the one a program is
         * obliged to set. It is a parameter here because it is one in the call.
         *
         * @param {number} length
         * @param {number} usage
         * @param {number} vertexFormat
         * @param {number} pool
         * @param {{ buffer?: any }} out
         */
        CreateVertexBuffer(length, usage, vertexFormat, pool, out){
            if (!(length > 0) || unmanaged(pool) || !bufferTakes(usage, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            out.buffer = createBuffer(D3DRTYPE.VERTEXBUFFER, length, usage, pool, vertexFormat);
            return D3D_OK;
        },

        /**
         * The format is the index width, and it is what tells a buffer apart
         * from a vertex one: a draw asks the buffer how wide its indices are
         * rather than being told again at the draw.
         *
         * @param {number} length
         * @param {number} usage
         * @param {number} format  D3DFMT_INDEX16 or D3DFMT_INDEX32
         * @param {number} pool
         * @param {{ buffer?: any }} out
         */
        CreateIndexBuffer(length, usage, format, pool, out){
            if (!(length > 0) || unmanaged(pool) || !bufferTakes(usage, pool))
            {
                return D3DERR_INVALIDCALL;
            }
            out.buffer = createBuffer(D3DRTYPE.INDEXBUFFER, length, usage, pool, undefined, format);
            return D3D_OK;
        },

        // --- copies between surfaces ---

        /**
         * A rectangle of a system-memory surface into a default-pool one, at a
         * point. Same format, no depth, nothing that lives on the GPU as the
         * source. The moves are described as addresses, and made when this
         * device can write guest memory.
         *
         * @param {any} source @param {Rect | null} sourceRect
         * @param {any} destination @param {{ x: number, y: number } | null} point
         * @param {{ moves?: SurfaceMove[] }} [out]
         */
        UpdateSurface(source, sourceRect, destination, point, out = {}){
            // A source the program holds locked is refused (Wine's
            // test_mipmap_lock); its container is not looked at.
            if (!source || !destination || source === destination || source.locked === true)
            {
                return D3DERR_INVALIDCALL;
            }
            const from = describe(source);
            const to = describe(destination);
            if (from.Pool !== D3DPOOL.SYSTEMMEM || to.Pool !== D3DPOOL.DEFAULT
                || from.Format !== to.Format || FORMAT_INFO[from.Format].depth)
            {
                return D3DERR_INVALIDCALL;
            }
            const rect = sourceRect ?? wholeOf(from);
            const at = point ?? { x: 0, y: 0 };
            if (!rectWithin(rect, from) || at.x < 0 || at.y < 0
                || at.x + (rect.right - rect.left) > to.Width
                || at.y + (rect.bottom - rect.top) > to.Height)
            {
                return D3DERR_INVALIDCALL;
            }
            const block = FORMAT_INFO[from.Format]?.blockSize;
            if (block !== undefined)
            {
                // Whole blocks, or a part of one that ends where both surfaces
                // end (Wine's d3d9 update_surface_test: a 2x2 level into a
                // 4x4 one is refused, into a 2x2 one taken).
                if (!blocksFit(block, rect.left, rect.right, from.Width, at.x, to.Width)
                    || !blocksFit(block, rect.top, rect.bottom, from.Height, at.y, to.Height))
                {
                    return D3DERR_INVALIDCALL;
                }
            }
            pictures.drew(destination);
            if (takenFromSource(destination.container, from.Format === to.Format))
            {
                const update = levelsUpdate;
                update.begin();
                update.carryPart(source, rect, destination, at);
                update.end();
                giveFrom(update);
                nothingMoved(out);
                return D3D_OK;
            }
            deliverMoves([rectMove(source, rect, destination, at)], out);
            renderer?.takeUp?.(destination, { left: at.x, top: at.y,
                right: at.x + rect.right - rect.left, bottom: at.y + rect.bottom - rect.top });
            return D3D_OK;
        },

        /**
         * Every level of a system-memory texture into the matching level of a
         * default-pool one. The destination may have fewer levels, in which
         * case the source's top levels are the ones copied. Matched levels
         * must be the same size: the move takes its rows from the source and
         * its pitch from the destination, and a larger source would run past
         * the destination's bytes.
         *
         * @param {any} source @param {any} destination
         * @param {{ moves?: SurfaceMove[] }} [out]
         */
        UpdateTexture(source, destination, out = UNREAD){
            if (!source || !destination || source === destination)
            {
                return D3DERR_INVALIDCALL;
            }
            if (source.volume || destination.volume)
            {
                // Volumes of other sizes or formats are taken, as Windows takes
                // them (Wine's test_update_volumetexture, cases 6 and 7): what
                // overlaps is carried, bytes only between formats of one texel size.
                const update = volumeUpdate;
                const taken = source.volume && destination.volume
                    && source.pool === D3DPOOL.SYSTEMMEM && destination.pool === D3DPOOL.DEFAULT
                    && update.between(source, destination);
                if (!taken)
                {
                    return D3DERR_INVALIDCALL;
                }
                if (update.overlapped)
                {
                    report('update-size', 'UpdateTexture between volumes with no level of one'
                        + ' size: they were carried where they overlap');
                }
                if (update.converted)
                {
                    report('update-format', 'UpdateTexture between volume formats of two texel'
                        + ' sizes carried nothing: the texels are not converted');
                }
                deliverMoves(update.moves, out);
                for (const volume of update.written)
                {
                    renderer?.takeUp?.(volume);
                }
                return D3D_OK;
            }
            const top = levelSurface(source, 0);
            const target = levelSurface(destination, 0);
            if (!top || !target)
            {
                return D3DERR_INVALIDCALL;
            }
            const from = describe(top);
            const to = describe(target);
            // Two formats are taken, as Windows takes them (Wine's d3d9
            // test_updatetexture, cases 12 to 15): of one texel size the
            // bytes are carried, of two nothing is, and both are said.
            const fromInfo = FORMAT_INFO[from.Format];
            const toInfo = FORMAT_INFO[to.Format];
            const sameBytes = from.Format === to.Format || (fromInfo !== undefined
                && toInfo !== undefined && fromInfo.blockSize === undefined
                && toInfo.blockSize === undefined
                && fromInfo.bytesPerPixel === toInfo.bytesPerPixel);
            if (from.Pool !== D3DPOOL.SYSTEMMEM || to.Pool !== D3DPOOL.DEFAULT
                || (from.Format !== to.Format
                    && (isCompressed(from.Format) || isCompressed(to.Format)))
                || (source.cube ?? false) !== (destination.cube ?? false))
            {
                return D3DERR_INVALIDCALL;
            }
            if (from.Format !== to.Format)
            {
                report('update-format', sameBytes
                    ? 'UpdateTexture between two formats of one texel size: the bytes were'
                        + ' carried, not converted'
                    : 'UpdateTexture between formats of two texel sizes carried nothing: the'
                        + ' texels are not converted');
            }
            // A destination that makes its own levels takes the source's top
            // one and makes the rest from it. Otherwise the source's levels
            // larger than the destination's top one are skipped, by size and
            // not by count (Wine's test_updatetexture, cases 6, 7 and 10), and
            // levels of one larger side and two shapes carry where they
            // overlap (case 11).
            const side = largerSide(to);
            let skipped = 0;
            if (!destination.autoGen)
            {
                while (skipped < source.levels - 1
                    && largerSide(describe(levelSurface(source, skipped))) > side)
                {
                    skipped++;
                }
                // A source with no level as large as the destination's top
                // one in its larger side is no match: Windows writes past the
                // destination there (the case the test leaves out).
                if (largerSide(describe(levelSurface(source, skipped))) !== side)
                {
                    return D3DERR_INVALIDCALL;
                }
            }
            // The levels below are of the top ones' sizes halved: these alone say it.
            const matched = describe(levelSurface(source, skipped));
            if (matched.Width !== to.Width || matched.Height !== to.Height)
            {
                report('update-size', 'UpdateTexture between levels of two sizes: they were'
                    + ' carried where they overlap');
            }
            source.carried?.(idle, resumed);
            const update = levelsUpdate;
            const placed = !takenFromSource(destination, from.Format === to.Format);
            update.begin();
            for (let face = 0; face < (source.cube ? 6 : 1); face++)
            {
                // What the source was written in since it was last carried, and
                // nothing more: an update of a source nobody touched moves nothing
                // (Wine's d3d9 add_dirty_rect_test). A cube's faces are carried
                // each by its own region.
                const region = source.takeDirtyRegion?.(face) ?? null;
                for (let level = 0; level < (region && sameBytes ? destination.levels : 0); level++)
                {
                    const one = levelSurface(source, level + skipped, face);
                    const other = levelSurface(destination, level, face);
                    if (!one || !other)
                    {
                        break;
                    }
                    update.carry(one, other, region, level + skipped, placed);
                }
            }
            update.end();
            if (!placed)
            {
                giveFrom(update);
                nothingMoved(out);
                return D3D_OK;
            }
            deliverMoves(update.moves, out);
            for (let k = 0; k < update.count; k++)
            {
                pictures.drew(update.written[k]);
                k > 0 && renderer?.markDirty(update.written[k], update.parts[k]);
            }
            // The first with all the others: by each, a new texture's lower ones went up twice.
            if (update.count > 0)
            {
                renderer?.takeUp?.(update.written[0], update.parts[0]);
            }
            return D3D_OK;
        },

        /**
         * A render target into a system-memory surface of the same size and
         * format. With a renderer that can read the GPU back, the pixels are
         * the target's as drawn, and the caller waits for them; without one,
         * what is copied is the target's guest bytes, and the call is reported
         * so a run that reads a frame back knows what it got -- refusing it
         * would send a program down a path it was not written for.
         *
         * @param {any} target @param {any} destination
         * @param {{ moves?: SurfaceMove[] }} [out]
         * @returns {number | Promise<number>}
         */
        GetRenderTargetData(target, destination, out = {}){
            if (!target || !destination)
            {
                return D3DERR_INVALIDCALL;
            }
            const from = describe(target);
            const to = describe(destination);
            if ((from.Usage & D3DUSAGE.RENDERTARGET) === 0 || to.Pool !== D3DPOOL.SYSTEMMEM
                || from.Format !== to.Format || from.Width !== to.Width
                || from.Height !== to.Height)
            {
                return D3DERR_INVALIDCALL;
            }
            const { guest } = services;
            if (renderer?.readSurface && guest)
            {
                return pixelsInto(renderer, target, destination, guest).then(succeeded);
            }
            report('readback', 'GetRenderTargetData copies a target\'s guest bytes, which the'
                + ' rendered pixels are never read back into');
            deliverMoves([rectMove(target, wholeOf(from), destination, { x: 0, y: 0 })], out);
            return D3D_OK;
        },

        /**
         * The picture the last present showed, as A8R8G8B8, into a
         * system-memory surface (Wine's d3d9 test_multisample_get_front_buffer_data);
         * the caller waits for it to come back from the GPU. The front buffer
         * of a windowed device is the desktop's, with the window where it
         * stands; here it is the window's picture at the surface's top-left
         * corner, and said so once. Without a renderer that can read back
         * there is no picture to copy, and the call is refused.
         *
         * @param {number} swapChainIndex
         * @param {any} destination
         * @returns {number | Promise<number>}
         */
        GetFrontBufferData(swapChainIndex, destination){
            return swapChainIndex === 0
                ? readFrontInto(destination, null)
                : D3DERR_INVALIDCALL;
        },

        /**
         * A swap chain beside the device's own, windowed only (Wine's d3d9
         * test_swapchain): its back buffers are its own, at the size and in
         * the format its parameters give, and GetSwapChain never names it.
         *
         * @param {any} asked  PresentParameters, with the window it presents
         *        into as `hDeviceWindow`, which the caller resolves.
         * @param {{ swapChain?: any }} out
         */
        CreateAdditionalSwapChain(asked, out){
            // A full-screen device has its one swap chain, windowed or not
            // the one asked for (Wine's test_swapchain).
            if (!asked || asked.windowed === false || presentParameters.windowed === false
                || validatePresentParameters(asked, extended) !== D3D_OK)
            {
                return D3DERR_INVALIDCALL;
            }
            const wanted = {
                ...normalisePresentParameters(asked),
                hDeviceWindow: asked.hDeviceWindow ?? 0,
            };
            const width = wanted.backBufferWidth ?? 640;
            const height = wanted.backBufferHeight ?? 480;
            const format = wanted.backBufferFormat ?? D3DFMT.X8R8G8B8;
            const chain = createAdditionalChain({
                parameters: wanted,
                count: ()=>explicitCount(D3DPOOL.DEFAULT),
                // A back buffer's count is its own, as Direct3D 8's is: one
                // released to nothing is the chain's to hand out again (Wine's
                // d3d9 test_refcount).
                makeBackBuffer: ()=>surfaceOf({
                    type: SURFACE_TYPE.RENDER_TARGET,
                    width,
                    height,
                    format,
                    pool: D3DPOOL.DEFAULT,
                    usage: D3DUSAGE.RENDERTARGET,
                    lockable: wanted.lockableBackBuffer,
                    base: allocate(surfaceBytes(format, width, height)),
                    count: implicitCount(),
                    rejectsMalformedRects: true,
                    divergence: services.divergence ?? null,
                    pixels: targetPixels(),
                }),
                present: presentChain,
                retire: surface=>{
                    free(surface.base);
                    renderer?.retire(surface);
                },
            });
            const made = Object.assign(chain, {
                /** @param {any} destination */
                GetFrontBufferData: (/** @type {any} */ destination)=>
                    readFrontInto(destination, chain),
                /** @param {{ device?: any }} held */
                GetDevice(/** @type {{ device?: any }} */ held){
                    device.addRef();
                    held.device = device;
                    return D3D_OK;
                },
            });
            for (const surface of chain.backBuffers)
            {
                surface.container = made;
            }
            out.swapChain = made;
            return D3D_OK;
        },

        /**
         * A rectangle of one default-pool surface into a rectangle of another,
         * same format, same size: this device stretches nothing, and a
         * rectangle pair of different sizes is refused and reported rather
         * than copied at the wrong scale. Between two surfaces that live on
         * the GPU the copy is made there; otherwise guest bytes move, and a
         * source that lives on the GPU is reported, with the same report a
         * read-back gets.
         *
         * @param {any} source @param {Rect | null} sourceRect
         * @param {any} destination @param {Rect | null} destinationRect
         * @param {number} filter  D3DTEXTUREFILTERTYPE
         * @param {{ moves?: SurfaceMove[] }} [out]
         */
        StretchRect(source, sourceRect, destination, destinationRect, filter, out = undefined){
            if (!source || !destination || filter > D3DTEXF_LINEAR)
            {
                report('stretch-arguments', `StretchRect refused: ${!source ? 'no source surface'
                    : !destination ? 'no destination surface' : `filter ${filter}`}`);
                return D3DERR_INVALIDCALL;
            }
            const from = describe(source);
            const to = describe(destination);
            pictures.drew(destination);
            if (from.Pool !== D3DPOOL.DEFAULT || to.Pool !== D3DPOOL.DEFAULT)
            {
                return refuseStretch(from, to, 'pool', 'a surface outside the default pool');
            }
            // A texture's level that is not a target takes no copy, and an
            // offscreen plain surface only another's; a texture's level goes
            // only into a target (Wine's d3d9 test_stretch_rect).
            const fromKind = stretchKindOf(source);
            const toKind = stretchKindOf(destination);
            if (toKind === 'texture' || (toKind === 'plain' && fromKind !== 'plain'))
            {
                return refuseStretch(from, to, 'kind',
                    `a ${fromKind} surface into a ${toKind} one`);
            }
            if (from.Format === D3DFMT.NULL || to.Format === D3DFMT.NULL)
            {
                return refuseStretch(from, to, 'none', 'a NULL target holds no pixels');
            }
            const depth = FORMAT_INFO[from.Format].depth;
            if (depth !== FORMAT_INFO[to.Format].depth || (depth && from.Format !== to.Format))
            {
                return refuseStretch(from, to, 'depth',
                    'a depth surface with a colour one, or two depth formats');
            }
            const rect = sourceRect ?? wholeOf(from);
            const target = destinationRect ?? wholeOf(to);
            if (!rectWithin(rect, from) || !rectWithin(target, to))
            {
                return refuseStretch(from, to, 'rect', 'a rectangle outside its surface');
            }
            const corner = STRETCHED_TO;
            corner.x = target.left;
            corner.y = target.top;
            const stretched = rect.right - rect.left !== target.right - target.left
                || rect.bottom - rect.top !== target.bottom - target.top;
            if (depth)
            {
                // Depth goes whole surface to whole surface of its size, or
                // not at all (Wine's d3d9 depth_blit_test).
                if (stretched || !isWhole(rect, from) || !isWhole(target, to))
                {
                    return refuseStretch(from, to, 'depth',
                        'a depth surface copies only whole, into one of its size');
                }
                if (renderer?.copyDepth?.(source, destination)
                    || services.renderedElsewhere === true || services.drawsNothing === true)
                {
                    nothingMoved(out);
                    return D3D_OK;
                }
                services.divergence?.('Direct3D 9', 'StretchRect between depth surfaces: the'
                    + ' depths are not copied without a renderer', 'loss');
                return D3D_OK;
            }
            // A stretch, or two formats the GPU stores apart, is drawn on the GPU: a program
            // that renders its interface small and stretches it over the screen is shown it
            // there, filtered as it asked.
            if (stretched || from.Format !== to.Format)
            {
                if ((!stretched && renderer?.copySurface?.(source, rect, destination,
                    corner))
                    || renderer?.stretchSurface?.(source, rect, destination, target,
                        filter >= D3DTEXF_LINEAR))
                {
                    nothingMoved(out);
                    return D3D_OK;
                }
                // Recording for a device that draws elsewhere, there is no
                // renderer here to ask: the played one draws the stretch
                // whenever both sides are its GPU's and not one texture, and
                // the program is answered as it will be. Drawing nothing on
                // purpose, it is answered as a GPU would answer it.
                // An offscreen plain surface is taken up from its bytes for
                // the stretch there.
                if ((services.renderedElsewhere === true || services.drawsNothing === true)
                    && (drawnOnGpu(source) || stretchKindOf(source) === 'plain')
                    && drawnOnGpu(destination) && !oneTexture(source, destination))
                {
                    nothingMoved(out);
                    return D3D_OK;
                }
                if (stretched)
                {
                    return refuseStretch(from, to, 'scale',
                        'rectangles of different sizes, which only the GPU'
                        + ' scales here, and one of these surfaces is not on it');
                }
            }
            // Between colour formats a device converts, as CheckDeviceFormatConversion says it
            // can: a scene drawn into an A8R8G8B8 target is copied onto the X8R8G8B8 back
            // buffer this way. On the GPU two formats stored alike copy as they are (the
            // destination's alpha, undefined in Direct3D, then holds the source's); in guest
            // bytes only formats that differ in whether they keep an alpha do.
            if (renderer?.copySurface?.(source, rect, destination,
                corner)
                || (from.Format === to.Format && copiedElsewhere(source, destination)))
            {
                nothingMoved(out);
                return D3D_OK;
            }
            if (from.Format !== to.Format && alphaTwin(from.Format) !== to.Format)
            {
                if (!isGpuResident(source) && convertBytes(source, rect, destination,
                    corner))
                {
                    nothingMoved(out);
                    renderer?.takeUp?.(destination, target);
                    return D3D_OK;
                }
                return refuseStretch(from, to, 'convert',
                    'a conversion between these formats is not made here');
            }
            if (isGpuResident(source))
            {
                report('readback', 'StretchRect copies a target\'s guest bytes, which the'
                    + ' rendered pixels are never read back into');
            }
            deliverMoves([rectMove(source, rect, destination, corner)],
                out ?? {});
            renderer?.takeUp?.(destination, target);
            return D3D_OK;
        },

        /**
         * One colour over a rectangle of a default-pool surface that is a
         * render target or an offscreen plain surface -- a texture level with
         * no target usage is refused, as is anything compressed or depth. The
         * bytes are written in guest memory; a target is also cleared on the
         * GPU, which is where its pixels live.
         *
         * @param {any} surface @param {Rect | null} rect @param {number} colour
         */
        ColorFill(surface, rect, colour){
            if (!surface)
            {
                return D3DERR_INVALIDCALL;
            }
            const desc = describe(surface);
            const info = FORMAT_INFO[desc.Format];
            const plain = surface.kind === SURFACE_TYPE.PLAIN;
            if (desc.Pool !== D3DPOOL.DEFAULT || !info || info.depth || info.driver
                || (!plain && (desc.Usage & D3DUSAGE.RENDERTARGET) === 0))
            {
                return D3DERR_INVALIDCALL;
            }
            pictures.drew(surface);
            const area = rect ?? wholeOf(desc);
            if (!rectWithin(area, desc))
            {
                return D3DERR_INVALIDCALL;
            }
            if (isCompressed(desc.Format))
            {
                // Whole blocks, or to the surface's edge (Wine's d3d9
                // color_fill_test fills DXT1 at 4,4-8,8 and is refused 5,5-7,7).
                const block = plain ? solidBlock(desc.Format, colour >>> 0) : null;
                const edge = (/** @type {number} */ at, /** @type {number} */ size)=>at % 4 === 0
                    || at === size;
                if (!block || area.left % 4 !== 0 || area.top % 4 !== 0
                    || !edge(area.right, desc.Width) || !edge(area.bottom, desc.Height))
                {
                    return D3DERR_INVALIDCALL;
                }
                fillBlocks(surface, area, block);
                renderer?.takeUp?.(surface, area);
                return D3D_OK;
            }
            if ((desc.Usage & D3DUSAGE.RENDERTARGET) !== 0 && !renderer
                && (services.renderedElsewhere === true || services.drawsNothing === true))
            {
                // Recorded for a device that clears it on the GPU, whose lock
                // reads it back from there: its guest bytes are nobody's, and
                // filling them was a render target's worth of writes on the
                // program's thread, 2.7 ms a fill.
                return D3D_OK;
            }
            if ((desc.Usage & D3DUSAGE.RENDERTARGET) !== 0 && renderer)
            {
                // The GPU's, as Clear's: where a lock reads the target back
                // (`targetPixels`), its guest bytes are not filled as well -- that
                // cost a game filling its targets ten thousand times a run 2.4 ms
                // a fill.
                if (!targetPixels())
                {
                    fillBytes(surface, area, colour >>> 0);
                }
                renderer.clear(targetModel(surface),
                    [{ x1: area.left, y1: area.top, x2: area.right, y2: area.bottom }],
                    D3DCLEAR.TARGET, colour >>> 0, 1, 0);
            }
            else
            {
                fillBytes(surface, area, colour >>> 0);
                renderer?.takeUp?.(surface, area);
            }
            return D3D_OK;
        },

        // --- state blocks ---

        BeginStateBlock(){
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            recording = emptyRecord();
            return D3D_OK;
        },

        /**
         * @param {{ block?: any }} out
         *        Untouched when nothing was being recorded: a program tests
         *        the pointer it passed, and leaving it alone is what tells it.
         */
        EndStateBlock(out){
            if (!recording || !out)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = recording;
            recording = null;
            out.block = makeStateBlock(record);
            return D3D_OK;
        },

        /**
         * @param {number} type  D3DSBT
         * @param {{ block?: any }} out
         */
        CreateStateBlock(type, out){
            if (recording || !out || type < D3DSBT.ALL || type > D3DSBT.VERTEXSTATE)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = emptyRecord();
            fillRecord(record, type, view);
            out.block = makeStateBlock(record);
            return D3D_OK;
        },

        // --- queries ---

        /**
         * Two kinds are offered. An event query asks whether the GPU has
         * caught up, and it has the moment it asks (`roadmap/decisions.md`, A78):
         * a present already holds the program to its frame latency. An
         * occlusion query asks how many pixels a set of draws produced: the
         * GPU's count where there is one. A device that draws nothing counts
         * none, unless it draws nothing on purpose
         * (`drawsNothing`, the graphics setting `draw: false`): then every
         * pixel of the target, the one number that culls nothing the program
         * would draw on a GPU. Every other kind is the timing family, and is
         * not offered.
         *
         * A null out-pointer is the documented way to ask whether a kind is
         * offered at all.
         *
         * @param {number} type  D3DQUERYTYPE
         * @param {{ query?: any } | null} out
         */
        CreateQuery(type, out){
            if (type !== D3DQUERYTYPE.EVENT && type !== D3DQUERYTYPE.OCCLUSION)
            {
                return D3DERR_NOTAVAILABLE;
            }
            if (!out)
            {
                return D3D_OK;
            }
            out.query = createQuery(type);
            return D3D_OK;
        },

        /**
         * One pass when the combiner draws the cascade, which it draws in one
         * shader; the refusal naming what it cannot draw otherwise. A pixel
         * shader replaces the cascade.
         *
         * @param {{ passes?: number }} out  Written only on success.
         */
        ValidateDevice(out){
            const hr = pixelShader ? D3D_OK
                : validateStages(stageStatesFor, STAGE_COUNT, { temp: true, constant: true });
            if (hr === D3D_OK)
            {
                out.passes = 1;
            }
            return hr;
        },
    };

    /** @param {number} format */
    const reportRefusedFormat = format=>{
        const name = Object.entries(D3DFMT).find(entry=>entry[1] === format);
        report(`format:${format}`,
            `a texture in format ${name ? name[0] : format} was refused: this device`
            + ' does not offer it, and a program with no other copy of the art will'
            + ' either convert it itself or go without');
    };

    const shadersMade = { vertex: 0, pixel: 0 };
    /**
     * @param {string} kind
     * @param {{ major: number, minor: number }} supported
     * @param {Uint32Array | ArrayLike<number> | null} tokens
     * @param {{ shader?: any }} out
     */
    const createShaderObject = (kind, supported, tokens, out)=>{
        if (!out)
        {
            return D3DERR_INVALIDCALL;
        }
        if (!tokens)
        {
            report(`create:${kind}:unread`, `a ${kind} shader was refused: no function that`
                + ' ends in an end token could be read where the program pointed');
            return D3DERR_INVALIDCALL;
        }
        let hr = validateShader(tokens, kind, supported);
        const moreFloats = hr !== D3D_OK && kind === SHADER_KIND.VERTEX
            && services.extendedVertexFloats && (softwareVertexProcessing || mixedVertexProcessing);
        if (moreFloats)
        {
            hr = validateShader(tokens, kind, supported, true);
        }
        if (hr !== D3D_OK)
        {
            const version = versionOf(tokens[0]);
            // Read whole and of a version this device runs, it was refused for
            // a constant register past its version's last.
            const past = version !== null && version.kind === kind && !readPassing(tokens).error
                && (version.major < supported.major || (version.major === supported.major
                    && version.minor <= supported.minor) || (version.major === 2
                    && version.minor === 1 && supported.major >= 2));
            report(`create:${kind}:${version ? `${version.major}.${version.minor}` : 'bad'}`,
                past
                    ? `a ${kind} shader of version ${version.major}.${version.minor} was refused:`
                        + ' it names a constant register past the version\'s last'
                        + (kind === SHADER_KIND.VERTEX && (softwareVertexProcessing
                            || mixedVertexProcessing)
                            ? ', which a software-processing device has on Windows (decision A86)'
                            : '')
                    : version && version.kind === kind
                        ? `a ${kind} shader of version ${version.major}.${version.minor} was`
                            + ` refused: this device advertises ${supported.major}.`
                            + `${supported.minor}`
                        : `a ${kind} shader was refused: its bytecode could not be read`);
            return hr;
        }
        shadersMade[kind === SHADER_KIND.PIXEL ? 'pixel' : 'vertex']++;
        out.shader = createShader({ kind, tokens, count: explicitCount() });
        if (moreFloats && mixedVertexProcessing)
        {
            out.shader.mixedSoftware = true;
        }
        return D3D_OK;
    };

    /**
     * Constants set while a state block records. Apart, as its closures would have every set make
     * the scope they read.
     *
     * @param {Map<number, any>} map @param {'floats' | 'ints' | 'bools'} which
     * @param {number} start @param {ArrayLike<number>} values @param {number} n
     */
    const recordConstants = (map, which, start, values, n)=>{
        const width = which === 'bools' ? 1 : 4;
        for (let register = 0; register < n; register++)
        {
            const at = register * width;
            if (which === 'floats')
            {
                const floats = new Float32Array(4);
                copyFloats(floats, 0, values, at, 4);
                map.set(start + register, floats);
            }
            else if (which === 'ints')
            {
                map.set(start + register, Int32Array.from({ length: 4 }, (_, i)=>values[at + i]));
            }
            else
            {
                map.set(start + register, values[at] ? 1 : 0);
            }
        }
    };

    /**
     * @param {import('./shader.js').ConstantFile} file
     * @param {'floats' | 'ints' | 'bools'} which
     * @param {number} start @param {ArrayLike<number>} values @param {number} n
     * @param {'vertexConstantsF' | 'vertexConstantsI' | 'vertexConstantsB' | 'pixelConstantsF'
     *     | 'pixelConstantsI' | 'pixelConstantsB'} recorded  the recording's map, by name: a
     *     function picking it, made per call, was an allocation on every set
     */
    const setConstants = (file, which, start, values, n, recorded)=>{
        const width = which === 'bools' ? 1 : 4;
        const limit = file[which].length / width;
        if (!values || start < 0 || n < 0 || start + n > limit)
        {
            if (file === vertexConstants && (softwareVertexProcessing || mixedVertexProcessing)
                && values && start >= 0 && n >= 0)
            {
                report('swvp-constants', 'vertex shader constants past the hardware\'s were set'
                    + ' on a software-processing device, which has 8192 on Windows: refused'
                    + ' (decision A86)');
            }
            return D3DERR_INVALIDCALL;
        }
        if (!recording)
        {
            return which === 'floats'
                ? file.setF(start, values, n)
                : which === 'ints' ? file.setI(start, values, n) : file.setB(start, values, n);
        }
        recordConstants(recording[recorded], which, start, values, n);
        return D3D_OK;
    };

    /** @param {import('./stateblock.js').StateBlockRecord} record */
    const makeStateBlock = record=>createStateBlock({
        record,
        // cold: with the block and its record, some hundreds of values.
        count: explicitCount(D3DPOOL.MANAGED, ()=>record.letGo()),
        // Neither is legal while another block is recording.
        capture: ()=>{
            owed?.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            captureRecord(record, view, { keepOffsets: true });
            return D3D_OK;
        },
        apply: ()=>{
            owed?.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            applyRecord(record, view);
            marks.raiseAll();
            return D3D_OK;
        },
    });

    /** @param {number} type */
    const createQuery = type=>{
        const queryCount = explicitCount();
        const occlusion = type === D3DQUERYTYPE.OCCLUSION;
        // Who counts: another core drawing for this device (`d3d9-core`), or its own renderer.
        const counter = /** @type {any} */ (device).countedBy ?? renderer;
        // An occlusion query counts what the GPU drew between its BEGIN and
        // its END; a device without one counts nothing, or, drawing nothing
        // on purpose, the whole target.
        const counted = occlusion && counter?.createOcclusionQuery
            ? counter.createOcclusionQuery()
            : null;
        // A query is signalled as created: its data is available, if empty,
        // until a BEGIN opens it, and again once END closes it. A program
        // that waits for the GPU by polling an event query it never issued
        // spins for ever on a query that answers "not yet" from the start.
        let building = false;
        /** Whether an END has closed a count this device kept without a GPU. */
        let ended = false;
        let measurement = 0;
        return {
            type,
            /**
             * Which measurement it is on, another after each BEGIN and END (`remote/counted.js`).
             */
            get measurement(){
                return measurement;
            },
            get refCount(){
                return queryCount.value;
            },
            get destroyed(){
                return queryCount.destroyed;
            },
            addRef: ()=>queryCount.addRef(),
            release: ()=>queryCount.release(),
            /** Whether the side that draws writes this query's counts into the guest. */
            countsInGuest: occlusion && services.countsInGuest === true,
            /**
             * Where in the guest the counts of the measurement the next END
             * closes go (`QUERY`), and that measurement's number: written by
             * the side that draws once the GPU has them.
             *
             * @param {number} block @param {number} number
             */
            countInto(block, number){
                if (counted)
                {
                    counted.block = block >>> 0;
                    counted.measurement = number >>> 0;
                }
            },
            GetType: ()=>type,
            /** Four bytes: a BOOL, or a pixel count. */
            GetDataSize: ()=>4,
            /**
             * An event query has no beginning and only its end may be issued;
             * an occlusion query has both, and its answer is complete at the
             * end.
             *
             * @param {number} flags  D3DISSUE
             */
            Issue(flags){
                if ((flags & D3DISSUE.BEGIN) !== 0)
                {
                    if (!occlusion)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    building = true;
                    measurement++;
                    if (counted)
                    {
                        counter.beginOcclusion(counted);
                    }
                    return D3D_OK;
                }
                building = false;
                ended = true;
                measurement++;
                if (counted)
                {
                    counter.endOcclusion(counted);
                }
                return D3D_OK;
            },
            /**
             * The answer: for an event that the work is done, for an
             * occlusion query the samples its draws passed, once they are
             * back from the GPU -- S_FALSE until then, and while BEGIN has
             * no END yet. D3DGETDATA_FLUSH sends the draws to the GPU and has
             * the caller wait for the count (Wine's d3d9 test_occlusion_query,
             * whose loop polls with it). An event's buffer too small for its
             * BOOL is refused; an occlusion count is written in as many of
             * its bytes as there is room for, and a query never issued writes
             * the runtime's fill, 0xdddddddd.
             *
             * @param {{ value?: number } | null} out
             * @param {number} size  Bytes the caller has room for; zero asks nothing.
             * @param {number} [flags]  D3DGETDATA_FLUSH or nothing.
             * @returns {number | Promise<number>}
             */
            GetData(out, size, flags = 0){
                if (!occlusion && size !== 0 && size < 4)
                {
                    return D3DERR_INVALIDCALL;
                }
                if (building)
                {
                    return S_FALSE;
                }
                if (!occlusion)
                {
                    return queryAnswered(out, size, 1);
                }
                // Never issued, the count is the runtime's fill (Wine's
                // test_occlusion_query: 0xdddddddd, S_OK).
                if (!ended)
                {
                    return queryAnswered(out, size, 0xdddddddd);
                }
                if (!counted)
                {
                    if (!ended)
                    {
                        return D3D_OK;
                    }
                    const target = services.drawsNothing === true ? model.renderTarget : null;
                    const desc = target ? describe(target) : null;
                    return queryAnswered(out, size, desc ? desc.Width * desc.Height : 0);
                }
                const result = counter.occlusionResult(counted,
                    (flags & D3DGETDATA_FLUSH) !== 0);
                switch (result.state)
                {
                    case 'done':
                        return queryAnswered(out, size, result.value);
                    case 'pending':
                        return (flags & D3DGETDATA_FLUSH) !== 0
                            ? answeredLater(result.settled, out, size)
                            : S_FALSE;
                    case 'building':
                        return S_FALSE;
                    default:
                        return D3D_OK;
                }
            },
        };
    };

    /**
     * The model with another surface as its target and no depth, for a fill:
     * the renderer clears what the model names.
     *
     * @param {any} surface
     */
    const targetModel = surface=>{
        const desc = describe(surface);
        return Object.create(model, {
            renderTarget: { get: ()=>surface },
            depthStencil: { get: ()=>null },
            viewport: { get: ()=>fullTarget({ width: desc.Width, height: desc.Height }) },
        });
    };

    // A GPU that is gone takes the device with it, beyond a reset.
    stopWatchingLoss = services.onDeviceLost?.(()=>device.injectDeviceLoss(false));
    makeWhole(storage, device, [
        'CreateTexture', 'CreateCubeTexture', 'CreateVolumeTexture', 'CreateRenderTarget',
        'CreateDepthStencilSurface', 'CreateOffscreenPlainSurface', 'CreateVertexBuffer',
        'CreateIndexBuffer', 'CreateAdditionalSwapChain',
    ]);
    ringDevice = device;
    if (services.renderedElsewhere === true)
    {
        ringDevice = settlingFirst(device, ()=>owed?.settle());
        const files = { Vertex: vertexConstants, Pixel: pixelConstants };
        owed = createOwedStates({ commandSlot }, ringDevice, Object.fromEntries(
            Object.entries(files).flatMap(([stage, { floats, ints, bools }])=>[
                [`Set${stage}ShaderConstantF`, [floats.length / 4, 4, 'floats']],
                [`Set${stage}ShaderConstantI`, [ints.length / 4, 4, 'ints']],
                [`Set${stage}ShaderConstantB`, [bools.length, 1, 'words']]])),
        refusedCommand, ['SetVertexShader', 'SetRenderTarget', 'SetDepthStencilSurface'],
        { room: services.walkRoom, known(of, asks){
            if (!checkMixed && !asks && readsWrittenAlone())
            {
                return leavesFit(renderStates);
            }
            if (checkMixed || (streamBias(false) ?? DRAWS_NOTHING) < 0)
            {
                return false;
            }
            of.afresh();
            const read = drawnStreams();
            const elements = vertexDeclaration.fvf === 0
                ? vertexDeclaration.declaration?.elements : undefined;
            (elements && streamsRead.get(elements) || STREAM_ZERO).forEach(of.reads);
            return tellKnown(asks ? services.sentFrom : undefined, read, indices, renderStates, of);
        },
        moves: ()=>bindingMoves + streams.moves });
    }
    return device;
}

/**
 * Whether a texture asking for D3DUSAGE_AUTOGENMIPMAP may have it (Wine's
 * d3d9 test_mipmap_gen): not in system memory, and with one level or the
 * whole chain asked for -- the program sees one level either way.
 *
 * @param {number} usage @param {number} levels @param {number} pool
 */
function autoGenAllowed(usage, levels, pool){
    return (usage & D3DUSAGE.AUTOGENMIPMAP) === 0 || (pool !== D3DPOOL.SYSTEMMEM && levels <= 1);
}

/**
 * The levels a texture shows the program and the levels its GPU copy has.
 * An automatically mipmapped texture shows its top level alone and the
 * device makes the rest -- except in a format no level is drawn into, a
 * block-compressed or depth one, which D3DOK_NOAUTOGEN says gets none.
 *
 * @param {number} usage @param {number} format @param {number} levels
 * @param {number} full  The whole chain's length.
 * @returns {{ levels: number, gpuLevels: number }}
 */
function chainOf(usage, format, levels, full){
    if ((usage & D3DUSAGE.AUTOGENMIPMAP) === 0)
    {
        const chain = levels || full;
        return { levels: chain, gpuLevels: chain };
    }
    return { levels: 1, gpuLevels: generatesMips(format) ? full : 1 };
}

/** @param {number} format */
function generatesMips(format){
    return !isCompressed(format) && !FORMAT_INFO[format]?.depth && !FORMAT_INFO[format]?.signed;
}

/**
 * How many mip levels a texture of this size has when a program asks for all
 * of them by passing zero: down to a single texel.
 *
 * @param {number} width @param {number} height
 */
function fullMipCount(width, height){
    let levels = 1;
    let extent = Math.max(width, height);
    while (extent > 1)
    {
        extent >>>= 1;
        levels++;
    }
    return levels;
}

/**
 * GetViewport's answer: the viewport, and the depth range's words beside it
 * for whoever writes it out to the program.
 *
 * @param {import('../webgpu/contract.js').ViewportState} state
 * @param {{ viewport?: any, depthWords?: [number, number] }} out
 */
export function answerViewport(state, out){
    const rect = state.rect;
    out.viewport = { X: rect.x, Y: rect.y, Width: rect.width, Height: rect.height,
        MinZ: rect.minDepth, MaxZ: rect.maxDepth };
    out.depthWords = state.depthWords
        ?? depthWordsOf({ MinZ: rect.minDepth, MaxZ: rect.maxDepth });
}

/**
 * The pool/usage/format table, applied to the two entry points that take all
 * three. It is the table that decides, not a chain of conditions here.
 *
 * @param {number} usage
 * @param {number} format
 * @param {number} pool
 * @param {DeviceCaps} caps
 * @param {boolean} cube
 * @returns {number}
 */
function checkTextureArguments(usage, format, pool, caps, cube){
    const info = FORMAT_INFO[format];
    if (!info)
    {
        return D3DERR_INVALIDCALL;
    }
    if (info.video)
    {
        return usage === 0 && videoPoolAllowed(pool, false) ? D3D_OK : D3DERR_INVALIDCALL;
    }
    // INTZ is a depth texture alone and NULL a target's, on a card whose driver has them.
    if (info.driver && (cube || !caps.driverFormats.includes(info.driver)
        || (usage & (info.depth ? D3DUSAGE.DEPTHSTENCIL : D3DUSAGE.RENDERTARGET)) === 0
        || (usage & D3DUSAGE.AUTOGENMIPMAP) !== 0))
    {
        return D3DERR_INVALIDCALL;
    }
    // A write-only texture is a contradiction the API rejects outright.
    if ((usage & D3DUSAGE.WRITEONLY) !== 0)
    {
        return D3DERR_INVALIDCALL;
    }
    // Legal regardless of `caps.compressedTextures` -- that flag only chooses
    // how the surface's bytes travel to the GPU (blocks or a decode) -- and
    // never as something the pipeline draws into: the blocks are not writable
    // by it.
    if ((isCompressed(format) || info.signed)
        && (usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) !== 0)
    {
        return D3DERR_INVALIDCALL;
    }
    const wantsRenderTarget = (usage & D3DUSAGE.RENDERTARGET) !== 0;
    const wantsDepthStencil = (usage & D3DUSAGE.DEPTHSTENCIL) !== 0;
    const dynamic = (usage & D3DUSAGE.DYNAMIC) !== 0;

    if (wantsRenderTarget && (info.depth || dynamic || pool !== D3DPOOL.DEFAULT))
    {
        return D3DERR_INVALIDCALL;
    }
    if (wantsDepthStencil && (!info.depth || dynamic || pool !== D3DPOOL.DEFAULT))
    {
        return D3DERR_INVALIDCALL;
    }
    if (info.depth)
    {
        if (pool !== D3DPOOL.DEFAULT)
        {
            return D3DERR_INVALIDCALL;
        }
        if (!(cube ? caps.depthCube : caps.depthTexture2d))
        {
            return D3DERR_INVALIDCALL;
        }
    }
    return D3D_OK;
}
