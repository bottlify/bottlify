/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 7: the object a program reaches from its DirectDraw object, and
 * the device it makes on one of its surfaces.
 *
 * Almost everything a D3D7 device holds, D3D8's holds too -- render states,
 * texture stages, transforms, lights, a material, a viewport -- and the
 * numbers agree wherever both versions have a state. So the drawing is not
 * written twice: this device keeps its state in the shape the shared renderer
 * reads, and the renderer records and replays the frame exactly as it does
 * for D3D8. What this file owns is the part that is genuinely D3D7's:
 *
 * - **A render target is a DirectDraw surface.** It is chosen at creation,
 *   changed with SetRenderTarget, and its depth buffer is whatever surface is
 *   attached to it. The surface lives in guest memory by address, and a flip
 *   swaps addresses between surfaces -- so what the renderer draws into is
 *   keyed by the address, not the surface object, and a flip presents the
 *   texture that was drawn without copying anything.
 * - **A texture is a DirectDraw surface too.** The program writes its texels
 *   by locking or blitting, and the surface's uniqueness value is how this
 *   layer learns that the copy on the GPU is stale.
 * - **Vertices arrive by pointer, or in a vertex buffer that is a guest
 *   allocation.** Both are what the renderer already reads; a buffer of
 *   indices handed to DrawIndexedPrimitiveVB by pointer travels through a
 *   scratch record whose address is the program's own array.
 * - **The scene is a pair of states with their own codes**, and a state block
 *   records what is set between its begin and end.
 *
 * Nothing here is reached by a program directly; `seam/d3d7.js` translates.
 */

import { rendererOf } from '../internal/renderer-of.js';
import {
    D3DERR_INBEGINSTATEBLOCK, D3DERR_INVALIDPRIMITIVETYPE, D3DERR_INVALIDSTATEBLOCK,
    D3DERR_INVALIDVERTEXFORMAT, D3DERR_NOTINBEGINSTATEBLOCK, D3DERR_SCENE_IN_SCENE,
    D3DERR_SCENE_NOT_IN_SCENE, D3DERR_SURFACENOTINVIDMEM, D3DERR_TOOMANYVERTICES,
    D3DERR_VERTEXBUFFERLOCKED, D3DFMT,
    D3DLIGHTTYPE, D3DRENDERSTATE,
    D3DRENDERSTATE_D3D7_ONLY, D3DRENDERSTATE_MAX, D3DSBT, D3DTRANSFORMSTATE, D3DTSS_MAX,
    D3DTSS_ADDRESS,
    D3DVBCAPS_OPTIMIZED, D3D_OK, DDERR_INVALIDPARAMS, DDERR_NOTFOUND, DDLOCK_DISCARDCONTENTS,
    DDLOCK_NOOVERWRITE, DDLOCK_READONLY, DEVICE_IDS, transformStateOf,
} from './constants.js';
import { DEVICE_DESCRIPTIONS } from './caps.js';
import { openProcessor } from './process.js';
import { D3D7_COMMANDS } from './commands.js';
import { commandRefusals } from '../d3d8/commands.js';
import { DRAW } from '../seam/block.js';
import { D3DCLEAR, D3DLOCK, D3DFMT_INDEX, D3DTSS, STAGE_COUNT } from '../d3d8/constants.js';
import { createDefaultRenderStates } from '../d3d8/renderstates.js';
import { createStageProcessing } from '../d3d8/stage-processing.js';
import { createDefaultStageStates } from '../d3d8/stagestates.js';
import { IDENTITY, multiplyMatrices } from '../d3d8/matrix.js';
import { vertexCountOf } from '../d3d8/primitives.js';
import { fullTarget } from '../webgpu/internal/viewport.js';
import { copyLight, copyMaterial, createViewports, writeLight, writeMaterial }
    from '../d3d8/state-values.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { validateDeviceTarget } from '../ddraw/caps.js';
import { validateStages } from '../d3d8/validity.js';
import { D3DUSAGE } from '../d3d9/constants.js';
import { pixelsInto } from '../d3d9/resources.js';
import { GuestSpan } from '../internal/guest-span.js';
import { createFilled } from '../internal/recorded.js';
import { unpackDepths, writeDepths } from './depth.js';
import {
    DDCKEY_SRCBLT, DDPF_ALPHAPIXELS, DDPF_FOURCC, DXT_CODES, DDPF_PALETTEINDEXED_ANY, DDPF_ZBUFFER,
    DDSCAPS_ZBUFFER, DDERR_INVALIDCAPS, DDERR_INVALIDPIXELFORMAT, DDERR_OUTOFMEMORY,
    DDSCAPS_3DDEVICE, DDSCAPS_FLIP, DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE, E_FAIL,
} from '../ddraw/constants.js';

/**
 * The most vertices a buffer holds: what an index of sixteen bits reaches, the only kind before
 * Direct3D 8. Windows' runtime refuses more (Wine's merge request 10361, seen on its driver).
 */
const MOST_VERTICES = 0x10000;

/**
 * Direct3D 7 numbers two of its filters apart from Direct3D 8, whose
 * numbering the stage states are kept in so the renderer reads them as they
 * are: D3DTFP counts from one where D3DTEXF counts from zero, and D3DTFG puts
 * the two cubic filters before anisotropic (d3dtypes.h). Each mapping is one
 * to one over the dword, so a value no header names reads back as it was set.
 *
 * @type {Readonly<Record<number, { stored: (value: number) => number,
 *   read: (value: number) => number }>>}
 */
const FILTER_NUMBERING = Object.freeze({
    [D3DTSS.MAGFILTER]: {
        stored: value=>(value === 5 ? 3 : value === 3 || value === 4 ? value + 1 : value),
        read: value=>(value === 3 ? 5 : value === 4 || value === 5 ? value - 1 : value),
    },
    [D3DTSS.MIPFILTER]: {
        stored: value=>(value - 1) >>> 0,
        read: value=>(value + 1) >>> 0,
    },
});

/**
 * @typedef {import('../d3d8/device.js').Light} Light
 * @typedef {import('../d3d8/device.js').Material} Material
 * @typedef {import('../d3d8/device.js').Viewport} Viewport
 */

/**
 * @typedef {Object} RenderServices
 *     What a device that draws needs; absent, the device is the pure model.
 * @property {any} [backend]
 * @property {typeof import('../d3d8/render.js').createRenderer} [direct3dRenderer]
 *     What draws through the backend, required with one: a device whose drawing is another's
 *     has neither.
 * @property {boolean} [rust]
 * @property {any} [attachRust]
 * @property {any} [bufferWriter]
 * @property {import('../../../system/port.js').Port} [guest]
 *     The program's memory: what a draw reads, and where a render target's
 *     pixels read back off the GPU reach its bytes.
 * @property {(address: number, length: number) => ({ take: (address: number, length: number)
 *     => number[] } | null)} [watchWrites]
 *     Which pages of a range were written since a look: what a buffer's unlock
 *     uploads, compared against nothing. Absent where nothing can say.
 * @property {(base: number, length: number) => void} [tookIn]
 *     Told the range of the program's memory the renderer has copied and reads no more
 *     during this call (`remote/in-place.js`).
 * @property {(descriptor: any) => any} [createSampler]
 * @property {boolean} [astcTextures]  The same as ASTC's, on a GPU with no BC
 * @property {boolean} [compressedTextures]  A DXT surface's blocks stay blocks on the GPU,
 *     as Direct3D 8 and 9 keep them; granted by the drawing device (`blockTexturesOn`).
 * @property {{ claim: (buffer: number, show: () => void) => void,
 *              release: (buffer: number) => void }} [presenter]
 *     Where a flipped surface gets shown from. The device claims the address
 *     of every surface it renders into, so a present of that address shows
 *     the texture rather than the guest bytes nobody drew.
 * @property {boolean} [dumpDraws]  Every draw of the last frame, with its state,
 *     as Direct3D 8's renderer writes it.
 * @property {number} [dumpEvery]
 * @property {number} [maxDraws]
 * @property {string | null} [skipTexture]  A dump id (`tN`), as `--skip-texture` names it.
 * @property {string | null} [probeTexture]
 * @property {{ dumpFrames: number }} [liveDump]  frames to write down from now on, on
 *     asking (app.debug.dumpFrames), as Direct3D 8 and 9 devices take it
 * @property {'legacy' | 'current'} [driverRules]  The renderer's (`createRenderer`).
 * @property {(name: string) => import('../../cache/scratch.js').Scratch} [scratches]  The
 *     renderer's (`createRenderer`).
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held} [holds]
 *     The renderer's (`createRenderer`).
 * @property {import('../internal/texel-store.js').TexelCache | null} [texelCache]  The
 *     renderer's: the root's names in the run's cache, where the texels a frame keeps wait.
 * @property {import('../webgpu/internal/latency.js').FrameBound} [frames]  told of
 *     every frame a present puts on the queue, to count and time it; nothing is waited on
 *     - DirectDraw's flips hold nothing here
 * @property {(ddraw: any, services: RenderServices) => any} [remote]
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]  told
 *     of a call the guest made in the command ring that the device refused
 *     Makes the Direct3D 7 object in this one's place, whose devices draw
 *     elsewhere (`remote/d3d7.js`).
 */

/** How many indices the scratch record can carry; a bigger draw grows it. */
const INDEX_SCRATCH = 0x10000;

/**
 * The render states of the earlier interfaces that set a texture's filter,
 * address and border, which IDirect3DDevice7 keeps and does not apply: its
 * texture stage states are what draws. Wine applies them on this interface
 * too; no Windows test of either answer was found (decisions.md).
 */
const LEGACY_SAMPLER_STATES = new Set([3, 17, 18, 43, 44, 45]);

/** D3DRENDERSTATE_CLIPPLANEENABLE, and the user planes a D3DSTATUS word has bits for. */
const D3DRENDERSTATE_CLIPPLANEENABLE = 152;
const USER_CLIP_PLANES = 6;

/**
 * The D3DFMT a DirectDraw pixel format means, as the renderer names formats.
 * Null for one the renderer cannot take -- a palettised texture, say.
 *
 * @param {import('../ddraw/structs.js').PixelFormatFields} format
 * @returns {number | null}
 */
export function d3dFormatOf(format){
    if ((format.flags & DDPF_ZBUFFER) !== 0)
    {
        if (format.bitCount === 16)
        {
            return D3DFMT.D16;
        }
        // The stencil depth sits in the slot the red mask uses for colour. A
        // z-buffer of another depth is held in the nearest a driver has.
        return format.redMask === 8 ? D3DFMT.D24S8
            : format.bitCount > 16 ? D3DFMT.D24X8 : D3DFMT.D16;
    }
    if ((format.flags & DDPF_FOURCC) !== 0)
    {
        // DXT1 to DXT5, whose blocks the renderer takes as Direct3D 8 and 9
        // do: their D3DFMT is their FOURCC.
        return DXT_CODES.includes(format.fourCC >>> 0) ? format.fourCC >>> 0 : null;
    }
    if ((format.flags & DDPF_PALETTEINDEXED_ANY) !== 0)
    {
        return null;
    }
    const alpha = (format.flags & DDPF_ALPHAPIXELS) !== 0;
    switch (format.bitCount)
    {
        case 32:
            return alpha ? D3DFMT.A8R8G8B8 : D3DFMT.X8R8G8B8;
        case 16:
            if (format.greenMask === 0x07e0)
            {
                return D3DFMT.R5G6B5;
            }
            if (alpha && format.alphaMask === 0xf000)
            {
                return D3DFMT.A4R4G4B4;
            }
            return alpha ? D3DFMT.A1R5G5B5 : D3DFMT.X1R5G5B5;
        case 8:
            return alpha ? D3DFMT.A8 : null;
        default:
            return null;
    }
}

/**
 * A pixel of a surface's format as a D3DCOLOR: each channel its mask's bits
 * stretched to eight, alpha full where the format has none.
 *
 * @param {{ redMask: number, greenMask: number, blueMask: number, alphaMask?: number }} format
 * @param {number} value
 */
function colourOf(format, value){
    /** @param {number} mask @param {number} absent */
    const channel = (mask, absent)=>{
        const bits = mask >>> 0;
        if (bits === 0)
        {
            return absent;
        }
        const shift = 31 - Math.clz32(bits & -bits);
        const most = bits >>> shift;
        return Math.round((((value >>> 0) & bits) >>> shift) * 255 / most);
    };
    return ((channel(format.alphaMask ?? 0, 255) << 24) | (channel(format.redMask, 0) << 16)
        | (channel(format.greenMask, 0) << 8) | channel(format.blueMask, 0)) >>> 0;
}

/**
 * The material a fresh device has: all zeros, as GetMaterial reads it back
 * before any SetMaterial (Wine's ddraw7 test_material). Lit geometry with no
 * vertex colour is black under it, as on Windows.
 *
 * @returns {Material}
 */
function defaultMaterial(){
    const black = ()=>({ r: 0, g: 0, b: 0, a: 0 });
    return { Diffuse: black(), Ambient: black(), Specular: black(), Emissive: black(), Power: 0 };
}

/**
 * D3DSTATUS clip bits of the six sides as IDirect3DDevice3's D3DVIS: per side
 * INTERSECT (1) or OUTSIDE (2) two bits apiece from bit 2, and the frustum's
 * own pair in bits 0 and 1, OUTSIDE over INTERSECT.
 *
 * @param {number} status
 */
function visibilityOf(status){
    let result = 0;
    let crossing = false;
    let outside = false;
    for (let side = 0; side < 6; side++)
    {
        if ((status & (1 << (side + 12))) !== 0)
        {
            result |= 2 << (2 + side * 2);
            outside = true;
        }
        else if ((status & (1 << side)) !== 0)
        {
            result |= 1 << (2 + side * 2);
            crossing = true;
        }
    }
    return result | (outside ? 2 : crossing ? 1 : 0);
}

/** @returns {Light} what enabling an unwritten light brings into existence */
function defaultLight(){
    return {
        Type: D3DLIGHTTYPE.DIRECTIONAL,
        Diffuse: { r: 1, g: 1, b: 1, a: 0 },
        Specular: { r: 0, g: 0, b: 0, a: 0 },
        Ambient: { r: 0, g: 0, b: 0, a: 0 },
        Position: { x: 0, y: 0, z: 0 },
        Direction: { x: 0, y: 0, z: 1 },
        Range: 0,
        Falloff: 0,
        Attenuation0: 0,
        Attenuation1: 0,
        Attenuation2: 0,
        Theta: 0,
        Phi: 0,
    };
}

/**
 * @param {number} lockFlags DDLOCK
 * @returns {number} the D3DLOCK the renderer's buffer contract reads
 */
export function bufferLockFlags(lockFlags){
    let flags = 0;
    // Asked for both, a vertex buffer is written in place: NOOVERWRITE wins,
    // and the draw before the lock reads what it writes (ddraw7
    // test_map_synchronisation).
    if ((lockFlags & DDLOCK_DISCARDCONTENTS) !== 0 && (lockFlags & DDLOCK_NOOVERWRITE) === 0)
    {
        flags |= D3DLOCK.DISCARD;
    }
    if ((lockFlags & DDLOCK_NOOVERWRITE) !== 0)
    {
        flags |= D3DLOCK.NOOVERWRITE;
    }
    if ((lockFlags & DDLOCK_READONLY) !== 0)
    {
        flags |= D3DLOCK.READONLY;
    }
    return flags;
}

/**
 * Why a device cannot be created on a surface, or D3D_OK. Past the caps and
 * the palette DirectDraw asks of any target, an indexed one is drawn by no
 * device here: an older interface's software rasteriser makes one wherever it
 * is; otherwise in video memory its format is refused, and in system memory
 * a hardware device wants video memory first while IDirect3D7's software
 * rasteriser fails it (Wine's test_rt_caps, each version).
 *
 * @param {any} surface
 * @param {boolean} hardware
 * @param {boolean} legacy  Asked through IDirect3D, 2 or 3.
 * @returns {number}
 */
export function deviceTargetRefusal(surface, hardware, legacy){
    const hr = validateDeviceTarget({
        caps: surface.caps,
        pixelFormatFlags: surface.pixelFormat.flags,
        hasPalette: surface.palette !== null,
    }, hardware);
    if (hr !== D3D_OK || (surface.pixelFormat.flags & DDPF_PALETTEINDEXED_ANY) === 0)
    {
        return hr;
    }
    if (!hardware && legacy)
    {
        return D3D_OK;
    }
    if ((surface.caps & DDSCAPS_SYSTEMMEMORY) === 0)
    {
        return DDERR_INVALIDPIXELFORMAT;
    }
    return hardware ? D3DERR_SURFACENOTINVIDMEM : E_FAIL;
}

/**
 * Why a device's target cannot be moved to a surface, or D3D_OK. Unlike a
 * device's creation, a target in system memory is taken; an indexed one is
 * refused by its caps, and a depth buffer is taken but answered as a format
 * no target has (Wine's test_rt_caps: GetRenderTarget names it after).
 *
 * @param {any} surface
 * @returns {number}
 */
function renderTargetRefusal(surface){
    if ((surface.caps & DDSCAPS_3DDEVICE) === 0
        || (surface.pixelFormat.flags & DDPF_PALETTEINDEXED_ANY) !== 0)
    {
        return DDERR_INVALIDCAPS;
    }
    return (surface.caps & DDSCAPS_ZBUFFER) !== 0 ? DDERR_INVALIDPIXELFORMAT : D3D_OK;
}

/**
 * The Direct3D 7 object, which is a view of the DirectDraw object: it has
 * no count of its own (the seam routes its references to IDirectDraw7's),
 * and every surface it is handed belongs to that object.
 *
 * @param {any} ddraw  The DirectDraw model root.
 * @param {RenderServices} [services]
 */
export function createDirect3D7(ddraw, services = {}){
    if (services.rust && services.guest)
    {
        void openProcessor(services.guest, services.divergence);
    }
    const filled = createFilled();
    const renderer = services.backend
        ? rendererOf(services)({
            backend: services.backend,
            guest: /** @type {import('../../../system/port.js').Port} */ (services.guest),
            watchWrites: services.watchWrites,
            tookIn: services.tookIn,
            createSampler: services.createSampler ?? null,
            dumpDraws: services.dumpDraws === true,
            dumpEvery: services.dumpEvery,
            maxDraws: services.maxDraws,
            skipTexture: services.skipTexture ?? null,
            probeTexture: services.probeTexture ?? null,
            liveDump: services.liveDump,
            frames: services.frames,
            driverRules: services.driverRules,
            scratches: services.scratches,
            holds: services.holds,
            texelCache: services.texelCache ?? null,
            compressedTextures: services.compressedTextures === true,
            astcTextures: services.astcTextures === true,
            divergence: services.divergence,
            filled: filled.leave,
        })
        : null;

    /** A guest allocation is a buffer to the renderer; the address is the program's. */
    const allocate = (/** @type {number} */ bytes)=>ddraw.allocateStorage(bytes);
    /**
     * The targets the object's devices draw into, by the address of their
     * pixels, each with the devices drawing there: the renderer is the
     * object's, so two devices on one surface draw into one picture, and the
     * second sees what the first drew (Wine's test_multiple_devices). The
     * first device on it answers for it: reads it back, takes up what the
     * program wrote, and shows it, the next one doing so once it is gone.
     *
     * @type {Map<number, { adapter: any, users: Map<object, () => unknown>,
     *     shown: object | null }>}
     */
    const sharedTargets = new Map();

    /** Each texture surface's adapter. @type {WeakMap<object, any>} */
    const textureAdapters = new WeakMap();
    // All devices here share the adapters. A draw can consult one through several stages.
    let drawNumber = 0;
    // A texture gone leaves the renderer, whichever devices there are: untold, its texture
    // on the GPU and its record stayed for the rest of the run.
    if (renderer)
    {
        ddraw.watchPixels?.({
            readBack: ()=>null,
            written: ()=>{},
            freed: (/** @type {number} */ _buffer, /** @type {object} */ surface)=>{
                const adapter = textureAdapters.get(surface);
                textureAdapters.delete(surface);
                adapter?.counter.whenZero?.();
            },
        });
    }

    /**
     * @param {any} surface
     * @returns {any | null} the texture adapter, or null for a format the renderer cannot take
     */
    const textureAdapterFor = surface=>textureAdapters.get(surface) ?? makeTextureAdapter(surface);
    /** Apart from the look each draw makes. @param {any} surface */
    const makeTextureAdapter = surface=>{
        const format = d3dFormatOf(surface.pixelFormat);
        if (format === null && renderer)
        {
            // A palettised, 24-bit or 8-bit colour texture the renderer has
            // no upload for: the draw goes on without it, said as lost.
            const { flags, bitCount, fourCC } = surface.pixelFormat;
            services.divergence?.('Direct3D 7', `lost: a texture of pixel format flags 0x${
                (flags >>> 0).toString(16)}, ${bitCount} bits${fourCC ? `, FOURCC 0x${
                (fourCC >>> 0).toString(16)}` : ''} is drawn as no texture`, 'loss');
        }
        if (format === null || !renderer)
        {
            return null;
        }
        // A DirectDraw mip chain is a surface per level, each with pixels
        // and a uniqueness value of its own.
        /** @type {any[]} */
        const levels = [];
        for (let level = surface; level && levels.length < Math.max(1, surface.mipMapCount);
            level = level.mipNext)
        {
            levels.push(level);
        }
        // A level is a target as well where a device draws into it: one texture for both.
        const views = levels.map(level=>({ base: level.buffer, buffer: level.buffer,
            release: ()=>0,
            /** @param {{ desc?: any }} out */
            GetDesc(out){
                out.desc = { Format: format, Width: level.width, Height: level.height,
                    Usage: D3DUSAGE.RENDERTARGET, Pool: 0, Type: 1 };
                return D3D_OK;
            } }));
        const adapter = {
            levels,
            seen: levels.map(()=>-1),
            checkedAt: -1,
            /** Told as its surface goes: the renderer lets the GPU's go. */
            counter: { whenZero: /** @type {(() => void) | null} */ (null) },
            /** @param {number} level @param {{ surface?: any }} out */
            GetSurfaceLevel(level, out){
                if (!views[level])
                {
                    return DDERR_INVALIDPARAMS;
                }
                views[level].base = levels[level].buffer;
                out.surface = views[level];
                return D3D_OK;
            },
            /** @param {number} _face @param {number} level */
            levelBase: (_face, level)=>levels[level].buffer,
            /** DirectDraw's rows, or the program's: longer than the format's. @param {number} level */
            levelPitch: level=>levels[level].pitch,
            /** @type {import('../d3d9/resources.js').UnlockNotice} */
            written(){},
            /** @param {import('../d3d9/resources.js').UnlockNotice} told */
            watchUnlocks(told){
                this.written = told;
            },
            /**
             * The source colour key COLORKEYENABLE draws against, as the
             * surface holds it now, or null for none.
             */
            colorKey(){
                const { key } = surface.getColorKey(DDCKEY_SRCBLT);
                return key ? key.low >>> 0 : null;
            },
        };
        renderer.trackTexture(adapter,
            { width: surface.width, height: surface.height, format, levels: levels.length,
                usage: (surface.caps & DDSCAPS_3DDEVICE) !== 0 ? D3DUSAGE.RENDERTARGET : 0 });
        textureAdapters.set(surface, adapter);
        return adapter;
    };

    /**
     * The renderer sees a texture as stale when its unlock is called;
     * here the program's writes are known by the surface's uniqueness
     * value, so a changed value is turned into that call before a draw.
     *
     * @param {any} surface
     */
    const refreshedTexture = (surface, sampling = false)=>{
        const adapter = textureAdapterFor(surface);
        if (!adapter)
        {
            return null;
        }
        if (sampling && adapter.checkedAt === drawNumber)
        {
            return adapter;
        }
        for (let index = 0; index < adapter.levels.length; index++)
        {
            const now = adapter.levels[index].uniquenessValue();
            if (now !== adapter.seen[index])
            {
                adapter.seen[index] = now;
                adapter.written(index, 0, null);
            }
        }
        adapter.checkedAt = sampling ? drawNumber : -1;
        return adapter;
    };

    /**
     * The level of a texture a device draws into, as a target: what the texture's draws sample
     * then. The program's pixels go up first, or they would go up over the first draw.
     * Null for a surface that is no texture. One that flips changes its pixels' address, by
     * which targets are known, and stays a target of its own.
     *
     * @param {any} surface
     */
    const levelTargetOf = surface=>{
        if (!renderer || (surface.caps & DDSCAPS_TEXTURE) === 0
            || (surface.caps & (DDSCAPS_ZBUFFER | DDSCAPS_FLIP)) !== 0)
        {
            return null;
        }
        let top = surface;
        while (top.mipAbove)
        {
            top = top.mipAbove;
        }
        const adapter = refreshedTexture(top);
        /** @type {{ surface?: any }} */
        const held = {};
        return adapter && adapter.GetSurfaceLevel(adapter.levels.indexOf(surface), held) === D3D_OK
            ? held.surface : null;
    };

    return {
        /** The sending of a recording that held its fill, once (`internal/recorded.js`). */
        filled: filled.take,
        /** The three devices, in the order a program enumerates them. */
        enumDevices: ()=>DEVICE_DESCRIPTIONS.map(device=>({ ...device })),

        /**
         * @param {string} deviceId
         * @param {any} surface  A DirectDraw surface with DDSCAPS_3DDEVICE.
         * @param {{ legacy?: boolean }} [options]  `legacy` when asked through an older interface.
         * @returns {{ hr: number, device: any }}
         */
        createDevice(deviceId, surface, options = {}){
            const description = DEVICE_DESCRIPTIONS.find(device=>device.id === deviceId);
            if (!description)
            {
                // The reference and null devices exist in the header and not
                // in this build; asking for one is asking for nothing.
                return { hr: DDERR_NOTFOUND, device: null };
            }
            if (!surface)
            {
                return { hr: DDERR_INVALIDPARAMS, device: null };
            }
            const hr = deviceTargetRefusal(surface, description.id !== DEVICE_IDS.RGB,
                options.legacy === true);
            if (hr !== D3D_OK)
            {
                return { hr, device: null };
            }
            return { hr: D3D_OK,
                device: createDevice(description, surface, options.legacy === true) };
        },

        /**
         * A vertex buffer: a guest allocation the renderer reads as a stream.
         * The FVF is fixed at creation and a draw has to use it.
         *
         * @param {{ caps: number, fvf: number, numVertices: number }} desc
         * @returns {{ hr: number, buffer: any }}
         */
        createVertexBuffer(desc){
            let layout;
            try
            {
                layout = decodeFvf(desc.fvf >>> 0);
            }
            catch (e){
                void e;
                return { hr: D3DERR_INVALIDVERTEXFORMAT, buffer: null };
            }
            if (!(desc.numVertices > 0))
            {
                return { hr: DDERR_INVALIDPARAMS, buffer: null };
            }
            if (desc.numVertices > MOST_VERTICES)
            {
                return { hr: D3DERR_TOOMANYVERTICES, buffer: null };
            }
            const buffer = createVertexBuffer(desc, layout);
            return { hr: buffer ? D3D_OK : DDERR_OUTOFMEMORY, buffer };
        },
    };

    /**
     * @param {{ caps: number, fvf: number, numVertices: number }} desc
     * @param {import('../webgpu/internal/vertexformat.js').VertexLayout} layout
     */
    function createVertexBuffer(desc, layout){
        const length = layout.stride * desc.numVertices;
        const base = allocate(length);
        if (base === 0)
        {
            return null;
        }
        const writer = renderer ?? services.bufferWriter;
        let locked = false;
        // Whether the lock held is one the renderer was not told of.
        let inPlace = false;
        let count = 1;
        // A buffer takes a reference on the DirectDraw object, as a surface
        // made through the seventh generation does.
        ddraw.addRef('IDirectDraw7');

        const buffer = {
            length,
            usage: 0,
            pool: 0,
            // Written over and over by locks of the whole of it, which no usage says.
            gathered: true,
            fvf: desc.fvf >>> 0,
            caps: desc.caps >>> 0,
            numVertices: desc.numVertices,
            stride: layout.stride,
            base,
            get refCount(){
                return count;
            },
            addRef(){
                count++;
                return count;
            },
            release(){
                count--;
                if (count === 0)
                {
                    ddraw.freeStorage(base);
                    ddraw.release('IDirectDraw7');
                    /** @type {any} */ (buffer).whenGone?.();
                }
                return Math.max(count, 0);
            },

            /**
             * The whole buffer, always: D3D7 has no offset or size to lock.
             *
             * @param {number} flags DDLOCK
             * @param {{ data?: number, size?: number } | null} out  Null on replay.
             */
            Lock(flags, out){
                // A buffer locked is locked again, its memory handed out once
                // more, and one Unlock ends both (Wine's ddraw7
                // test_process_vertices).
                if (out)
                {
                    out.data = base;
                    out.size = length;
                }
                if (locked)
                {
                    return D3D_OK;
                }
                locked = true;
                if (writer)
                {
                    writer.lockBuffer(buffer, 0, length, bufferLockFlags(flags >>> 0));
                }
                return D3D_OK;
            },

            Unlock(){
                if (!locked)
                {
                    return D3D_OK;
                }
                locked = false;
                if (writer && !inPlace)
                {
                    writer.unlockBuffer(buffer);
                }
                inPlace = false;
                return D3D_OK;
            },

            /**
             * Part of the buffer, for the runtime's own writes into it --
             * ProcessVertices's -- whose extent it knows: only that part is
             * read back from guest memory at the unlock, where a lock of the
             * whole compared or sent all of it for a few vertices.
             *
             * @param {number} offset @param {number} size  in bytes
             * @param {number} flags DDLOCK
             * @param {{ data?: number, size?: number, pBits?: number }} out
             */
            LockRange(offset, size, flags, out){
                if (locked)
                {
                    return D3DERR_VERTEXBUFFERLOCKED;
                }
                const from = Math.min(offset >>> 0, length);
                const extent = Math.min(size >>> 0, length - from);
                locked = true;
                out.data = base + from;
                out.pBits = base + from;
                out.size = extent;
                if (writer)
                {
                    writer.lockBuffer(buffer, from, extent, bufferLockFlags(flags >>> 0));
                }
                return D3D_OK;
            },

            /**
             * A lock the renderer is not told of, so its unlock reads nothing:
             * for a buffer no draw has read yet, which the seam has read whole
             * before the first draw that does (`seam/d3d7.js`). A buffer that
             * only ever feeds ProcessVertices is then never read here at all.
             *
             * @param {{ data?: number, size?: number } | null} out  Null on replay.
             */
            LockInPlace(out){
                if (out)
                {
                    out.data = base;
                    out.size = length;
                }
                if (locked)
                {
                    return D3D_OK;
                }
                locked = true;
                inPlace = true;
                return D3D_OK;
            },

            /** Ends a lock `LockInPlace` took. */
            UnlockInPlace(){
                locked = false;
                inPlace = false;
                return D3D_OK;
            },

            get locked(){
                return locked;
            },

            get lockedInPlace(){
                return locked && inPlace;
            },

            GetVertexBufferDesc(/** @type {{ desc?: any }} */ out){
                out.desc = { caps: buffer.caps, fvf: buffer.fvf, numVertices: buffer.numVertices };
                return D3D_OK;
            },

            /** Optimising is a promise about performance this build keeps by doing nothing. */
            Optimize(){
                buffer.caps = (buffer.caps | D3DVBCAPS_OPTIMIZED) >>> 0;
                return D3D_OK;
            },

            /**
             * Whether the last ProcessVertices into the buffer kept clip
             * codes, which its draws clip by unless they say D3DDP_DONOTCLIP
             * (decisions.md A45): the seam says so, which makes the call, and
             * a draw the command ring carries reads it here.
             */
            clipCodes: false,
            /** @param {boolean} on */
            ClipCodes(on){
                buffer.clipCodes = on;
                return D3D_OK;
            },
        };
        return buffer;
    }

    /**
     * @param {typeof DEVICE_DESCRIPTIONS[number]} description
     * @param {any} target
     * @param {boolean} legacy  Made for an IDirect3DDevice of an earlier version.
     */
    function createDevice(description, target, legacy){
        // A surface made without DDSCAPS_TEXTURE: a seventh-generation device
        // binds nothing for it; an earlier one keeps it bound, and only the
        // software rasteriser samples it (Wine's test_texture_wrong_caps).
        const hardware = description.id !== DEVICE_IDS.RGB;
        /** @param {any} surface */
        const notTexture = surface=>surface !== null && (surface.caps & DDSCAPS_TEXTURE) === 0;
        /** Whether a draw reads what is bound: not by what the program is told. @param {any} surface */
        const sampled = surface=>!notTexture(surface) || legacy && !hardware;
        let inScene = false;
        /** @type {Map<number, number>} */
        let renderStates = createDefaultRenderStates({
            enableAutoDepthStencil: attachedDepth(target) !== null,
            maxPointSize: 1,
            softwareVertexProcessing: false,
        });
        // D3D8's table with D3D7's own added. The states past D3D7's last
        // stay for the renderer, which is Direct3D 8's: a D3D7 device always
        // adds what it blends and writes every channel, which is what BLENDOP
        // and COLORWRITEENABLE say at their defaults -- dropped, they read as
        // no blend operation and a write mask of nothing, and no pixel of any
        // draw reaches the target. A program cannot reach them: a state this
        // version never had is not one it can set or read.
        for (const state of Object.values(D3DRENDERSTATE_D3D7_ONLY))
        {
            if (!renderStates.has(state))
            {
                renderStates.set(state, 0);
            }
        }
        // Direct3D 1 to 6 make every normal unit length; they have no state
        // to say otherwise (Wine's ddraw1, 2 and 4 test_lighting).
        if (legacy)
        {
            renderStates.set(D3DRENDERSTATE.NORMALIZENORMALS, 1);
        }
        /**
         * TEXTUREHANDLE and TEXTUREMAPBLEND are the earlier interfaces' and
         * refused on IDirect3DDevice7 both ways (ddraw7 test_set_render_state);
         * those devices keep them themselves (legacy.js).
         *
         * @param {number} state
         */
        const isProgramState = state=>state <= D3DRENDERSTATE_MAX && renderStates.has(state)
            && state !== D3DRENDERSTATE_D3D7_ONLY.TEXTUREHANDLE
            && state !== D3DRENDERSTATE_D3D7_ONLY.TEXTUREMAPBLEND;
        /** @type {Map<number, Map<number, number>>} */
        const stageStates = new Map();
        /** @type {Map<number, any>} stage -> DirectDraw surface */
        const textures = new Map();
        /** @type {Map<number, Float32Array>} D3D8-numbered */
        const transforms = new Map();
        /** @type {Map<number, { light: Light, enabled: boolean }>} */
        const lights = new Map();
        const material = defaultMaterial();
        /** Moved each time `material` is written over: the object stays the same. */
        let materialVersion = 0;
        const viewportOf = createViewports();
        /**
         * The last power SetMaterial gave that was not zero, which is what
         * ProcessVertices highlights a material of no power by.
         */
        let processedPower = 0;
        let renderTarget = target;
        /** @type {import('../webgpu/contract.js').ViewportState} */
        let viewport = fullTarget({ width: target.width, height: target.height });
        let clipStatus = { flags: 0, status: 0, extents: [0, 0, 0, 0, 0, 0] };
        /** @type {Map<number, number[]>} */
        const clipPlanes = new Map();
        let count = 1;
        target.addRef();
        ddraw.addRef('IDirectDraw7');

        /** @type {Map<number, any>} state block handle -> record */
        const stateBlocks = new Map();
        /** @param {(token: number, draws: boolean) => void} visit */
        const visitStateBlocks = visit=>{
            if (!stateBlocks.size)
            {
                return;
            }
            // These blocks hold no state the draw checks read.
            for (const token of stateBlocks.keys())
            {
                visit(token, false);
            }
        };
        let nextBlock = 1;
        /** @type {any} the block being recorded, if one is */
        let recording = null;

        /**
         * The renderer's view of a DirectDraw surface, by the address of its
         * pixels: after a flip the surface object shows other pixels, and it
         * is those that were drawn into.
         *
         * @type {Map<number, any>}
         */
        const targetAdapters = new Map();
        /** This device, as `sharedTargets` names its users. */
        const self = {};
        /**
         * Whether this device answers for the target at an address: the
         * first of the object's devices drawing there.
         *
         * @param {number} buffer
         */
        const answersFor = buffer=>{
            const shared = sharedTargets.get(buffer);
            return !shared || shared.users.keys().next().value === self;
        };
        /**
         * This device draws at an address no longer: the target goes with the
         * last device on it, and is shown through another while one is left.
         *
         * @param {number} buffer
         */
        const leaveTarget = buffer=>{
            const shared = sharedTargets.get(buffer);
            if (!shared)
            {
                return;
            }
            shared.users.delete(self);
            const [next] = shared.users;
            if (!next)
            {
                sharedTargets.delete(buffer);
                if (shared.shown)
                {
                    services.presenter?.release(buffer);
                }
            }
            else if (shared.shown === self)
            {
                shared.shown = next[0];
                services.presenter?.claim(buffer, next[1]);
            }
        };
        /** @param {any} surface */
        const targetAdapterFor = surface=>targetAdapters.get(surface.buffer)
            ?? madeTargetAdapter(surface);
        /** Apart from the look each draw makes. @param {any} surface */
        const madeTargetAdapter = surface=>{
            const buffer = surface.buffer;
            const show = ()=>device.present(buffer);
            const shared = sharedTargets.get(buffer);
            if (shared)
            {
                shared.users.set(self, show);
                targetAdapters.set(buffer, shared.adapter);
                return shared.adapter;
            }
            // A z-buffer is one whatever its descriptor said of its format.
            const format = d3dFormatOf(surface.pixelFormat)
                ?? ((surface.caps & DDSCAPS_ZBUFFER) !== 0 ? D3DFMT.D16 : null);
            const adapter = levelTargetOf(surface) ?? {
                buffer,
                // Where a read-back is written and a write taken up from.
                base: buffer,
                /** @param {{ desc?: any }} out */
                GetDesc(out){
                    out.desc = {
                        Format: format,
                        Width: surface.width,
                        Height: surface.height,
                        Usage: (surface.caps & DDSCAPS_ZBUFFER) !== 0 ? 2 : 1,
                        Pool: 0,
                        Type: 1,
                    };
                    return D3D_OK;
                },
            };
            targetAdapters.set(buffer, adapter);
            const shown = services.presenter && (surface.caps & DDSCAPS_ZBUFFER) === 0;
            sharedTargets.set(buffer, { adapter, users: new Map([[self, show]]),
                shown: shown ? self : null });
            if (shown)
            {
                services.presenter?.claim(buffer, show);
            }
            return adapter;
        };

        // The target is the GPU's from the moment the device exists on it:
        // a present of its address before anything is drawn shows the
        // texture, empty, rather than the guest bytes nobody drew either.
        if (renderer)
        {
            targetAdapterFor(target);
        }

        /** @param {number} stage */
        const stageStatesFor = stage=>{
            const existing = stageStates.get(stage);
            if (existing)
            {
                return existing;
            }
            const made = createDefaultStageStates(stage);
            stageStates.set(stage, made);
            return made;
        };

        /** The stages whose texture is bound without a reference of the device's. */
        const unheldStages = new Set();
        /**
         * A stage's texture, while it lives: one bound without a reference is
         * gone from the stage once its last reference is.
         *
         * @param {number} stage
         */
        const boundAt = stage=>{
            const surface = textures.get(stage) ?? null;
            return surface && !surface.destroyed ? surface : null;
        };

        /** The textures the renderer samples: adapters, refreshed. */
        const rendererTextures = {
            /** @param {number} stage */
            get: stage=>{
                const surface = boundAt(stage);
                return surface && sampled(surface)
                    ? refreshedTexture(surface, true) : null;
            },
            /** Those bound now, for what the renderer lets go of: no texture still bound. */
            values: ()=>[...textures.values()].map(surface=>textureAdapters.get(surface)),
        };

        /**
         * A stream the renderer reads: the buffer the last DrawPrimitiveVB
         * named, at its own stride. Set per draw.
         */
        const stream = { buffer: /** @type {any} */ (null), stride: 0 };
        /**
         * The indices DrawIndexedPrimitiveVB hands over by pointer, as a
         * record whose address is the program's own array: locking it is what
         * makes the renderer read them.
         */
        const indexScratch = {
            gathered: true,
            length: INDEX_SCRATCH * 2,
            format: D3DFMT_INDEX.INDEX16,
            base: 0,
        };
        let baseVertexIndex = 0;
        let drawFvf = 0;
        const { answer: stages } = createStageProcessing();
        // Whether the buffer being drawn was transformed with D3DVOP_CLIP,
        // which the runtime clips when it draws it (decisions.md A45).
        let clipsTransformed = false;
        /** @type {number} the address a present shows; the render target's until a flip */
        let presenting = 0;

        /** @type {import('../d3d8/render.js').RenderModel} */
        const model = {
            get renderStates(){
                return renderStates;
            },
            stageStates: stageStatesFor,
            textures: /** @type {any} */ (rendererTextures),
            get stream(){
                return stream;
            },
            get indices(){
                return indexScratch;
            },
            get baseVertexIndex(){
                return baseVertexIndex;
            },
            get viewport(){
                return viewport;
            },
            get renderTarget(){
                return targetAdapterFor(renderTarget);
            },
            get depthStencil(){
                const depth = attachedDepth(renderTarget);
                return depth ? targetAdapterFor(depth) : null;
            },
            get transforms(){
                return transforms;
            },
            get lights(){
                return lights;
            },
            get material(){
                return material;
            },
            get materialVersion(){
                return materialVersion;
            },
            get backBuffer(){
                return targetAdapters.get(presenting) ?? targetAdapterFor(renderTarget);
            },
            get stageProcessing(){
                stages.fvf = drawFvf;
                return stages;
            },
            get clipsTransformed(){
                return clipsTransformed;
            },
            normalsByWorld: legacy,
        };

        /**
         * What every draw is refused for before its arguments are looked at.
         * A draw of nothing -- no vertices, or no indices -- is not refused
         * for having no primitives: it draws nothing and succeeds, whatever
         * its arrays are (Wine's ddraw7.c test_draw_primitive). Nor is a draw
         * outside a scene: Direct3D 7 and its elders draw it (the same test,
         * and ddraw2's and ddraw4's, draw before any BeginScene).
         *
         * @param {number} type @param {number} fvf @param {number} primitiveCount
         * @param {number} elements  The vertices or indices the draw names.
         */
        const drawPreconditions = (type, fvf, primitiveCount, elements)=>{
            if (elements !== 0 && vertexCountOf(type, primitiveCount) === 0)
            {
                return primitiveCount > 0 ? D3DERR_INVALIDPRIMITIVETYPE : DDERR_INVALIDPARAMS;
            }
            try
            {
                decodeFvf(fvf);
            }
            catch (e){
                void e;
                return D3DERR_INVALIDVERTEXFORMAT;
            }
            return D3D_OK;
        };

        /**
         * The vertex formats drawn with lately and their widths, the latest
         * first: what a draw in the guest copies by (`ringState`).
         *
         * @type {[number, number][]}
         */
        const strides = [];
        /** @param {number} fvf @param {number} stride */
        const drawnWith = (fvf, stride)=>{
            if (strides[0]?.[0] === fvf)
            {
                return;
            }
            let at = strides.length - 1;
            while (at >= 0 && strides[at][0] !== fvf)
            {
                at--;
            }
            if (at >= 0)
            {
                strides.splice(at, 1);
            }
            strides.unshift([fvf >>> 0, stride]);
            strides.length = Math.min(strides.length, 8);
        };

        /** @param {number} type @param {number} vertexCount */
        const primitiveCountOf = (type, vertexCount)=>{
            for (let primitives = vertexCount; primitives > 0; primitives--)
            {
                if (vertexCountOf(type, primitives) === vertexCount)
                {
                    return primitives;
                }
            }
            return 0;
        };

        /**
         * A state set while a block is being recorded goes into the block
         * and not to the device: the device keeps what it had until the block
         * is applied (ddraw7 test_begin_end_state_block). True when it was
         * taken so.
         *
         * @param {string} kind @param {number} key @param {any} value
         * @returns {boolean}
         */
        function recorded(kind, key, value){
            if (!recording)
            {
                return false;
            }
            recording[kind].set(key, value);
            return true;
        }

        /** @param {any} block */
        const applyBlock = block=>{
            for (const [state, value] of block.renderStates)
            {
                renderStates.set(state, value);
            }
            for (const [key, value] of block.stageStates)
            {
                stageStatesFor(key >>> 8).set(key & 0xff, value);
            }
            for (const [type, matrix] of block.transforms)
            {
                transforms.set(type, Float32Array.from(matrix));
            }
        };

        /**
         * The depth this device draws against is the GPU's copy, so a
         * DirectDraw depth fill of the buffer attached to its target is a
         * depth clear there, over the rectangle filled and nothing else.
         *
         * @param {any} surface @param {any} rect @param {number} value
         */
        const depthFilled = (surface, rect, value)=>{
            if (!renderer || attachedDepth(renderTarget) !== surface)
            {
                return;
            }
            const range = surface.pixelFormat.greenMask >>> 0 || 0xffff;
            const kept = viewport;
            viewport = fullTarget({ width: renderTarget.width, height: renderTarget.height });
            renderer.clear(model, rect
                ? [{ x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom }]
                : [], D3DCLEAR.ZBUFFER, 0, ((value & range) >>> 0) / range, 0);
            viewport = kept;
        };
        const stopWatchingDepth = ddraw.watchDepthFills?.(depthFilled) ?? (()=>{});

        /**
         * The colour target drawn at the address a surface shows, if this
         * device draws there: after a flip that is another surface's target.
         *
         * @param {any} surface
         */
        const drawnAt = surface=>((surface.caps & DDSCAPS_ZBUFFER) === 0
            ? targetAdapters.get(surface.buffer) ?? null
            : null);
        /**
         * The depth buffer this device has drawn against at the address a
         * surface shows, if it has: its depths are the GPU's.
         *
         * @param {any} surface
         */
        const depthDrawnAt = surface=>((surface.caps & DDSCAPS_ZBUFFER) !== 0
            ? targetAdapters.get(surface.buffer) ?? null
            : null);
        const { guest } = services;
        /** @param {any} surface */
        const depthPixels = surface=>({ width: surface.width, height: surface.height,
            pitch: surface.pitch, bytesPerPixel: surface.bytesPerPixel });
        /**
         * A surface this device renders into has its picture on the GPU and
         * stale bytes in guest memory. Before a program reads those bytes --
         * a lock, a device context, a blit out of it -- they are read back,
         * and the caller waits; once it has written them, they go up to the
         * target at its next use. A depth buffer's depths come back in its own
         * depth format, and go up drawn into the GPU's copy (`d3d7/depth.js`).
         *
         * @param {any} surface
         * @returns {Promise<void> | null}
         */
        const readBack = surface=>{
            if (!answersFor(surface.buffer))
            {
                return null;
            }
            const depth = depthDrawnAt(surface);
            if (depth && renderer && guest)
            {
                return renderer.readDepth(depth,
                    (/** @type {Float32Array} */ depths, /** @type {Uint8Array | null} */ stencils)=>
                        writeDepths(guest, surface.buffer, depthPixels(surface),
                            surface.pixelFormat, depths, stencils));
            }
            const adapter = drawnAt(surface);
            if (!adapter || !renderer || !guest)
            {
                return null;
            }
            return pixelsInto(renderer, adapter, adapter, guest);
        };
        /** @param {any} surface */
        const written = surface=>{
            if (!answersFor(surface.buffer))
            {
                return;
            }
            const depth = depthDrawnAt(surface);
            if (depth && renderer && guest)
            {
                const pixels = depthPixels(surface);
                renderer.writeDepth(depth, pixels.width * pixels.height,
                    (/** @type {Parameters<typeof unpackDepths>[3]} */ planes)=>unpackDepths(
                        new GuestSpan(guest, surface.buffer, surface.pitch * surface.height),
                        pixels, surface.pixelFormat, planes));
                return;
            }
            const adapter = drawnAt(surface);
            if (adapter && renderer)
            {
                renderer.markDirty(adapter);
            }
        };
        /**
         * A surface's pixels given back drop the adapter kept by their address:
         * a surface made later at the same address -- a colour target where a
         * depth buffer was -- is a new target, not the old one's format and
         * picture.
         *
         * @param {number} buffer
         */
        const freed = buffer=>{
            if (targetAdapters.delete(buffer))
            {
                const shared = sharedTargets.get(buffer);
                sharedTargets.delete(buffer);
                if (shared?.shown)
                {
                    services.presenter?.release(buffer);
                }
            }
        };
        const stopWatchingPixels = ddraw.watchPixels?.({ readBack, written, freed })
            ?? (()=>{});

        /**
         * A colour fill of a surface this device renders into is a clear of
         * its GPU copy over the rectangle, as Direct3D 9's ColorFill is: its
         * guest bytes are read back when a program reads them, not before
         * every fill -- a read-back the program waited for, a fill and an
         * upload again.
         *
         * @param {any} surface @param {any} rect @param {number} value
         * @returns {boolean} whether it was filled here
         */
        const colorFilled = (surface, rect, value)=>{
            const adapter = drawnAt(surface);
            if (!adapter || !renderer || !guest)
            {
                return false;
            }
            const filling = Object.create(model, {
                renderTarget: { get: ()=>adapter },
                depthStencil: { get: ()=>null },
                viewport: { get: ()=>fullTarget({ width: surface.width, height: surface.height }) },
            });
            renderer.clear(filling, rect
                ? [{ x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom }]
                : [], D3DCLEAR.TARGET, colourOf(surface.pixelFormat, value), 1, 0);
            return true;
        };
        const stopWatchingColor = ddraw.watchColorFills?.(colorFilled) ?? (()=>{});

        const refusedCommand = commandRefusals((key, detail)=>
            services.divergence?.('IDirect3DDevice7::commands', detail));
        const device = {
            description,
            get refCount(){
                return count;
            },
            addRef(){
                count++;
                return count;
            },
            release(){
                count--;
                if (count > 0)
                {
                    return count;
                }
                // A device holds its target, its textures and the object
                // that made it, and gives them all back with its last reference.
                for (const buffer of targetAdapters.keys())
                {
                    leaveTarget(buffer);
                }
                targetAdapters.clear();
                for (const [stage, surface] of textures)
                {
                    if (!unheldStages.has(stage))
                    {
                        surface.release();
                    }
                }
                textures.clear();
                unheldStages.clear();
                stopWatchingDepth();
                stopWatchingPixels();
                stopWatchingColor();
                renderTarget.release();
                ddraw.release('IDirectDraw7');
                // What the seam keeps for it (`device-memory.itest.js`).
                /** @type {any} */ (device).whenGone?.();
                return 0;
            },

            get inScene(){
                return inScene;
            },

            /** The state blocks held, by handle, for what a block applied in the ring changed. */
            get stateBlocks(){
                return stateBlocks;
            },

            /**
             * The textures bound to the stages, without the reference
             * GetTexture hands out: what a draw made now samples, for a
             * recording that sends a texture's bytes ahead of the draws.
             */
            get boundTextures(){
                return textures;
            },

            /** @param {{ caps?: any }} out */
            GetCaps(out){
                out.caps = { ...description.caps };
                return D3D_OK;
            },

            /**
             * The calls the guest wrote into the command ring, made in order
             * (`d3d7/commands.js`). One the device refuses is the guest's
             * mistake: its routine answered D3D_OK.
             *
             * @param {import('../internal/guest-span.js').ByteSource} records @param {readonly any[]} [objects]
             * @param {number} [from] @param {number} [to]  Byte bounds in a played batch.
             */
            commands(records, objects = [], from, to){
                return D3D7_COMMANDS.runCommands(
                    device, records, objects, refusedCommand, from, to);
            },

            /**
             * What the command routines check a call against (`seam/shadow.js`):
             * a scene, a depth surface (Clear asks no more, stencil or not),
             * the target's size and the planes.
             * @param {import('../seam/shadow.js').RingWriter} write
             */
            ringState(write){
                const depth = attachedDepth(renderTarget) !== null;
                write.draw((inScene ? DRAW.SCENE : 0) | (depth ? DRAW.DEPTH | DRAW.STENCIL : 0),
                    renderTarget.width, renderTarget.height, 32, 0, 0);
                write.strides(strides);
                write.blocks(visitStateBlocks);
            },

            BeginScene(){
                if (inScene)
                {
                    return D3DERR_SCENE_IN_SCENE;
                }
                inScene = true;
                return D3D_OK;
            },

            EndScene(){
                if (!inScene)
                {
                    return D3DERR_SCENE_NOT_IN_SCENE;
                }
                inScene = false;
                return D3D_OK;
            },

            /**
             * A new target: one with DDSCAPS_3DDEVICE that is not indexed
             * (`renderTargetRefusal`). The reference moves with it: the old
             * target is released, the new one held.
             *
             * @param {any} surface
             * @param {{ unheldDepth?: boolean }} [how]
             */
            SetRenderTarget(surface, how = {}){
                if (!surface)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const hr = renderTargetRefusal(surface);
                const depth = hr === DDERR_INVALIDPIXELFORMAT;
                if (hr !== D3D_OK && !depth)
                {
                    return hr;
                }
                if (surface !== renderTarget)
                {
                    // IDirect3DDevice2 takes a depth buffer as its target with
                    // no reference of its own, and lets one go all the same
                    // (Wine's ddraw2 test_rt_caps).
                    if (!depth || !how.unheldDepth)
                    {
                        surface.addRef();
                    }
                    renderTarget.release();
                    renderTarget = surface;
                    if (renderer && !depth)
                    {
                        targetAdapterFor(surface);
                    }
                }
                return hr;
            },

            /** @param {{ surface?: any }} out */
            GetRenderTarget(out){
                renderTarget.addRef();
                out.surface = renderTarget;
                return D3D_OK;
            },

            /**
             * @param {number} rectCount
             * @param {readonly { x1: number, y1: number, x2: number, y2: number }[] | null} rects
             * @param {number} flags D3DCLEAR
             * @param {number} color
             * @param {number} z
             * @param {number} stencil
             */
            Clear(rectCount, rects, flags, color, z, stencil){
                if ((flags & 7) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                if ((flags & 6) !== 0 && attachedDepth(renderTarget) === null)
                {
                    return DDERR_INVALIDPARAMS;
                }
                // A count with no rectangles clears the whole target (Wine's
                // test_clear_rect_count).
                if (renderer)
                {
                    renderer.clear(model, rectCount > 0 ? (rects ?? []).slice(0, rectCount) : [],
                        flags, color >>> 0, z, stencil);
                }
                return D3D_OK;
            },

            /**
             * @param {number} type D3DTRANSFORMSTATE
             * @param {ArrayLike<number>} matrix
             */
            SetTransform(type, matrix){
                const key = transformStateOf(type);
                if (key === null || !matrix || matrix.length !== 16)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const held = Float32Array.from(matrix);
                if (!recorded('transforms', key, held))
                {
                    transforms.set(key, held);
                }
                return D3D_OK;
            },

            /**
             * @param {number} type @param {{ matrix?: ArrayLike<number>, borrow?: boolean }} out
             */
            GetTransform(type, out){
                const key = transformStateOf(type);
                if (key === null)
                {
                    return DDERR_INVALIDPARAMS;
                }
                // A seam consumes the read-only matrix before returning to the program.
                const matrix = transforms.get(key) ?? IDENTITY;
                out.matrix = out.borrow ? matrix : Float32Array.from(matrix);
                return D3D_OK;
            },

            /**
             * The product is the given matrix times the existing one, as
             * Direct3D documents it ("lpD3DMatrix times" the state) and Wine
             * computes it: the given transform is applied first, inside what
             * was there -- an object's own placement under its parent's.
             *
             * @param {number} type @param {ArrayLike<number>} matrix
             */
            MultiplyTransform(type, matrix){
                const key = transformStateOf(type);
                if (key === null || !matrix || matrix.length !== 16)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const current = transforms.get(key) ?? IDENTITY;
                const product = new Float32Array(16);
                for (let row = 0; row < 4; row++)
                {
                    for (let column = 0; column < 4; column++)
                    {
                        let sum = 0;
                        for (let k = 0; k < 4; k++)
                        {
                            sum += matrix[row * 4 + k] * current[k * 4 + column];
                        }
                        product[row * 4 + column] = sum;
                    }
                }
                transforms.set(key, product);
                return D3D_OK;
            },

            /** @param {Viewport} value */
            SetViewport(value){
                if (!value || !(value.Width > 0) || !(value.Height > 0)
                    || value.X < 0 || value.Y < 0
                    || value.X + value.Width > renderTarget.width
                    || value.Y + value.Height > renderTarget.height)
                {
                    return DDERR_INVALIDPARAMS;
                }
                viewport = viewportOf(value);
                return D3D_OK;
            },

            /** @param {{ viewport?: Viewport }} out */
            GetViewport(out){
                const rect = viewport.rect;
                out.viewport = {
                    X: rect.x,
                    Y: rect.y,
                    Width: rect.width,
                    Height: rect.height,
                    MinZ: rect.minDepth,
                    MaxZ: rect.maxDepth,
                };
                return D3D_OK;
            },

            /** @param {Material} value */
            SetMaterial(value){
                if (!value)
                {
                    return DDERR_INVALIDPARAMS;
                }
                writeMaterial(material, value);
                materialVersion++;
                if (material.Power !== 0)
                {
                    processedPower = material.Power;
                }
                return D3D_OK;
            },

            /** @param {{ material?: Material }} out */
            GetMaterial(out){
                out.material = copyMaterial(material);
                return D3D_OK;
            },

            /** @param {number} index @param {Light} light */
            SetLight(index, light){
                if (!light)
                {
                    return DDERR_INVALIDPARAMS;
                }
                // Wine's d3d LightTest: a point, a spot or a direction, and the first two fade
                // by no negative constant.
                if (!legacy && (!(light.Type >= 1 && light.Type <= D3DLIGHTTYPE.DIRECTIONAL)
                    || (light.Type !== D3DLIGHTTYPE.DIRECTIONAL
                        && light.Attenuation0 < 0)))
                {
                    return DDERR_INVALIDPARAMS;
                }
                const existing = lights.get(index);
                if (existing)
                {
                    writeLight(existing.light, light);
                }
                else
                {
                    lights.set(index, { light: copyLight(light), enabled: false });
                }
                return D3D_OK;
            },

            /** @param {number} index @param {{ light?: Light }} out */
            GetLight(index, out){
                const entry = lights.get(index);
                if (!entry)
                {
                    return DDERR_INVALIDPARAMS;
                }
                out.light = copyLight(entry.light);
                return D3D_OK;
            },

            /** @param {number} index @param {boolean} enable */
            LightEnable(index, enable){
                const entry = lights.get(index) ?? { light: defaultLight(), enabled: false };
                entry.enabled = enable === true;
                lights.set(index, entry);
                return D3D_OK;
            },

            /** @param {number} index @param {{ enabled?: boolean }} out */
            GetLightEnable(index, out){
                const entry = lights.get(index);
                if (!entry)
                {
                    return DDERR_INVALIDPARAMS;
                }
                out.enabled = entry.enabled;
                return D3D_OK;
            },

            /** @param {number} state @param {number} value */
            SetRenderState(state, value){
                if (!isProgramState(state))
                {
                    return DDERR_INVALIDPARAMS;
                }
                if (recorded('renderStates', state, value >>> 0))
                {
                    return D3D_OK;
                }
                renderStates.set(state, value >>> 0);
                if (LEGACY_SAMPLER_STATES.has(state))
                {
                    services.divergence?.('Direct3D 7', 'the texture filter, address and border'
                        + ' render states of the earlier interfaces (D3DRENDERSTATE_TEXTUREMAG,'
                        + ' TEXTUREMIN, TEXTUREADDRESS, TEXTUREADDRESSU and V, BORDERCOLOR) are'
                        + ' kept and not applied on IDirect3DDevice7: its stage states are what'
                        + ' draws');
                }
                return D3D_OK;
            },

            /** @param {number} state @param {{ value?: number }} out */
            GetRenderState(state, out){
                if (!isProgramState(state))
                {
                    return DDERR_INVALIDPARAMS;
                }
                out.value = renderStates.get(state);
                return D3D_OK;
            },

            /**
             * @param {number} stage
             * @param {any} surface  A DirectDraw surface, or null to unbind.
             * @param {{ unheld?: boolean }} [how]  Bound without a reference, as
             *     D3DRENDERSTATE_TEXTUREHANDLE binds one (Wine's ddraw2
             *     test_texturemapblend): it is bound while it lives.
             */
            SetTexture(stage, surface, how = {}){
                if (stage < 0 || stage >= STAGE_COUNT)
                {
                    return DDERR_INVALIDPARAMS;
                }
                if (!legacy && surface && notTexture(surface))
                {
                    surface = null;
                }
                const previous = textures.get(stage);
                const held = !unheldStages.has(stage);
                if (previous === surface && held === !how.unheld)
                {
                    return D3D_OK;
                }
                // Binding owns, in this version: the device holds the texture
                // until it is unbound or replaced.
                if (surface)
                {
                    if (!how.unheld)
                    {
                        surface.addRef();
                    }
                    textures.set(stage, surface);
                }
                else
                {
                    textures.delete(stage);
                }
                if (surface && how.unheld)
                {
                    unheldStages.add(stage);
                }
                else
                {
                    unheldStages.delete(stage);
                }
                if (previous && held)
                {
                    previous.release();
                }
                return D3D_OK;
            },

            /** @param {number} stage @param {{ surface?: any }} out */
            GetTexture(stage, out){
                const surface = boundAt(stage);
                if (surface)
                {
                    surface.addRef();
                }
                out.surface = surface;
                return D3D_OK;
            },

            /** @param {number} stage @param {number} type @param {number} value */
            SetTextureStageState(stage, type, value){
                if (stage < 0 || stage >= STAGE_COUNT || type < 1 || type > D3DTSS_MAX)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const states = stageStatesFor(stage);
                // D3DTSS_ADDRESS sets both directions at once (d3dtypes.h).
                const both = type === D3DTSS_ADDRESS;
                const last = both ? D3DTSS.ADDRESSV : type;
                if (!states.has(last) || (both && !states.has(D3DTSS.ADDRESSU)))
                {
                    return DDERR_INVALIDPARAMS;
                }
                for (let each = both ? D3DTSS.ADDRESSU : last; each <= last; each++)
                {
                    const stored = FILTER_NUMBERING[each]?.stored(value >>> 0) ?? value >>> 0;
                    if (!recorded('stageStates', (stage << 8) | each, stored))
                    {
                        states.set(each, stored);
                    }
                }
                return D3D_OK;
            },

            /** @param {number} stage @param {number} type @param {{ value?: number }} out */
            GetTextureStageState(stage, type, out){
                if (stage < 0 || stage >= STAGE_COUNT || type < 1 || type > D3DTSS_MAX)
                {
                    return DDERR_INVALIDPARAMS;
                }
                // Both directions as one: answered with U's.
                type = type === D3DTSS_ADDRESS ? D3DTSS.ADDRESSU : type;
                const states = stageStatesFor(stage);
                if (!states.has(type))
                {
                    return DDERR_INVALIDPARAMS;
                }
                const stored = /** @type {number} */ (states.get(type));
                out.value = FILTER_NUMBERING[type]?.read(stored) ?? stored;
                return D3D_OK;
            },

            /**
             * One pass when the combiner draws the cascade.
             *
             * @param {{ passes?: number }} out  Written only on success.
             */
            ValidateDevice(out){
                const hr = validateStages(stageStatesFor, STAGE_COUNT);
                if (hr === D3D_OK)
                {
                    out.passes = 1;
                }
                return hr;
            },

            PreLoad(){
                return D3D_OK;
            },

            /** @param {{ flags: number, status: number, extents: number[] }} status */
            SetClipStatus(status){
                clipStatus = { ...status, extents: [...status.extents] };
                return D3D_OK;
            },

            /** @param {{ status?: any }} out */
            GetClipStatus(out){
                out.status = { ...clipStatus, extents: [...clipStatus.extents] };
                return D3D_OK;
            },

            /** @param {number} index @param {number[]} plane */
            SetClipPlane(index, plane){
                if (index < 0 || index >= 32 || !plane || plane.length !== 4)
                {
                    return DDERR_INVALIDPARAMS;
                }
                clipPlanes.set(index, [...plane]);
                return D3D_OK;
            },

            /**
             * What ProcessVertices reads of this device.
             *
             * @returns {import('./process.js').ProcessingState}
             */
            processingState(){
                return {
                    transforms,
                    viewport: viewport.rect,
                    renderStates,
                    lit: (renderStates.get(D3DRENDERSTATE.LIGHTING) ?? 0) !== 0,
                    normalsByWorld: legacy,
                    lights: [...lights.values()].filter(entry=>entry.enabled)
                        .map(entry=>entry.light),
                    // A material of no shininess highlights by the last power
                    // that was not zero (Wine's ddraw7 test_specular_lighting).
                    material: material.Power === 0 ? { ...material, Power: processedPower }
                        : material,
                };
            },

            /**
             * Where each sphere lies against the six sides of the view volume
             * and the user clip planes enabled, as D3DSTATUS bits: a plane the
             * sphere crosses or lies beyond sets its union bit (D3DCLIP_*), and
             * one it lies wholly beyond its intersection bit too, twelve places
             * up. The volume's sides come out of world, view and projection
             * together, a user plane out of the world transform alone.
             *
             * IDirect3DDevice3 asks for D3DVIS bits instead: two a side, from
             * left at bit 2 up to far, crossing or wholly beyond, and the
             * frustum as a whole in the lowest two; it counts a sphere that
             * touches a side as crossing it (Wine's ddraw4
             * test_compute_sphere_visibility).
             *
             * @param {readonly number[][]} centers @param {readonly number[]} radii
             * @param {{ results?: number[] }} out
             * @param {boolean} [visibility]  D3DVIS bits, as the third generation answers
             */
            ComputeSphereVisibility(centers, radii, out, visibility = false){
                const world = transforms.get(transformStateOf(D3DTRANSFORMSTATE.WORLD) ?? 0)
                    ?? IDENTITY;
                const all = multiplyMatrices(multiplyMatrices(world,
                    transforms.get(D3DTRANSFORMSTATE.VIEW) ?? IDENTITY),
                transforms.get(D3DTRANSFORMSTATE.PROJECTION) ?? IDENTITY);
                /** @param {ArrayLike<number>} m @param {number} c */
                const column = (m, c)=>[m[c], m[4 + c], m[8 + c], m[12 + c]];
                /** @param {number[]} a @param {number[]} b @param {number} sign */
                const combine = (a, b, sign)=>a.map((value, k)=>value + sign * b[k]);
                const [x, y, z, w] = [0, 1, 2, 3].map(c=>column(all, c));
                // Left, right, top, bottom, front, back: D3DCLIP_LEFT up to _BACK.
                /** @type {(number[] | null)[]} */
                const planes = [
                    combine(w, x, 1), combine(w, x, -1), combine(w, y, -1), combine(w, y, 1),
                    z, combine(w, z, -1),
                ];
                const enabled = renderStates.get(D3DRENDERSTATE_CLIPPLANEENABLE) ?? 0;
                for (let index = 0; index < USER_CLIP_PLANES; index++)
                {
                    if ((enabled & (1 << index)) !== 0)
                    {
                        // A plane in world space tests a point in model space
                        // as the world matrix times the plane.
                        const p = clipPlanes.get(index) ?? [0, 0, 0, 0];
                        planes.push([0, 1, 2, 3].map(row=>world[row * 4] * p[0]
                            + world[row * 4 + 1] * p[1] + world[row * 4 + 2] * p[2]
                            + world[row * 4 + 3] * p[3]));
                    }
                    else
                    {
                        planes.push(null);
                    }
                }
                out.results = centers.map((center, sphere)=>{
                    const radius = radii[sphere];
                    let result = 0;
                    planes.forEach((plane, bit)=>{
                        if (!plane)
                        {
                            return;
                        }
                        const length = Math.hypot(plane[0], plane[1], plane[2]) || 1;
                        const distance = (plane[0] * center[0] + plane[1] * center[1]
                            + plane[2] * center[2] + plane[3]) / length;
                        if (visibility && Math.abs(distance) <= radius)
                        {
                            result |= 1 << bit;
                        }
                        else if (visibility ? distance <= -radius : distance < -radius)
                        {
                            result |= (1 << bit) | (1 << (bit + 12));
                        }
                        else if (distance < radius)
                        {
                            result |= 1 << bit;
                        }
                    });
                    return (visibility ? visibilityOf(result) : result) >>> 0;
                });
                return D3D_OK;
            },

            /** @param {number} index @param {{ plane?: number[] }} out */
            GetClipPlane(index, out){
                if (index < 0 || index >= 32)
                {
                    return DDERR_INVALIDPARAMS;
                }
                out.plane = [...(clipPlanes.get(index) ?? [0, 0, 0, 0])];
                return D3D_OK;
            },

            // --- state blocks ---

            BeginStateBlock(){
                if (recording)
                {
                    return D3DERR_INBEGINSTATEBLOCK;
                }
                recording = emptyBlock();
                return D3D_OK;
            },

            /** @param {{ handle?: number }} out */
            EndStateBlock(out){
                if (!recording)
                {
                    return D3DERR_NOTINBEGINSTATEBLOCK;
                }
                const handle = nextBlock++;
                stateBlocks.set(handle, recording);
                recording = null;
                out.handle = handle;
                return D3D_OK;
            },

            /** @param {number} handle */
            ApplyStateBlock(handle){
                if (recording)
                {
                    return D3DERR_INBEGINSTATEBLOCK;
                }
                const block = stateBlocks.get(handle);
                if (!block)
                {
                    return D3DERR_INVALIDSTATEBLOCK;
                }
                applyBlock(block);
                return D3D_OK;
            },

            /**
             * The block's states take their current values; which states it
             * holds does not change.
             *
             * @param {number} handle
             */
            CaptureStateBlock(handle){
                if (recording)
                {
                    return D3DERR_INBEGINSTATEBLOCK;
                }
                const block = stateBlocks.get(handle);
                if (!block)
                {
                    return D3DERR_INVALIDSTATEBLOCK;
                }
                for (const state of block.renderStates.keys())
                {
                    block.renderStates.set(state, renderStates.get(state) ?? 0);
                }
                for (const key of block.stageStates.keys())
                {
                    block.stageStates.set(key, stageStatesFor(key >>> 8).get(key & 0xff) ?? 0);
                }
                for (const type of block.transforms.keys())
                {
                    block.transforms.set(type, Float32Array.from(transforms.get(type) ?? IDENTITY));
                }
                return D3D_OK;
            },

            /** @param {number} handle */
            DeleteStateBlock(handle){
                return stateBlocks.delete(handle) ? D3D_OK : D3DERR_INVALIDSTATEBLOCK;
            },

            /**
             * A block of every state of one kind, captured as it stands now.
             * Pixel state is the render and stage states, vertex state the
             * transforms; all is both.
             *
             * @param {number} type D3DSBT
             * @param {{ handle?: number }} out
             */
            CreateStateBlock(type, out){
                if (recording)
                {
                    return D3DERR_INBEGINSTATEBLOCK;
                }
                if (!/** @type {number[]} */ (Object.values(D3DSBT)).includes(type))
                {
                    return DDERR_INVALIDPARAMS;
                }
                const block = emptyBlock();
                if (type !== D3DSBT.VERTEXSTATE)
                {
                    for (const [state, value] of renderStates)
                    {
                        block.renderStates.set(state, value);
                    }
                    for (let stage = 0; stage < STAGE_COUNT; stage++)
                    {
                        for (const [tss, value] of stageStatesFor(stage))
                        {
                            block.stageStates.set((stage << 8) | tss, value);
                        }
                    }
                }
                if (type !== D3DSBT.PIXELSTATE)
                {
                    for (const [key, matrix] of transforms)
                    {
                        block.transforms.set(key, Float32Array.from(matrix));
                    }
                }
                const handle = nextBlock++;
                stateBlocks.set(handle, block);
                out.handle = handle;
                return D3D_OK;
            },

            // --- drawing ---

            /**
             * Vertices by pointer: the bytes, as the seam read them.
             *
             * @param {number} type
             * @param {number} fvf
             * @param {import('../internal/guest-span.js').ByteSource} vertices
             * @param {number} vertexCount
             */
            DrawPrimitive(type, fvf, vertices, vertexCount){
                const primitiveCount = primitiveCountOf(type, vertexCount);
                const hr = drawPreconditions(type, fvf, primitiveCount, vertexCount);
                if (hr !== D3D_OK || vertexCount === 0)
                {
                    return hr;
                }
                const stride = decodeFvf(fvf).stride;
                if (!vertices || vertices.length < vertexCount * stride)
                {
                    return DDERR_INVALIDPARAMS;
                }
                drawNumber++;
                drawFvf = fvf;
                drawnWith(fvf, stride);
                renderer?.drawPrimitiveUp(model, type, primitiveCount, vertices, stride);
                return D3D_OK;
            },

            /**
             * @param {number} type
             * @param {number} fvf
             * @param {import('../internal/guest-span.js').ByteSource} vertices
             * @param {number} vertexCount
             * @param {import('../internal/guest-span.js').ByteSource} indices  16-bit, as D3D7's are.
             * @param {number} indexCount
             */
            DrawIndexedPrimitive(type, fvf, vertices, vertexCount, indices, indexCount){
                const primitiveCount = primitiveCountOf(type, indexCount);
                const hr = drawPreconditions(type, fvf, primitiveCount, indexCount);
                // Indices into no vertices draw nothing, whatever the arrays
                // are (test_draw_primitive: a null array of none, indexed).
                if (hr !== D3D_OK || indexCount === 0 || vertexCount === 0)
                {
                    return hr;
                }
                const stride = decodeFvf(fvf).stride;
                if (!vertices || !indices || vertices.length < vertexCount * stride
                    || indices.length < indexCount * 2)
                {
                    return DDERR_INVALIDPARAMS;
                }
                drawNumber++;
                drawFvf = fvf;
                renderer?.drawIndexedPrimitiveUp(model, type, vertexCount, primitiveCount,
                    indices, D3DFMT_INDEX.INDEX16, vertices, stride);
                return D3D_OK;
            },

            /**
             * @param {number} type
             * @param {any} buffer   A vertex buffer this object made.
             * @param {number} startVertex
             * @param {number} vertexCount
             * @param {number} [clipped]  Non-zero for a buffer transformed with
             *     D3DVOP_CLIP and drawn without D3DDP_DONOTCLIP, as the seam knows it.
             */
            DrawPrimitiveVB(type, buffer, startVertex, vertexCount, clipped = 0){
                const primitiveCount = primitiveCountOf(type, vertexCount);
                const hr = buffer
                    ? drawPreconditions(type, buffer.fvf, primitiveCount, vertexCount)
                    : DDERR_INVALIDPARAMS;
                if (hr !== D3D_OK || vertexCount === 0)
                {
                    return hr;
                }
                if (buffer.locked || startVertex + vertexCount > buffer.numVertices)
                {
                    return DDERR_INVALIDPARAMS;
                }
                drawNumber++;
                drawFvf = buffer.fvf;
                stream.buffer = buffer;
                stream.stride = buffer.stride;
                clipsTransformed = clipped !== 0
                    && (renderStates.get(D3DRENDERSTATE.CLIPPING) ?? 1) !== 0;
                renderer?.drawPrimitive(model, type, startVertex, primitiveCount);
                clipsTransformed = false;
                return D3D_OK;
            },

            /**
             * Indices by pointer and vertices in a buffer. The indices are the
             * program's array, read through the scratch record whose address
             * is set to it for the duration of the lock -- or their bytes, as
             * the command ring copies them.
             *
             * @param {number} type
             * @param {any} buffer
             * @param {number} startVertex
             * @param {number} vertexCount
             * @param {number | import('../internal/guest-span.js').ByteSource} indices
             * @param {number} indexCount
             * @param {number} [clipped]  As DrawPrimitiveVB takes it.
             */
            DrawIndexedPrimitiveVB(
                type, buffer, startVertex, vertexCount, indices, indexCount, clipped = 0,
            )
            {
                const primitiveCount = primitiveCountOf(type, indexCount);
                const hr = buffer
                    ? drawPreconditions(type, buffer.fvf, primitiveCount, indexCount)
                    : DDERR_INVALIDPARAMS;
                if (hr !== D3D_OK || indexCount === 0)
                {
                    return hr;
                }
                const bytes = typeof indices === 'number' ? null : indices;
                const address = typeof indices === 'number' ? indices : 0;
                if (buffer.locked || (bytes ? bytes.length < indexCount * 2 : address === 0)
                    || startVertex + vertexCount > buffer.numVertices)
                {
                    return DDERR_INVALIDPARAMS;
                }
                drawNumber++;
                drawFvf = buffer.fvf;
                stream.buffer = buffer;
                stream.stride = buffer.stride;
                baseVertexIndex = startVertex;
                if (renderer)
                {
                    if (indexCount * 2 > indexScratch.length)
                    {
                        indexScratch.length = indexCount * 2;
                    }
                    indexScratch.base = address;
                    renderer.lockBuffer(indexScratch, 0, indexCount * 2, D3DLOCK.DISCARD);
                    renderer.unlockBuffer(indexScratch, bytes ?? undefined);
                    clipsTransformed = clipped !== 0
                        && (renderStates.get(D3DRENDERSTATE.CLIPPING) ?? 1) !== 0;
                    renderer.drawIndexedPrimitive(model, type, 0, primitiveCount);
                    clipsTransformed = false;
                }
                return D3D_OK;
            },

            /**
             * Shows the texture drawn at an address. Called by the presenter
             * when a DirectDraw flip or blit puts that address on the screen.
             *
             * @param {number} buffer
             * @returns {Promise<void> | undefined} settled once the frame is on the queue
             */
            present(buffer){
                presenting = buffer;
                return renderer?.present(model);
            },

            // What DirectDraw tells the device of its surfaces, as calls: what
            // a device drawn elsewhere is told the same things through.
            /** @param {number} buffer */
            Present: buffer=>device.present(buffer),
            DepthFilled: depthFilled,
            ReadBack: readBack,
            PixelsWritten: written,
            sampled,

            /** Settled when every presented frame has reached the backend. */
            idle(){
                return renderer ? renderer.idle() : Promise.resolve();
            },

            diagnostics(){
                return renderer ? renderer.diagnostics() : null;
            },
        };

        services.attachRust?.(services, device, target, attachedDepth, ddraw, legacy);
        return device;
    }
}

/** A state block with nothing in it yet. */
function emptyBlock(){
    return {
        /** @type {Map<number, number>} */
        renderStates: new Map(),
        /** @type {Map<number, number>} */
        stageStates: new Map(),
        /** @type {Map<number, Float32Array>} */
        transforms: new Map(),
    };
}

/**
 * The depth buffer attached to a target, if one is.
 *
 * @param {any} surface
 * @returns {any | null}
 */
function attachedDepth(surface){
    const found = surface.getAttachedSurface(DDSCAPS_ZBUFFER);
    if (found.hr !== D3D_OK || !found.surface)
    {
        return null;
    }
    // The walk took a reference this layer does not keep.
    found.surface.release();
    return found.surface;
}
