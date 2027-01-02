/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectDraw's object model: what exists, who owns whom, and when it dies.
 *
 * Nothing here draws. Every method is about state a program can observe
 * without a single pixel moving -- a reference count, an error code, which
 * surface a walk arrives at next -- because that is the part that is cheap to
 * get right while writing and expensive to retrofit underneath a renderer.
 *
 * Four rules are worth stating up front, because each one contradicts what a
 * reader would otherwise assume:
 *
 * - **The interface generations do not share a reference count.** Query
 *   IDirectDraw, IDirectDraw2, IDirectDraw4 and IDirectDraw7 from one object
 *   and each has a count of one. This breaks the COM rule that an object has
 *   a single count, and it is the biggest trap in the API: releasing "the"
 *   object releases one generation and leaves the other three alive. The
 *   object dies when every generation that was ever handed out is at zero.
 * - **IDirectDrawX and IDirect3DX are the same count.** Querying IDirect3D7
 *   raises IDirectDraw7's count, and an AddRef through either raises what the
 *   other reads back. The older Direct3D interfaces bind instead to whichever
 *   IDirectDraw generation queried one first, and stay bound to it.
 * - **Creating a surface or a palette takes a reference on the ddraw object,
 *   but only through the two newer generations.** IDirectDraw and
 *   IDirectDraw2 hand back a surface without raising anything, so a program
 *   written against them can release the ddraw object and keep drawing. This
 *   is a version difference, not an oversight to normalise away.
 * - **A palette is owned by the surface it is set on, not the other way
 *   round.** SetPalette raises the palette's count and leaves the surface's
 *   alone; releasing the surface detaches the palette and lowers it again.
 *
 * The flip chain is stored as a forward link per surface and no backward one
 * at the end. Walking the attached surfaces from the last back buffer still
 * arrives at the front -- the loop closes -- but it closes because the walk
 * knows where the head is, not because a link points there. A stored closing
 * link would be a reference the front could never shed, and the front's own
 * release is what destroys the chain.
 */

import { SmallMap } from '../../../system/small.js';
import {
    CLASS_E_NOAGGREGATION,
    DDCKEY_COLORSPACE,
    DDCKEY_DESTBLT,
    DDCKEY_SRCBLT,
    DDERR_CANNOTATTACHSURFACE,
    DDERR_CANNOTDETACHSURFACE,
    DDERR_CANTCREATEDC,
    DDERR_DCALREADYCREATED,
    DDERR_CLIPPERISUSINGHWND,
    DDERR_EXCLUSIVEMODEALREADYSET,
    DDERR_HWNDALREADYSET,
    DDERR_NOFOCUSWINDOW,
    DDERR_WRONGMODE,
    DDERR_INVALIDCAPS,
    DDERR_INVALIDPIXELFORMAT,
    DDERR_OUTOFMEMORY,
    DDERR_INVALIDMODE,
    DDERR_INVALIDOBJECT,
    DDERR_INVALIDPARAMS,
    DDERR_INVALIDSURFACETYPE,
    DDERR_NOCLIPPERATTACHED,
    DDERR_NOCOLORKEY,
    DDERR_NOCOLORKEYHW,
    DDERR_NOCOOPERATIVELEVELSET,
    DDERR_NODC,
    DDERR_NOEXCLUSIVEMODE,
    DDERR_NOPALETTEATTACHED,
    DDERR_NOTFLIPPABLE,
    DDERR_NOTFOUND,
    DDERR_NOTLOCKED,
    DDERR_NOTONMIPMAPSUBLEVEL,
    DDERR_SURFACEALREADYATTACHED,
    DDERR_SURFACEBUSY,
    DDERR_SURFACELOST,
    DDERR_SURFACENOTATTACHED,
    DDPCAPS_1BIT,
    DDPCAPS_ALPHA,
    DDPCAPS_2BIT,
    DDPCAPS_4BIT,
    DDPCAPS_PRIMARYSURFACE,
    DDPF_FOURCC,
    DXT_CODES,
    DDPF_PALETTEINDEXED8,
    DDPF_RGB,
    DDPF_STENCILBUFFER,
    DDPF_ZBUFFER,
    DDSCAPS2_D3DTEXTUREMANAGE,
    DDSCAPS2_MIPMAPSUBLEVEL,
    DDSCAPS2_CUBEMAP,
    DDSCAPS2_CUBEMAP_ALLFACES,
    DDSCAPS2_CUBEMAP_POSITIVEX,
    DDSCAPS2_TEXTUREMANAGE,
    DDSCAPS_BACKBUFFER,
    DDSCAPS_COMPLEX,
    DDSCAPS_FLIP,
    DDSCAPS_FRONTBUFFER,
    DDSCAPS_PRIMARYSURFACE,
    DDSCAPS_SYSTEMMEMORY,
    DDSCAPS_ALLOCONLOAD,
    DDSCAPS_TEXTURE,
    DDSCAPS_VIDEOMEMORY,
    DDSCAPS_VISIBLE,
    DDSCAPS_ZBUFFER,
    DDSCL_ALLOWMODEX,
    DDSCL_ALLOWREBOOT,
    DDSCL_CREATEDEVICEWINDOW,
    DDSCL_EXCLUSIVE,
    DDSCL_FPUPRESERVE,
    DDSCL_FPUSETUP,
    DDSCL_FULLSCREEN,
    DDSCL_MULTITHREADED,
    DDSCL_NORMAL,
    DDSCL_SETDEVICEWINDOW,
    DDSCL_SETFOCUSWINDOW,
    DDSD_BACKBUFFERCOUNT,
    DDSD_CAPS,
    DDSD_HEIGHT,
    DDSD_LINEARSIZE,
    DDSD_LPSURFACE,
    DDSD_MIPMAPCOUNT,
    DDSD_PITCH,
    DDSD_PIXELFORMAT,
    DDSD_WIDTH,
    DDSD_ZBUFFERBITDEPTH,
    DDLOCK_READONLY,
    DD_OK,
    E_NOINTERFACE,
    DDPF_PALETTEINDEXED_ANY,
    DDPCAPS_ALLOW256,
} from './constants.js';
import {
    acceptsMalformedLockRect,
    backBufferCaps,
    mipLevelCount,
    validateSurfaceCaps,
    validateSurfaceSize,
} from './caps.reference.fixture.js';
import { bytesPerPixel } from './structs.js';
import { createRoom } from '../internal/room.js';

/**
 * A DXTn surface's row: one row of 4x4 blocks, eight bytes a block for DXT1
 * and sixteen for the others, as a lock hands it out and a loader writes the
 * blocks row after row. Null for a format that is not block-compressed.
 *
 * @param {import('./structs.js').PixelFormatFields} format @param {number} width
 * @returns {number | null}
 */
function blockRowBytes(format, width){
    if ((format.flags & DDPF_FOURCC) === 0)
    {
        return null;
    }
    // By name: the codes are four letters, and a range of their numbers
    // takes in others -- 'YUY2' lies between 'DXT1' and 'DXT5'.
    const code = format.fourCC >>> 0;
    if (!DXT_CODES.includes(code))
    {
        return null;
    }
    return Math.max(1, Math.ceil(width / 4)) * (code === 0x31545844 ? 8 : 16);
}

/** @param {number} value @param {number} to  a power of two @returns {number} */
const align = (value, to)=>(value + to - 1) & ~(to - 1);

/**
 * An uncompressed surface's row: whole bytes a pixel, or, for pixels of 1, 2
 * or 4 bits, the bytes they share -- the pitch a lock hands out and a program
 * writes its rows by. A format of no bit count is a byte a pixel.
 *
 * @param {import('./structs.js').PixelFormatFields} format @param {number} width
 * @param {number} bpp  its bytes a pixel, 0 for none
 */
function rowBytes(format, width, bpp){
    const bits = format.bitCount >>> 0;
    if (bits > 0 && bits < 8)
    {
        return Math.ceil((width * bits) / 8);
    }
    return width * (bpp > 0 ? bpp : 1);
}

/** The four IDirectDraw generations, in the order they were introduced. */
const DDRAW_INTERFACES = Object.freeze(
    ['IDirectDraw', 'IDirectDraw2', 'IDirectDraw4', 'IDirectDraw7']);

/** Which generation a version number names. */
const GENERATION_OF = Object.freeze({
    1: 'IDirectDraw',
    2: 'IDirectDraw2',
    4: 'IDirectDraw4',
    7: 'IDirectDraw7',
});

/**
 * The generations whose count a surface or palette takes a reference on. The
 * two older ones create without owning.
 */
const OWNING_GENERATIONS = Object.freeze(new Set(['IDirectDraw4', 'IDirectDraw7']));

/** The three Direct3D interfaces that predate IDirect3D7 and behave alike. */
const LEGACY_D3D = Object.freeze(new Set(['IDirect3D', 'IDirect3D2', 'IDirect3D3']));

/**
 * The reference counting every child object shares. `destroy` runs once,
 * when the last reference goes, and is where a child sheds what it holds.
 *
 * Callers hold this record and expose `refCount` over it rather than
 * spreading it in: a getter copied by a spread becomes a frozen number,
 * and every count in the model would then read as one forever.
 */
class CountedLife {
    #destroy;

    /** @param {() => void} destroy */
    constructor(destroy){
        this.count = 1;
        this.dead = false;
        this.#destroy = destroy;
    }

    addRef(){
        this.count++;
        return this.count;
    }

    release(){
        if (this.dead)
        {
            return 0;
        }
        this.count--;
        if (this.count > 0)
        {
            return this.count;
        }
        this.end();
        return 0;
    }

    end(){
        if (!this.dead)
        {
            this.count = 0;
            this.dead = true;
            this.#destroy();
        }
    }
}

/**
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * @typedef {Object} ColorKey
 * @property {number} low
 * @property {number} high
 */

/**
 * @typedef {Object} SurfaceRequest
 * @property {number} flags       dwFlags, saying which of the rest was filled in.
 * @property {number} caps
 * @property {number} [caps2]
 * @property {number} [width]
 * @property {number} [height]
 * @property {number} [backBufferCount]
 * @property {number} [mipMapCount]      dwMipMapCount, when DDSD_MIPMAPCOUNT names it.
 * @property {number} [zBufferBitDepth]  dwZBufferBitDepth, in the older layout.
 * @property {import("./structs.js").PixelFormatFields} [pixelFormat]
 * @property {ColorKey} [srcColorKey]   ddckCKSrcBlt, when DDSD_CKSRCBLT names it.
 * @property {ColorKey} [destColorKey]  ddckCKDestBlt, when DDSD_CKDESTBLT names it.
 * @property {number} [pitch]           lPitch, when DDSD_PITCH names it.
 * @property {number} [surfacePointer]  lpSurface, when DDSD_LPSURFACE names it.
 */

/** The fields SetSurfaceDesc may name; lpSurface has to be among them. */
const SETTABLE_FIELDS = DDSD_LPSURFACE | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PITCH | DDSD_PIXELFORMAT
    | DDSD_CAPS;

/**
 * The depth buffer DDSD_ZBUFFERBITDEPTH makes: depth only, at that many bits,
 * and 24 of them in a 32-bit pixel whose top byte is unused (X8D24), which is
 * how a program that asked for 24 steps through it (Wine's ddraw2
 * test_depth_readback: 16, 24 and 32 bits with masks 0xffff, 0xffffff and
 * 0xffffffff, read four bytes apart above 16).
 *
 * @param {number} bitDepth
 * @returns {import("./structs.js").PixelFormatFields}
 */
function depthFormatOfBitDepth(bitDepth){
    return {
        size: 0x20,
        flags: DDPF_ZBUFFER,
        fourCC: 0,
        bitCount: bitDepth === 24 ? 32 : bitDepth,
        redMask: 0,
        greenMask: 0xffffffff >>> (32 - bitDepth),
        blueMask: 0,
        alphaMask: 0,
    };
}

/**
 * The pixel format of a depth buffer asked for by bit depth alone, which is
 * how the older descriptor describes one: a depth of sixteen is depth only,
 * thirty-two is twenty-four bits of depth and eight of stencil, the way the
 * hardware of the era laid them out.
 *
 * @param {number} bitDepth
 * @returns {import("./structs.js").PixelFormatFields}
 */
export function depthFormatForDepth(bitDepth){
    const stencil = bitDepth === 32 ? 8 : 0;
    return {
        size: 0x20,
        // A format with stencil says so: a program picks its depth buffer by
        // the flag, and without it found no stencil to use.
        flags: DDPF_ZBUFFER | (stencil === 0 ? 0 : DDPF_STENCILBUFFER),
        fourCC: 0,
        bitCount: bitDepth,
        redMask: stencil,
        greenMask: stencil === 0 ? 0xffffffff >>> (32 - bitDepth) : 0x00ffffff,
        blueMask: stencil === 0 ? 0 : 0xff000000,
        alphaMask: 0,
    };
}

/**
 * The three child objects, written out rather than inferred. A surface refers
 * to other surfaces -- the one behind it in a flip chain, the depth buffer
 * attached to it -- so its type cannot be read off its own construction.
 *
 * @typedef {Object} Palette
 * @property {number} refCount
 * @property {boolean} destroyed
 * @property {() => number} addRef
 * @property {() => number} release
 * @property {number} caps
 * @property {number[]} entries
 * @property {number[]} pixels
 *     The entries as the pixels a drawing surface holds, kept up to date in
 *     place, so a device context given this array sees every later SetEntries.
 * @property {(on: boolean) => void} markPrimary
 * @property {(start: number, values: readonly number[]) => number} setEntries
 * @property {(start: number, count: number) => { hr: number, entries: number[] }} getEntries
 *
 * @typedef {Object} Clipper
 * @property {number} refCount
 * @property {boolean} destroyed
 * @property {() => number} addRef
 * @property {() => number} release
 * @property {Rect[]} clipList
 * @property {(rects: Rect[] | null) => number} setClipList
 * @property {boolean} listed  Whether it has a list of its own.
 * @property {number} window
 * @property {(handle: number) => number} setHWnd
 * @property {() => boolean} isClipListChanged
 *
 * @typedef {Object} LockResult
 * @property {number} hr
 * @property {number | null} surfacePointer  Null on every failure, without exception.
 * @property {number} pitch
 *
 * @typedef {Object} Surface
 * @property {number} refCount  Every interface's references together.
 * @property {boolean} destroyed
 * @property {any} directDraw  The DirectDraw object that made it.
 * @property {(key?: string) => number} addRef  Through an interface (`surfaceCountOf`).
 * @property {(key?: string) => number} release
 * @property {(key: string) => number | undefined} refusal
 * @property {(key: string) => boolean} supports
 * @property {(key: string) => void} handedAs  A reference the model took, handed out as `key`.
 * @property {number} caps
 * @property {number} caps2
 * @property {number} width
 * @property {number} height
 * @property {number} pitch
 * @property {import("./structs.js").PixelFormatFields} pixelFormat
 * @property {number} backBufferCount
 * @property {number} mipMapCount     Levels from this one down; zero off a mip chain.
 * @property {Surface | null} mipNext The next smaller level.
 * @property {number} version  the IDirectDraw version it was made through
 * @property {() => void} goWithTop
 * @property {Surface | null} mipAbove The level it is the next smaller of.
 * @property {(next: Surface | null) => void} setMipNext
 * @property {(faces: Surface[]) => void} setFaces  A cube map's other faces, on its first.
 * @property {number} buffer          The pixels this surface currently shows.
 * @property {boolean} implicit       Created as part of a complex surface.
 * @property {Palette | null} palette
 * @property {Clipper | null} clipper
 * @property {number} bytesPerPixel
 * @property {boolean} locked
 * @property {number | null} dc
 * @property {() => void} present
 * @property {(rect: Rect | null, value: number) => void} depthFilled
 * @property {(rect: Rect | null, value: number) => boolean} colorFilled  whether whoever
 *           keeps its pixels on the GPU filled them there, the guest bytes left to read
 *           back when a program reads them
 * @property {(which: number, key: ColorKey | null) => number} setColorKey
 * @property {(which: number) => { hr: number, key: ColorKey | null }} getColorKey
 * @property {() => number} uniquenessValue
 * @property {() => void} changeUniquenessValue
 * @property {Surface | null} flipNext
 * @property {Surface | null} flipPrev
 * @property {(value: number) => void} setBuffer
 * @property {(value: number) => void} setCaps
 * @property {(previous: Surface | null) => void} setFlipPrev
 * @property {(next: Surface | null, isImplicit: boolean, via?: string, held?: string,
 *     reversed?: boolean) => void} setFlipNext
 * @property {() => void} markLost
 * @property {() => number} isLost
 * @property {() => number} restore
 * @property {(next: Palette | null) => number} setPalette
 * @property {(gone: Palette) => void} forgetPalette  The palette is gone: held, it is not now.
 * @property {() => { hr: number, palette: Palette | null }} getPalette
 * @property {(next: Clipper | null) => number} setClipper
 * @property {() => { hr: number, clipper: Clipper | null }} getClipper
 * @property {(rect?: Rect | null, flags?: number) => LockResult} lock
 * @property {(rect?: Rect | null) => number} unlock
 * @property {() => { hr: number, dc: number | null }} getDC
 * @property {(handle: number) => number} releaseDC
 * @property {(other: Surface, via?: string, held?: string) => number} addAttachedSurface
 *           `via` the interface called through (`surfaceCountOf`'s key).
 * @property {(other: Surface | null, via?: string) => number} deleteAttachedSurface
 * @property {(which: number) => ColorKey | null} lastColorKey  The key last set, taken
 *           away since or not.
 * @property {string} generation  The generation it was created through: '1', '4' or '7'.
 * @property {boolean} programMemory  Whether its pixels are in memory the program gave it.
 * @property {string | undefined} attachedVia  What its flip successor was attached through.
 * @property {boolean} attachedImplicitly  Whether the runtime made the link to its successor.
 * @property {string | undefined} attachedHeld  The interface the reference on its
 *           successor is held on.
 * @property {boolean} reversedLink  Whether its successor attached it, a front buffer.
 * @property {(wanted: number, wanted2?: number) => { hr: number, surface: Surface | null }}
 *           getAttachedSurface
 * @property {() => Surface[]} enumAttachedSurfaces
 * @property {(target?: Surface | null, flags?: number) => number} flip
 * @property {(request: SurfaceRequest, flags: number) => number} setSurfaceDesc
 * @property {Uint16Array | null} gammaRamp  What SetGammaRamp set; null is the identity.
 * @property {() => Uint16Array} getGammaRamp
 * @property {(word: (index: number) => number) => number} setGammaRamp
 *           The ramp's words, read where the program keeps them.
 * @property {() => { hr: number, priority: number }} getPriority
 * @property {(value: number) => number} setPriority
 * @property {() => Promise<void> | null} pixelsCurrent
 * @property {(which: number) => Readonly<ColorKey> | undefined} keyHeld
 *
 * @typedef {Object} PixelWatcher
 * @property {(surface: Surface) => Promise<void> | null} readBack
 *           Settles once the surface's guest bytes hold what the watcher's copy
 *           holds; null for a surface it keeps no copy of.
 * @property {(surface: Surface) => void} written
 *           The guest bytes are newer than the watcher's copy now.
 * @property {(buffer: number, surface: Surface) => void} [freed]
 *           The surface is gone, and the pixels at this address given back: a copy
 *           kept by either is of nothing now, and another surface may get the
 *           address next.
 */

/** Entries per channel of a DDGAMMARAMP, and its three channels end to end. */
const GAMMA_ENTRIES = 256;
const GAMMA_WORDS = GAMMA_ENTRIES * 3;

/** @returns {Uint16Array} red, green and blue, each passing its input straight through */
function identityRamp(){
    return Uint16Array.from({ length: GAMMA_WORDS }, (_, index)=>(index % GAMMA_ENTRIES) * 257);
}

/**
 * The pixel format a display depth means, which is what a primary surface --
 * and a surface whose description carried no format -- is created with.
 *
 * Three depths: a palettised byte, 5-6-5, and X8R8G8B8. Twenty-four bits is
 * not a mode this layer sets, and a request for one is refused rather than
 * answered with the nearest thing.
 *
 * @param {number} bitCount
 * @returns {import("./structs.js").PixelFormatFields | null}
 */
export function pixelFormatForDepth(bitCount){
    switch (bitCount)
    {
        case 8:
            return { size: 0x20, flags: DDPF_RGB | DDPF_PALETTEINDEXED8, fourCC: 0,
                bitCount: 8, redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 };
        case 16:
            return { size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 16,
                redMask: 0xf800, greenMask: 0x07e0, blueMask: 0x001f, alphaMask: 0 };
        case 32:
            return { size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 32,
                redMask: 0x00ff0000, greenMask: 0x0000ff00, blueMask: 0x000000ff, alphaMask: 0 };
        default:
            return null;
    }
}

/** How many entries a palette holds, from the capability that says its width. */
const PALETTE_SIZES = Object.freeze([
    [DDPCAPS_1BIT, 2], [DDPCAPS_2BIT, 4], [DDPCAPS_4BIT, 16],
]);

/** @param {number} caps @returns {number} */
function paletteSize(caps){
    const narrow = PALETTE_SIZES.find(([bit])=>(caps & bit) !== 0);
    return narrow ? narrow[1] : 256;
}

/**
 * @param {Rect | null} rect
 * @param {number} width
 * @param {number} height
 * @returns {Rect}
 */
function wholeSurface(rect, width, height){
    return rect ?? { left: 0, top: 0, right: width, bottom: height };
}

/**
 * A lock rectangle is malformed when it is inverted or reaches outside the
 * surface. An empty one is not: a rectangle with zero width or zero height
 * locks nothing and is accepted.
 *
 * @param {Rect} rect
 * @param {number} width
 * @param {number} height
 * @returns {boolean}
 */
function rectIsValid(rect, width, height){
    return rect.left >= 0 && rect.top >= 0
        && rect.right <= width && rect.bottom <= height
        && rect.left <= rect.right && rect.top <= rect.bottom;
}

/**
 * Whether two display modes are one: the same size and depth. The refresh
 * rate is left out, zero standing for whatever rate the display runs at.
 *
 * @param {{ width: number, height: number, bitCount: number }} a
 * @param {{ width: number, height: number, bitCount: number }} b
 */
function sameMode(a, b){
    return a.width === b.width && a.height === b.height && a.bitCount === b.bitCount;
}

/**
 * @param {Rect} a
 * @param {Rect} b
 * @returns {boolean}
 */
function sameRect(a, b){
    return a.left === b.left && a.top === b.top
        && a.right === b.right && a.bottom === b.bottom;
}

/**
 * @typedef {Object} DirectDrawOptions
 * @property {1 | 2 | 4 | 7} [version]  The generation the object was created through.
 * @property {(key: string, own: string) => string} [surfaceCountOf]
 *           Which of a surface's counts an interface it is called through keeps:
 *           each surface generation and the gamma control count apart (Wine's
 *           test_surface_qi), `own` being the one it was created as ('1', '4'
 *           or '7'). Without it every interface keeps the one count.
 * @property {(key: string, own: string) => boolean} [surfaceSupports]
 *           Whether a surface created as `own` answers QueryInterface for `key`.
 * @property {(key: string, own: string) => number | undefined} [surfaceRefusal]
 *           What a surface's QueryInterface answers for an interface it does not
 *           have, by the generation it was created as; E_NOINTERFACE without it.
 * @property {(format: import("./structs.js").PixelFormatFields) => boolean} [textureFormat]
 *           Whether the device makes textures in a format: one it does not is
 *           made in system memory, and refused in video memory.
 * @property {boolean} [emulated]
 *           Made by DirectDrawCreate(DDCREATE_EMULATIONONLY): no hardware, so
 *           every surface is in system memory and depth is 16 or 32 bits.
 * @property {boolean} [wide]
 *           A 64-bit process's: Windows' ddraw.dll there ends a row in system memory
 *           at 4 bytes, not 8, and makes no texture for IDirectDraw7 (Wine's
 *           test_create_surface_pitch).
 * @property {boolean} [hardwareOnly]
 *           Made by DirectDrawCreate(DDCREATE_HARDWAREONLY): no emulation to describe.
 * @property {number} [screenWidth]
 * @property {number} [screenHeight]
 * @property {() => { width: number, height: number }} [screenMode]
 *           The display's size now, which a mode set elsewhere (another
 *           object, ChangeDisplaySettings) changes under this one: its
 *           surfaces in the display's memory are lost then, as by its own
 *           SetDisplayMode. Absent, only this object changes the mode.
 * @property {(gone: { window: number, mode: { width: number, height: number } }) => void}
 *           [onPrimaryGone]  Told when a primary surface's last reference goes,
 *           with the cooperative window and the mode the display is in.
 * @property {() => { width: number, height: number }} [registryMode]
 *           The mode RestoreDisplayMode goes back to: the registry's, read
 *           when it is called. Absent, the screen this object was made on.
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]  told of
 *     what the heap had no room for
 * @property {(bytes: number) => number} [allocate]
 *           Where a surface's pixels live. Injected so the model is testable
 *           with no backend; the default hands out distinct, page-aligned
 *           addresses and never reads or writes them.
 * @property {(address: number) => void} [free]
 *           Gives a surface's pixels back when its last reference goes.
 * @property {(attributes: DcAttributes) => number} [createDc]
 *           A device context handle for GetDC, over the surface's own pixels.
 *           This layer records that one was handed out and nothing more --
 *           what a DC *is* belongs to gdi, which is told where the pixels are.
 * @property {(handle: number) => void} [releaseDc]
 *           The other end of `createDc`.
 * @property {import('../webgpu/internal/presenter.js').DisplayGamma} [gamma]
 *           The display's gamma ramp, which is the primary surface's: set when
 *           a program sets one through the primary's gamma control, taken back
 *           when the primary goes. Absent, a ramp is kept and read back only.
 * @property {{ deactivated: () => boolean, deactivations: () => number }} [application]
 *           Whether the application is not the active one now, and how many
 *           times it has stopped being. An exclusive owner loses its video
 *           memory each time, and cannot restore it until the application is
 *           active again. Absent, the application is always active.
 * @property {(surface: Surface, window: number, exclusive: boolean) => void} [onPresent]
 *           Called whenever what the primary surface shows may have changed: a
 *           flip, an unlock or a released DC on it, a blit into it -- with the
 *           window the cooperative level named and whether it is exclusive,
 *           which is whose picture this is. What showing means -- uploading,
 *           composing, presenting -- is not decided here.
 */

/**
 * @typedef {Object} DcAttributes
 * @property {number} width
 * @property {number} height
 * @property {number} pitch
 * @property {number} bitCount
 * @property {number} bits   Guest address of row zero.
 * @property {number[] | null} palette
 *           The surface's palette as `0x00RRGGBB` pixels, for an 8-bit surface
 *           with one set; null otherwise. A PALETTEENTRY holds red in its low
 *           byte and a pixel holds blue, so the two are not the same dword.
 * @property {'565' | '555'} format
 *           Which 16-bit layout the surface's masks describe; meaningless at
 *           other depths.
 * @property {number} [sizeImage]
 *           What the DC's bitmap reports as `biSizeImage`; the rows' bytes when
 *           absent. A Direct3D 10/11 surface's DC reports 0.
 * @property {number} [compression] What the section says it is laid out as.
 * @property {number[]} [bitfields] Its colour masks, with BI_BITFIELDS.
 */

/** BITMAPINFOHEADER.biCompression of a section laid out by colour masks. */
const BI_BITFIELDS = 3;

/**
 * @param {number} entry a PALETTEENTRY dword: red, green, blue, flags as bytes
 * @returns {number} the pixel a drawing surface holds
 */
function paletteEntryToPixel(entry){
    return (((entry & 0xff) << 16) | (entry & 0xff00) | ((entry >>> 16) & 0xff)) >>> 0;
}

/**
 * @param {DirectDrawOptions} [options]
 */
export function createDirectDraw(options = {}){
    const screenWidth = options.screenWidth ?? 640;
    const screenHeight = options.screenHeight ?? 480;

    const storage = createRoom({ allocate: options.allocate, free: options.free,
        lost: detail=>options.divergence?.('DirectDraw', detail, 'loss') });
    const { allocate, free } = storage;

    let nextDc = 0x1000;
    const createDc = options.createDc ?? (()=>{
        nextDc += 4;
        return nextDc;
    });
    const releaseDc = options.releaseDc ?? (()=>{});
    const onPresent = options.onPresent ?? (()=>{});
    /**
     * Who draws against a depth buffer somewhere else -- a Direct3D device,
     * on the GPU -- and so must hear of a fill of its memory.
     *
     * @type {Set<(surface: Surface, rect: Rect | null, value: number) => void>}
     */
    const depthFillWatchers = new Set();
    /**
     * Who draws into a surface on the GPU and fills it there itself: a colour
     * fill handed to one is no read-back, fill and upload again.
     *
     * @type {Set<(surface: Surface, rect: Rect | null, value: number) => boolean>}
     */
    const colorFillWatchers = new Set();
    /**
     * Who keeps a surface's pixels somewhere other than its guest bytes -- a
     * Direct3D device, on the GPU -- and so is asked for them before they are
     * read and told when the program wrote them.
     *
     * @type {Set<PixelWatcher>}
     */
    const pixelWatchers = new Set();

    /**
     * The display mode, which is what a primary surface takes its size and
     * format from. Restoring puts it back to what the screen was built as.
     */
    const nativeMode = { width: screenWidth, height: screenHeight, bitCount: 32, refreshRate: 0 };
    let displayMode = { ...nativeMode };
    /** Whether this object set a mode it has not put back since (`modeSet`). */
    let modeSet = false;

    /** Per-generation counts. A generation exists once it has been handed out. */
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Map<string, { id: string, generation: string }>} */
    const published = new Map();
    /** @type {Set<any>} */
    const surfaces = new Set();

    /**
     * Which generation the older Direct3D interfaces are bound to. Chosen by
     * the first query for one and never revisited, which is why an interface
     * queried later through a different generation still reports the first
     * one's count.
     * @type {string | null}
     */
    let legacyD3dGeneration = null;

    let cooperativeLevel = 0;
    let cooperativeWindow = 0;
    let levelSet = false;
    /** The window DDSCL_SETFOCUSWINDOW named, until normal mode. */
    let focusWindow = 0;
    /** The window DirectDraw made for the device (DDSCL_CREATEDEVICEWINDOW). */
    let deviceWindow = 0;
    /**
     * Whether the first generation's SetCooperativeLevel has succeeded on
     * this object: from then on no generation's normal level puts the mode
     * back (Wine's test_coop_level_versions).
     */
    let levelOfFirst = false;
    let destroyed = false;

    const seed = GENERATION_OF[options.version ?? 7];
    counts.set(seed, 1);
    published.set(seed, { id: seed, generation: seed });

    /** @returns {boolean} */
    const exclusive = ()=>(cooperativeLevel & DDSCL_EXCLUSIVE) !== 0;

    /**
     * Whether a surface's memory is the display's, which the display takes
     * back: anything not in system memory. A managed texture is the
     * runtime's to keep and reports itself in system memory besides.
     *
     * @param {{ caps: number, caps2: number }} surface
     */
    const canBeLost = surface=>(surface.caps & DDSCAPS_SYSTEMMEMORY) === 0
        && (surface.caps2 & (DDSCAPS2_TEXTUREMANAGE | DDSCAPS2_D3DTEXTUREMANAGE)) === 0;
    const loseVideoMemory = ()=>{
        for (const surface of surfaces)
        {
            if (canBeLost(surface))
            {
                surface.markLost();
            }
        }
    };
    /** The deactivations counted when this object last looked. */
    let deactivationsSeen = options.application?.deactivations() ?? 0;
    /**
     * Brings the surfaces up to what the application's activation has done
     * since they were last looked at: every deactivation while this object
     * held the screen took its video memory. Asked on every call that can
     * find a surface lost, because nothing tells this layer when it happens.
     */
    const noticeDeactivation = ()=>{
        noticeScreen();
        const count = options.application?.deactivations() ?? 0;
        if (count !== deactivationsSeen)
        {
            deactivationsSeen = count;
            if (exclusive())
            {
                loseVideoMemory();
            }
        }
    };
    /**
     * Whether the window the screen is held through has lost the activation
     * to another thread's window: the application is still the active one,
     * and the screen is not this object's all the same (Wine's
     * test_lost_device, a foreground window of the test's second thread).
     */
    let windowInactive = false;
    /** Whether the screen is out of this object's hands: exclusive, and in the background. */
    const screenWithheld = ()=>exclusive()
        && (options.application?.deactivated() === true || windowInactive);
    /**
     * Makes `next` the display mode. A change of size or depth takes the
     * display's memory back from every surface, whichever cooperative level
     * the object is at; setting the mode already in effect takes nothing.
     *
     * @param {{ width: number, height: number, bitCount: number, refreshRate: number }} next
     */
    const changeDisplayMode = next=>{
        const changed = !sameMode(next, displayMode);
        displayMode = next;
        if (changed)
        {
            loseVideoMemory();
        }
    };
    /**
     * Takes up a size the display was set to by someone else: the mode is the
     * display's, and its memory is taken back from this object's surfaces as
     * from those of the one that set it (Wine's test_coop_level_mode_set).
     */
    function noticeScreen(){
        const screen = options.screenMode?.();
        if (screen && (screen.width !== screenSeen.width || screen.height !== screenSeen.height))
        {
            screenSeen = { width: screen.width, height: screen.height };
            changeDisplayMode({ width: screen.width, height: screen.height,
                bitCount: nativeMode.bitCount, refreshRate: 0 });
        }
    }
    /**
     * The display's size as this object last knew it: a mode it sets is the
     * display's from then on, before the display has been told.
     */
    let screenSeen = { width: displayMode.width, height: displayMode.height };

    function destroyIfUnreferenced(){
        if (destroyed)
        {
            return;
        }
        for (const count of counts.values())
        {
            if (count > 0)
            {
                return;
            }
        }
        destroyed = true;
        tellGone?.();
    }
    /** Told as the last reference goes. @type {(() => void) | null} */
    let tellGone = null;

    /** @param {string} generation */
    function addRef(generation){
        counts.set(generation, (counts.get(generation) ?? 0) + 1);
        return counts.get(generation) ?? 0;
    }

    /** @param {string} generation */
    function release(generation){
        const count = (counts.get(generation) ?? 0) - 1;
        counts.set(generation, Math.max(count, 0));
        destroyIfUnreferenced();
        return Math.max(count, 0);
    }

    /**
     * Which generation's count a Direct3D interface shares, or null when the
     * interface is not reachable from the one asked through.
     *
     * @param {string} id
     * @param {string} [through]
     * @returns {string | null}
     */
    function d3dGenerationFor(id, through = seed){
        if (id === 'IDirect3D7')
        {
            // IDirect3D7 exists only on the newest generation, and the newest
            // generation answers for nothing older.
            return through === 'IDirectDraw7' || through === 'IDirect3D7' ? 'IDirectDraw7' : null;
        }
        // Nor does an object made as the seventh, through an older interface of its own
        // (Wine's refcount test_iface_refcnt).
        if (through === 'IDirectDraw7' || through === 'IDirect3D7' || seed === 'IDirectDraw7')
        {
            return null;
        }
        if (legacyD3dGeneration === null)
        {
            legacyD3dGeneration = published.get(through)?.generation ?? through;
        }
        return legacyD3dGeneration;
    }

    /**
     * The generation the older Direct3D interfaces count against when the
     * caller cannot say which interface a query came through -- the bridge
     * answers a QueryInterface from the table alone. Bound as a query binds
     * it, once: to the newest generation before the seventh that is held,
     * which is the one a program queries from, or else to the seed.
     *
     * @returns {string}
     */
    function legacyD3dGenerationHeld(){
        if (legacyD3dGeneration === null)
        {
            legacyD3dGeneration = ['IDirectDraw4', 'IDirectDraw2', 'IDirectDraw']
                .find(generation=>(counts.get(generation) ?? 0) > 0) ?? seed;
        }
        return legacyD3dGeneration;
    }

    /**
     * @param {string} id       The interface asked for.
     * @param {string} [through] The interface asked through; defaults to the seed.
     * @returns {{ hr: number, iface: { id: string, generation: string } | null }}
     */
    function queryInterface(id, through = seed){
        if (destroyed)
        {
            return { hr: E_NOINTERFACE, iface: null };
        }
        let generation = null;
        if (DDRAW_INTERFACES.includes(id))
        {
            generation = id;
        }
        else if (id === 'IDirect3D7' || LEGACY_D3D.has(id))
        {
            generation = d3dGenerationFor(id, through);
        }
        if (generation === null)
        {
            return { hr: E_NOINTERFACE, iface: null };
        }
        // Memoised, so two queries for one interface answer with one record and
        // the pointers a program compares stay equal.
        let record = published.get(id);
        if (!record)
        {
            record = { id, generation };
            published.set(id, record);
        }
        addRef(record.generation);
        return { hr: DD_OK, iface: record };
    }

    /**
     * @typedef {Object} Life
     * @property {number} count
     * @property {boolean} dead
     * @property {() => number} addRef
     * @property {() => number} release
     * @property {() => void} end  at once, whatever is counted
     */

    /** @param {() => void} destroy @returns {Life} */
    const counted = destroy=>new CountedLife(destroy);

    /**
     * @param {number} paletteCaps
     * @param {number[]} entries
     * @param {string | null} owner  The generation to release when the palette dies.
     * @returns {Palette}
     */
    function makePalette(paletteCaps, entries, owner){
        let caps = paletteCaps >>> 0;
        const size = paletteSize(caps);
        // Every entry exists from the start: a program reads back the ones it
        // never wrote and expects zeros, not a shorter array.
        const held = Array.from({ length: size }, (_, index)=>(entries[index] ?? 0) >>> 0);
        // The system's black and white, unless the program asked for all 256 (Wine's dsurface
        // PaletteTest).
        const keepsEnds = ()=>{
            if (size === 256 && (caps & DDPCAPS_ALLOW256) === 0)
            {
                held[0] = 0;
                held[255] = 0x00ffffff;
            }
        };
        keepsEnds();
        const pixels = held.map(paletteEntryToPixel);
        const life = counted(()=>{
            // A palette the program let go of while a surface held it - its
            // reference taken back by an extra Release - is no longer that
            // surface's (test_primary_palette).
            for (const surface of surfaces)
            {
                surface.forgetPalette(palette);
            }
            if (owner)
            {
                release(owner);
            }
        });
        /** @type {Palette} */
        const palette = {
            get refCount(){
                return life.count;
            },
            get destroyed(){
                return life.dead;
            },
            addRef: ()=>life.addRef(),
            release: ()=>life.release(),
            get caps(){
                return caps;
            },
            get entries(){
                return held;
            },
            get pixels(){
                return pixels;
            },
            /** @param {boolean} on */
            markPrimary(on){
                caps = (on ? caps | DDPCAPS_PRIMARYSURFACE : caps & ~DDPCAPS_PRIMARYSURFACE) >>> 0;
            },

            /**
             * @param {number} start
             * @param {readonly number[]} values  PALETTEENTRY dwords.
             */
            setEntries(start, values){
                if (start < 0 || start + values.length > size)
                {
                    return DDERR_INVALIDPARAMS;
                }
                values.forEach((value, index)=>{
                    held[start + index] = value >>> 0;
                });
                keepsEnds();
                values.forEach((_, index)=>{
                    pixels[start + index] = paletteEntryToPixel(held[start + index]);
                });
                // The screen shows the primary through its palette, and on the
                // hardware a new entry is on it at once, with no blit: that is
                // how a program fades its picture in and out.
                if ((caps & DDPCAPS_PRIMARYSURFACE) !== 0)
                {
                    for (const surface of surfaces)
                    {
                        if (surface.palette === palette)
                        {
                            surface.present();
                        }
                    }
                }
                return DD_OK;
            },

            /**
             * @param {number} start
             * @param {number} count
             * @returns {{ hr: number, entries: number[] }}
             */
            getEntries(start, count){
                if (start < 0 || count < 0 || start + count > size)
                {
                    return { hr: DDERR_INVALIDPARAMS, entries: [] };
                }
                return { hr: DD_OK, entries: held.slice(start, start + count) };
            },
        };
        return palette;
    }

    /** @returns {Clipper} */
    function makeClipper(){
        let clipList = /** @type {Rect[]} */ ([]);
        /** Whether a list was given, an empty one included. */
        let listed = false;
        let window = 0;
        let changed = false;
        const life = counted(()=>{
            clipList = [];
        });
        return {
            get refCount(){
                return life.count;
            },
            get destroyed(){
                return life.dead;
            },
            addRef: ()=>life.addRef(),
            release: ()=>life.release(),
            get clipList(){
                return clipList;
            },
            /** Whether it has a list of its own: none until one is set, and none after a null. */
            get listed(){
                return listed;
            },
            /**
             * A clipper bound to a window takes its list from the window, so a
             * list set by hand is refused while one is bound. Null takes the
             * list away (Wine's test_clipper_blt).
             *
             * @param {Rect[] | null} rects
             */
            setClipList(rects){
                if (window !== 0)
                {
                    return DDERR_CLIPPERISUSINGHWND;
                }
                clipList = (rects ?? []).map(rect=>({ ...rect }));
                listed = rects !== null;
                changed = true;
                return DD_OK;
            },
            get window(){
                return window;
            },
            /** @param {number} handle */
            setHWnd(handle){
                window = handle >>> 0;
                changed = true;
                return DD_OK;
            },
            /** Whether the list moved since the last time this was asked. */
            isClipListChanged(){
                const answer = changed;
                changed = false;
                return answer;
            },
        };
    }

    /** The palette set on the primary surface, or null. @returns {Palette | null} */
    function primaryPalette(){
        for (const surface of surfaces)
        {
            if ((surface.caps & DDSCAPS_PRIMARYSURFACE) !== 0 && surface.palette)
            {
                return surface.palette;
            }
        }
        return null;
    }

    /**
     * The caps a chain the program attached gives each member, beyond its own:
     * FLIP to every one, FRONTBUFFER to its head unless that is a back buffer
     * itself, BACKBUFFER to the one behind such a front.
     *
     * @type {WeakMap<Surface, number>}
     */
    const chainGiven = new WeakMap();

    /**
     * A chain of attached surfaces given its caps again after an attach or a
     * detach (Wine's ddraw1 test_surface_attachment).
     *
     * @param {Surface} member  Any surface of the chain.
     */
    function restyleChain(member){
        let head = member;
        while (head.flipPrev && head.flipPrev !== member)
        {
            head = head.flipPrev;
        }
        /** @type {Surface[]} */
        const chain = [head];
        for (let next = head.flipNext; next && next !== head; next = next.flipNext)
        {
            chain.push(next);
        }
        if (chain.length < 2)
        {
            leaveChain(head);
            return;
        }
        const ownCaps = (/** @type {Surface} */ one)=>one.caps & ~(chainGiven.get(one) ?? 0);
        const front = (ownCaps(head) & DDSCAPS_BACKBUFFER) === 0;
        for (const [index, one] of chain.entries())
        {
            const mine = ownCaps(one);
            let given = DDSCAPS_FLIP;
            if (index === 0 && front)
            {
                given |= DDSCAPS_FRONTBUFFER;
            }
            if (index === 1 && front)
            {
                given |= DDSCAPS_BACKBUFFER;
            }
            chainGiven.set(one, given & ~mine);
            one.setCaps(mine | given);
        }
    }

    /**
     * A surface out of every chain: what a chain gave it goes, and a front
     * buffer is one no longer, whatever it was made as (test_surface_attachment).
     *
     * @param {Surface} member
     */
    function leaveChain(member){
        if (member.flipNext !== null || member.flipPrev !== null)
        {
            return;
        }
        member.setCaps(member.caps & ~((chainGiven.get(member) ?? 0) | DDSCAPS_FLIP
            | DDSCAPS_FRONTBUFFER));
        chainGiven.delete(member);
    }

    /**
     * The surface generation a creation through `version` makes.
     *
     * @param {number | undefined} version @returns {1 | 4 | 7}
     */
    function countVersion(version){
        const made = version ?? options.version ?? 7;
        return made === 7 ? 7 : made === 4 ? 4 : 1;
    }

    /**
     * The version a surface being made was asked through, while `createSurface` runs.
     *
     * @type {number | undefined}
     */
    let creating;

    /**
     * What a surface is made as: `mode` is the display mode a primary and its buffers are
     * the screen in; `version` the generation a mipmap level was created through.
     *
     * @typedef {{ caps: number, caps2: number, width: number, height: number,
     *   backBufferCount: number, pixelFormat: import("./structs.js").PixelFormatFields,
     *   owner: string | null, implicit: boolean, mipMapCount?: number,
     *   mode?: { width: number, height: number, bitCount: number },
     *   version?: 1 | 2 | 4 | 7, userMemory?: { pointer: number, pitch: number } }} SurfaceSpec
     */

    /**
     * A surface of this DirectDraw object. A class, its methods the prototype's: a literal
     * with its seventy closures was nearly ten kilobytes, and a texture is one for each level.
     *
     * @implements {Surface}
     */
    class DrawSurface {
        #caps;
        // The geometry is the creation's until SetSurfaceDesc hands the
        // surface memory of the program's own, of a size it names.
        #width;
        #height;
        #pixelFormat;
        #bpp;
        // A row starts on an eight-byte boundary, as the runtime lays one out
        // (Wine's test_create_surface_pitch: 63 pixels of 32 bits are 0x100).
        #pitch;
        #ownsBuffer;
        #buffer;
        /** @type {Surface | null} */
        #flipNext = null;
        /** @type {Surface | null} */
        #flipPrev = null;
        /** True when the forward link was made by the runtime and is not the guest's to undo. */
        #flipImplicit = false;
        /** @type {Surface | null} */
        #depth = null;
        /** @type {Surface | null} */
        #mipNext = null;
        /** @type {Surface[]} */
        #faces = [];
        // A level below the top is the texture's storage and nothing more:
        // its palette and colour keys are the top level's.
        #sublevel;
        /** @type {Palette | null} */
        #palette = null;
        /** @type {Clipper | null} */
        #clipper = null;
        /** @type {{ area: Rect, readOnly: boolean }[]} */
        #locks = [];
        /** @type {number | null} */
        #dc = null;
        #lost = false;
        /** Colour keys by the DDCKEY flag that names them. @type {SmallMap<number, ColorKey>} */
        #colorKeys = new SmallMap();
        /** Each kind's key as last set. @type {SmallMap<number, ColorKey>} */
        #lastKeys = new SmallMap();
        #uniqueness = 1;
        /** @type {Uint16Array | null} */
        #gammaRamp = null;
        #priority = 0;
        /** The interfaces the depth buffer and the next flip buffer were attached through. */
        /** @type {string | undefined} */
        #depthVia;
        /** @type {string | undefined} */
        #flipVia;
        // The interfaces their references are held on: the pointer's the
        // program passed, which need not be the one it called through.
        /** @type {string | undefined} */
        #depthHeld;
        /** @type {string | undefined} */
        #flipHeld;
        // Whether the link to the buffer behind is that buffer's attachment of
        // this one, a front buffer attached to it: this surface leads the
        // chain, and the reference is the one behind's (ddraw1 test_flip).
        #flipReversed = false;
        // The counts its interfaces keep, by `surfaceCountOf`'s name: the one
        // it was created through holds the creation's reference and every
        // reference the model takes itself.
        /** The IDirectDraw version it is made through. */
        #madeBy;
        #own;
        /** @type {SmallMap<string, number>} */
        #interfaceCounts = new SmallMap();
        #spec;
        #life;

        /** @param {SurfaceSpec} spec */
        constructor(spec){
            this.#spec = spec;
            this.#caps = spec.caps >>> 0;
            this.#width = spec.width;
            this.#height = spec.height;
            this.#pixelFormat = spec.pixelFormat;
            this.#bpp = bytesPerPixel(this.#pixelFormat);
            this.#pitch = spec.userMemory?.pitch ?? blockRowBytes(this.#pixelFormat, this.#width)
            ?? align(rowBytes(this.#pixelFormat, this.#width, this.#bpp),
                options.wide && (this.#caps & DDSCAPS_SYSTEMMEMORY) !== 0 ? 4 : 8);
            this.#ownsBuffer = !spec.userMemory;
            this.#buffer = spec.userMemory?.pointer ?? allocate(this.#pitch * this.#height);
            this.#sublevel = (spec.caps2 & DDSCAPS2_MIPMAPSUBLEVEL) !== 0;
            this.#madeBy = spec.version ?? creating ?? 7;
            this.#own = String(countVersion(this.#madeBy));
            this.#interfaceCounts.set(this.#own, 1);
            this.#life = counted(()=>this.#end());
        }

        /** Its last reference went. */
        #end(){
            surfaces.delete(this);
            // Releasing a surface sheds everything it holds: the palette set on
            // it, the clipper, the buffer behind it in the chain and any
            // attached depth buffer. A chain therefore collapses from its front
            // when the front's last reference goes.
            this.setPalette(null);
            this.setClipper(null);
            if (this.#flipNext)
            {
                this.#flipNext.setFlipPrev(null);
                if (!this.#flipReversed)
                {
                    this.#flipNext.release(this.#flipHeld);
                }
                this.#flipNext = null;
                this.#flipReversed = false;
            }
            // A front buffer this one attached lets go of it as it goes.
            if (this.#flipPrev && this.#flipPrev.reversedLink && this.#flipPrev.flipNext === this)
            {
                const front = this.#flipPrev;
                const heldOn = front.attachedHeld;
                front.setFlipNext(null, false);
                this.#flipPrev = null;
                front.release(heldOn);
                leaveChain(front);
            }
            if (this.#depth)
            {
                this.#depth.release(this.#depthHeld);
                this.#depth = null;
            }
            // A level or a face made with its texture goes with it, whatever references the
            // program took on it: an enumeration's, never given back, kept them listed (Wine's
            // dsurface CubeMapTest).
            this.#mipNext?.goWithTop();
            this.#mipNext = null;
            this.#faces.forEach(face=>face.goWithTop());
            this.#faces = [];
            if (this.#spec.owner)
            {
                release(this.#spec.owner);
            }
            if (this.#gammaRamp && (this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0)
            {
                options.gamma?.set(this, null);
            }
            if ((this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0)
            {
                noticeScreen();
                options.onPrimaryGone?.({ window: cooperativeWindow, mode: { ...displayMode } });
            }
            // Whatever the surface holds now: a flip moves buffers between a
            // chain's members, and each member gives back the one it ends with.
            for (const watcher of pixelWatchers)
            {
                watcher.freed?.(this.#buffer, this);
            }
            if (this.#ownsBuffer)
            {
                free(this.#buffer);
            }
        }

        /**
         * Whether this surface can hold a priority: only a texture the
         * runtime manages has one, and only at its top level.
         */
        #priorityRefusal(){
            if ((this.#caps & DDSCAPS_TEXTURE) === 0)
            {
                return DDERR_INVALIDOBJECT;
            }
            // The manager evicts a texture whole: a mip level or a cube face
            // the runtime made beside the one handed back has no priority of
            // its own (test_resource_priority).
            return (this.#spec.caps2 & (DDSCAPS2_TEXTUREMANAGE | DDSCAPS2_D3DTEXTUREMANAGE)) === 0
                || this.#sublevel
                || ((this.#spec.caps2 & DDSCAPS2_CUBEMAP) !== 0 && this.#spec.implicit)
                ? DDERR_INVALIDPARAMS
                : DD_OK;
        }

        /** Whoever keeps a copy of these pixels hears that the guest's bytes changed. */
        #tellWritten(){
            for (const watcher of pixelWatchers)
            {
                watcher.written(this);
            }
        }

        /** @param {string | undefined} key */
        #countOf(key){
            return key === undefined || !options.surfaceCountOf ? this.#own
                : options.surfaceCountOf(key, this.#own);
        }

        /** @returns {Surface} the surface at the head of this one's flip chain */
        #chainHead(){
            /** @type {Surface} */
            let head = this;
            while (head.flipPrev)
            {
                head = head.flipPrev;
            }
            return head;
        }

        /** @returns {Surface[]} the chain from its head, in flip order */
        #chainMembers(){
            const members = [this.#chainHead()];
            let next = members[0].flipNext;
            while (next)
            {
                members.push(next);
                next = next.flipNext;
            }
            return members;
        }

        /** @param {Surface} candidate */
        #inChain(candidate){
            return this.#chainMembers().includes(candidate);
        }

        get refCount(){
            return this.#life.count;
        }

        get destroyed(){
            return this.#life.dead;
        }

        /** The IDirectDraw version it was made through. */
        get version(){
            return this.#madeBy;
        }

        /** The DirectDraw object that made it, which an attached surface has too. */
        get directDraw(){
            return directDraw;
        }

        /** @param {string} key  An interface asked for and not had. */
        refusal(key){
            return options.surfaceRefusal?.(key, this.#own);
        }

        /** @param {string} key */
        supports(key){
            return options.surfaceSupports?.(key, this.#own) ?? true;
        }

        /**
         * A reference the model took for the program, handed out through
         * `key`: it is that interface's to release, not the creation's.
         *
         * @param {string} key
         */
        handedAs(key){
            const name = this.#countOf(key);
            const held = this.#interfaceCounts.get(this.#own) ?? 0;
            if (name !== this.#own && held > 0)
            {
                this.#interfaceCounts.set(this.#own, held - 1);
                this.#interfaceCounts.set(name, (this.#interfaceCounts.get(name) ?? 0) + 1);
            }
        }

        /** @param {string} [key]  The interface called through. */
        addRef(key){
            const name = this.#countOf(key);
            const count = (this.#interfaceCounts.get(name) ?? 0) + 1;
            this.#interfaceCounts.set(name, count);
            this.#life.addRef();
            return count;
        }

        /** @param {string} [key] */
        release(key){
            const name = this.#countOf(key);
            const count = this.#interfaceCounts.get(name) ?? 0;
            if (count === 0 || this.#life.dead)
            {
                return 0;
            }
            this.#interfaceCounts.set(name, count - 1);
            this.#life.release();
            return count - 1;
        }

        /** The texture it was made a level or a face of is gone: so is this. */
        goWithTop(){
            this.#interfaceCounts.clear();
            this.#life.end();
        }

        get caps(){
            return this.#caps;
        }

        get caps2(){
            return this.#spec.caps2;
        }

        get width(){
            return this.#width;
        }

        get height(){
            return this.#height;
        }

        get pitch(){
            return this.#pitch;
        }

        get pixelFormat(){
            return this.#pixelFormat;
        }

        get backBufferCount(){
            // A front the runtime made with its buffers counts the chain
            // it heads as it is now, buffers added or taken out included;
            // a chain the program put together counts none.
            if (this.#spec.backBufferCount === 0 || this.#flipPrev !== null)
            {
                return this.#spec.backBufferCount;
            }
            let behind = 0;
            for (let next = this.#flipNext; next !== null && next !== this; next = next.flipNext)
            {
                behind++;
            }
            return behind;
        }

        get mipMapCount(){
            return this.#spec.mipMapCount ?? 0;
        }

        get mipNext(){
            return this.#mipNext;
        }

        mipAbove = (null);

        /** @param {Surface | null} next */
        setMipNext(next){
            this.#mipNext = next;
            if (next)
            {
                next.mipAbove = /** @type {Surface} */ (this);
            }
        }

        /** @param {Surface[]} list */
        setFaces(list){
            this.#faces = list;
        }

        get buffer(){
            return this.#buffer;
        }

        get implicit(){
            return this.#spec.implicit;
        }

        get palette(){
            return this.#palette;
        }

        get clipper(){
            return this.#clipper;
        }

        get bytesPerPixel(){
            return this.#bpp;
        }

        get locked(){
            return this.#locks.length > 0;
        }

        get dc(){
            return this.#dc;
        }

        /**
         * A key is one colour. Without DDCKEY_COLORSPACE the high value
         * is not read at all; with it, a range is refused rather than
         * narrowed, because no device of the era keyed on one.
         *
         * @param {number} which  A DDCKEY flag, with DDCKEY_COLORSPACE or without.
         * @param {ColorKey | null} key  Null removes the key.
         */
        setColorKey(which, key){
            // As with a palette, a level below the top keys on its own
            // before DirectDraw 7 (Wine's test_ck_complex, each version).
            if (this.#sublevel && this.#spec.version === 7)
            {
                return DDERR_NOTONMIPMAPSUBLEVEL;
            }
            const kind = which & ~DDCKEY_COLORSPACE;
            if (key === null)
            {
                this.#colorKeys.delete(kind);
                return DD_OK;
            }
            this.#lastKeys.set(kind, { low: key.low >>> 0, high: key.low >>> 0 });
            if ((which & DDCKEY_COLORSPACE) !== 0 && key.low >>> 0 !== key.high >>> 0)
            {
                return DDERR_NOCOLORKEYHW;
            }
            this.#colorKeys.set(kind, { low: key.low >>> 0, high: key.low >>> 0 });
            return DD_OK;
        }

        /** @param {number} which */
        getColorKey(which){
            const key = this.#colorKeys.get(which);
            return key ? { hr: DD_OK, key: { ...key } } : { hr: DDERR_NOCOLORKEY, key: null };
        }

        /** The key itself, for one who only reads it: a blit asks at each. @param {number} which */
        keyHeld(which){
            return this.#colorKeys.get(which);
        }

        /**
         * The key last set, taken away since or not: what an older
         * interface's destination-keyed blit still keys by (Wine's ddraw1
         * and ddraw2 test_ck_operation).
         *
         * @param {number} which
         */
        lastColorKey(which){
            const key = this.#lastKeys.get(which);
            return key ? { ...key } : null;
        }

        uniquenessValue(){
            return this.#uniqueness;
        }

        /** Called by whatever wrote into the surface behind the program's back. */
        changeUniquenessValue(){
            this.#uniqueness++;
            this.#tellWritten();
        }

        /**
         * Brings the guest's bytes up to date with a copy kept elsewhere
         * -- a render target the GPU draws into -- before they are read
         * or partly overwritten. Null when nobody keeps one: the bytes
         * are the pixels already.
         *
         * @returns {Promise<void> | null}
         */
        pixelsCurrent(){
            /** @type {Promise<void>[] | null} */
            let pending = null;
            for (const watcher of pixelWatchers)
            {
                const answer = watcher.readBack(this);
                if (answer !== null)
                {
                    (pending ??= []).push(answer);
                }
            }
            return pending && Promise.all(pending).then(()=>undefined);
        }

        /**
         * What this surface shows may have changed. Only the visible
         * primary is worth telling anyone about: everything else is seen
         * through a blit or a flip onto it, which reports on its own.
         */
        present(){
            if ((this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0 && (this.#caps & DDSCAPS_VISIBLE) !== 0)
            {
                onPresent(this, cooperativeWindow, exclusive());
            }
        }

        /**
         * A depth fill wrote this surface's depth bits.
         *
         * @param {Rect | null} rect  Null for all of it.
         * @param {number} value      The fill, in the surface's own depth bits.
         */
        depthFilled(rect, value){
            for (const watcher of depthFillWatchers)
            {
                watcher(this, rect, value);
            }
        }

        /**
         * A colour fill of this surface, to whoever keeps its pixels on the
         * GPU: true when one filled them there.
         *
         * @param {Rect | null} rect  Null for all of it.
         * @param {number} value      The fill, in the surface's own pixel format.
         */
        colorFilled(rect, value){
            return [...colorFillWatchers].some(watcher=>watcher(this, rect, value));
        }

        /** @param {number} value */
        setBuffer(value){
            this.#buffer = value;
        }

        /** @param {number} value */
        setCaps(value){
            this.#caps = value >>> 0;
        }

        /** @param {Surface | null} previous */
        setFlipPrev(previous){
            this.#flipPrev = previous;
        }

        get flipNext(){
            return this.#flipNext;
        }

        get flipPrev(){
            return this.#flipPrev;
        }

        /** The generation it was created through: '1', '4' or '7'. */
        get generation(){
            return this.#own;
        }

        /** The interface the buffer behind it was attached through. */
        /** Whether its pixels are in memory the program gave it. */
        get programMemory(){
            return !this.#ownsBuffer;
        }

        get attachedVia(){
            return this.#flipVia;
        }

        /** Whether the runtime made the link to the buffer behind it. */
        get attachedImplicitly(){
            return this.#flipImplicit;
        }

        /** The interface the reference on the buffer behind it is held on. */
        get attachedHeld(){
            return this.#flipHeld;
        }

        /** Whether the buffer behind it attached it (`flipReversed`). */
        get reversedLink(){
            return this.#flipReversed;
        }

        /**
         * @param {Surface | null} next @param {boolean} isImplicit
         * @param {string} [via]  The interface the link was made through.
         * @param {string} [held]  The interface its reference is held on.
         */
        setFlipNext(next, isImplicit, via = undefined, held = via, reversed = false){
            this.#flipNext = next;
            this.#flipImplicit = isImplicit;
            this.#flipVia = via;
            this.#flipHeld = held;
            this.#flipReversed = reversed;
        }

        markLost(){
            this.#lost = true;
        }

        isLost(){
            noticeDeactivation();
            return this.#lost ? DDERR_SURFACELOST : DD_OK;
        }

        /**
         * Gives a lost surface its memory back -- not its contents, which
         * the program redraws -- with the surfaces created with it: a
         * flip chain's buffers and a texture's levels come back with the
         * surface they were made for, one attached later does not. Not
         * while the screen is another application's.
         */
        restore(){
            noticeDeactivation();
            if (!canBeLost(this))
            {
                return DD_OK;
            }
            if (screenWithheld())
            {
                return DDERR_WRONGMODE;
            }
            if (this.#spec.mode && !sameMode(this.#spec.mode, displayMode))
            {
                return DDERR_WRONGMODE;
            }
            this.#lost = false;
            if (this.#mipNext?.implicit)
            {
                this.#mipNext.restore();
            }
            if (this.#flipNext && this.#flipImplicit)
            {
                this.#flipNext.restore();
            }
            return DD_OK;
        }

        /**
         * Before DirectDraw 7 a level below the top holds a palette of its
         * own; from 7 on it takes the top level's and refuses one.
         *
         * @param {Palette | null} next
         */
        setPalette(next){
            if (this.#sublevel && this.#spec.version === 7)
            {
                return DDERR_NOTONMIPMAPSUBLEVEL;
            }
            // A palette of alphas is a texture's (Wine's test_palette_alpha).
            if (next && (next.caps & DDPCAPS_ALPHA) !== 0 && (this.#caps & DDSCAPS_TEXTURE) === 0)
            {
                return DDERR_INVALIDSURFACETYPE;
            }
            if (next && (this.pixelFormat.flags & DDPF_PALETTEINDEXED_ANY) === 0)
            {
                return DDERR_INVALIDPIXELFORMAT;
            }
            if (this.#palette)
            {
                if (this.#caps & DDSCAPS_PRIMARYSURFACE)
                {
                    this.#palette.markPrimary(false);
                }
                this.#palette.release();
            }
            this.#palette = next;
            if (next)
            {
                next.addRef();
                if (this.#caps & DDSCAPS_PRIMARYSURFACE)
                {
                    next.markPrimary(true);
                }
                this.present();
            }
            return DD_OK;
        }

        /** @param {Palette} gone */
        forgetPalette(gone){
            if (this.#palette === gone)
            {
                this.#palette = null;
            }
        }

        getPalette(){
            if (!this.#palette)
            {
                return { hr: DDERR_NOPALETTEATTACHED, palette: null };
            }
            this.#palette.addRef();
            return { hr: DD_OK, palette: this.#palette };
        }

        /** @param {Clipper | null} next */
        setClipper(next){
            this.#clipper?.release();
            this.#clipper = next;
            next?.addRef();
            return DD_OK;
        }

        getClipper(){
            if (!this.#clipper)
            {
                return { hr: DDERR_NOCLIPPERATTACHED, clipper: null };
            }
            this.#clipper.addRef();
            return { hr: DD_OK, clipper: this.#clipper };
        }

        /** @param {number} hr */
        #lockRefused(hr){
            return { hr, surfacePointer: null, pitch: this.#pitch };
        }

        /** Which lock holds a rectangle, the first made; -1 for none. @param {Rect} area */
        #lockOf(area){
            for (let index = 0; index < this.#locks.length; index++)
            {
                if (sameRect(this.#locks[index].area, area))
                {
                    return index;
                }
            }
            return -1;
        }

        /**
         * @param {Rect | null} [rect]
         * @param {number} [flags]  DDLOCK; a read-only lock writes nothing when released.
         * @returns {{ hr: number, surfacePointer: number | null, pitch: number }}
         */
        lock(rect = null, flags = 0){
            // Every failure below leaves the surface pointer null. A caller
            // that ignores the return code and follows the pointer anyway
            // then faults instead of writing into a surface it does not own.
            noticeDeactivation();
            if (this.#lost)
            {
                return this.#lockRefused(DDERR_SURFACELOST);
            }
            // A held device context makes the surface busy for locking, but
            // not the other way round -- see getDC.
            if (this.#dc !== null)
            {
                return this.#lockRefused(DDERR_SURFACEBUSY);
            }
            const area = wholeSurface(rect, this.#width, this.#height);
            if (this.#lockOf(area) >= 0)
            {
                return this.#lockRefused(DDERR_SURFACEBUSY);
            }
            // Only the seventh generation's textures are lenient: made
            // through an older interface they refuse it like any surface
            // (Wine's test_lockrect_invalid, each version).
            if (!rectIsValid(area, this.#width, this.#height)
                && (this.#own !== '7' || !acceptsMalformedLockRect(this.#caps, this.#spec.caps2)))
            {
                return this.#lockRefused(DDERR_INVALIDPARAMS);
            }
            this.#locks.push({ area, readOnly: (flags & DDLOCK_READONLY) !== 0 });
            // The pointer names the rectangle's own top-left corner, and the
            // pitch does not change with it: a partial lock is a window onto
            // the same rows, not a buffer of its own.
            return {
                hr: DD_OK,
                surfacePointer: this.#buffer + (area.top * this.#pitch) + (area.left * this.#bpp),
                pitch: this.#pitch,
            };
        }

        /** @param {Rect | null} [rect] */
        unlock(rect = null){
            if (this.#locks.length === 0)
            {
                return DDERR_NOTLOCKED;
            }
            // Unlocking without naming a rectangle releases the most recent
            // lock, which is the only reading that lets a nested pair of
            // Lock/Unlock calls unwind in the order they were made.
            const index = rect === null
                ? this.#locks.length - 1
                : this.#lockOf(rect);
            if (index < 0)
            {
                return DDERR_NOTLOCKED;
            }
            const [released] = this.#locks.splice(index, 1);
            this.#uniqueness++;
            if (!released.readOnly)
            {
                this.#tellWritten();
            }
            this.present();
            return DD_OK;
        }

        /** @returns {{ hr: number, dc: number | null }} */
        getDC(){
            if (this.#dc !== null)
            {
                // The handle the caller passed in is left alone, which is
                // what tells it apart from a call that succeeded: there is
                // no second DC to hand back and none is invented.
                return { hr: DDERR_DCALREADYCREATED, dc: null };
            }
            noticeDeactivation();
            if (this.#lost)
            {
                return { hr: DDERR_SURFACELOST, dc: null };
            }
            // GDI draws on RGB and palette pixels only: a luminance, YUV
            // or compressed surface has no DIB to be (Wine's test_getdc).
            if ((this.#pixelFormat.flags & (DDPF_RGB | DDPF_PALETTEINDEXED8)) === 0)
            {
                return { hr: DDERR_CANTCREATEDC, dc: null };
            }
            const made = createDc({
                width: this.#width,
                height: this.#height,
                pitch: this.#pitch,
                bitCount: this.#bpp * 8,
                bits: this.#buffer,
                // The palette as it is now: one changed or set again while
                // the DC is held does not reach it (Wine's
                // test_palette_gdi). A surface with none of its own draws
                // in the primary's, the colours its pixels are shown in
                // once blitted there.
                palette: this.#bpp === 1
                    ? (this.#palette ?? primaryPalette())?.pixels.slice() ?? null : null,
                format: this.#pixelFormat.greenMask === 0x07e0 ? '565' : '555',
                // The section a surface's DC reports: no image size, and a
                // 16-bit one laid out by its masks (test_getdc).
                sizeImage: 0,
                ...(this.#bpp === 2 ? { compression: BI_BITFIELDS,
                    bitfields: [this.#pixelFormat.redMask, this.#pixelFormat.greenMask,
                        this.#pixelFormat.blueMask] } : {}),
            });
            // No DC is a failure, and leaves the surface free: a DC
            // handed out as zero is never released, and every Lock after
            // it is DDERR_SURFACEBUSY.
            if (!made)
            {
                return { hr: DDERR_CANTCREATEDC, dc: null };
            }
            this.#dc = made;
            return { hr: DD_OK, dc: this.#dc };
        }

        /** @param {number} handle */
        releaseDC(handle){
            if (this.#dc === null)
            {
                return DDERR_NODC;
            }
            void handle;
            releaseDc(this.#dc);
            this.#dc = null;
            this.#uniqueness++;
            this.#tellWritten();
            this.present();
            return DD_OK;
        }

        /**
         * @param {Surface} other
         * @param {string} [via]  The interface called through.
         * @param {string} [held]  The interface `other` was passed as,
         *        which holds the reference the attachment takes.
         */
        addAttachedSurface(other, via, held = via){
            if (other === this)
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            // The seventh generation attaches a depth buffer and nothing
            // else, and a depth buffer of another size is attached by none
            // (Wine's test_surface_attachment, every version).
            const seventh = via !== undefined && this.#countOf(via) === '7';
            if (seventh && (other.caps & DDSCAPS_ZBUFFER) === 0)
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            if (via !== undefined && (other.caps & DDSCAPS_ZBUFFER) !== 0
                && (other.width !== this.#width || other.height !== this.#height))
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            if (this.#depth === other && this.#countOf(this.#depthVia) !== this.#countOf(via))
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            // The other way round, the two of a chain of two are attached
            // already (test_surface_attachment, every version); within a
            // longer chain it is an attachment to refuse (ddraw1 6494-6495).
            if (this.#flipNext === other || this.#depth === other
                || (other.flipNext === this && this.#flipNext === null && other.flipPrev === null))
            {
                return DDERR_SURFACEALREADYATTACHED;
            }
            if (other.caps & DDSCAPS_ZBUFFER)
            {
                if (this.#depth)
                {
                    return DDERR_CANNOTATTACHSURFACE;
                }
                this.#depth = other;
                this.#depthVia = via;
                this.#depthHeld = held;
                other.addRef(held);
                return DD_OK;
            }
            // The screen takes a buffer behind it only from the exclusive
            // owner of the screen (ddraw1 test_flip, windowed).
            if ((this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0
                && (this.#caps & DDSCAPS_SYSTEMMEMORY) === 0
                && !exclusive())
            {
                return DDERR_NOEXCLUSIVEMODE;
            }
            // A flip chain is a line: the one being attached must be in no
            // chain at all. Attached to a surface with a buffer behind it,
            // it goes in between, and the link it takes over keeps how it
            // was made (test_surface_attachment: a buffer added to a chain
            // the runtime made).
            if (other.flipPrev !== null || other.flipNext !== null)
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            if (other.width !== this.#width || other.height !== this.#height)
            {
                return DDERR_CANNOTATTACHSURFACE;
            }
            // A front buffer attached to a lone buffer leads the chain the
            // two make: it is the one that flips (ddraw1 test_flip).
            if ((other.caps & DDSCAPS_FRONTBUFFER) !== 0
                && this.#flipNext === null && this.#flipPrev === null)
            {
                other.setFlipNext(this, false, via, held, true);
                this.#flipPrev = other;
                other.addRef(held);
                restyleChain(other);
                return DD_OK;
            }
            const after = this.#flipNext;
            if (after !== null)
            {
                other.setFlipNext(after, this.#flipImplicit, this.#flipVia, this.#flipHeld);
                after.setFlipPrev(other);
            }
            this.#flipNext = other;
            this.#flipVia = via;
            this.#flipHeld = held;
            this.#flipImplicit = false;
            other.setFlipPrev(this);
            other.addRef(held);
            restyleChain(this);
            return DD_OK;
        }

        /**
         * Null detaches every surface this one attached. What the runtime
         * attached stays, as it does when named one at a time.
         *
         * @param {Surface | null} other
         * @param {string} [via]  The interface called through.
         */
        deleteAttachedSurface(other, via){
            if (other === null)
            {
                if (this.#depth)
                {
                    this.deleteAttachedSurface(this.#depth, this.#depthVia);
                }
                // Each detach splices the next one up behind this surface.
                let next = this.#flipNext;
                while (next !== null && this.deleteAttachedSurface(next, this.#flipVia) === DD_OK)
                {
                    next = this.#flipNext;
                }
                return DD_OK;
            }
            // Attached through one generation, it is not attached for
            // another (Wine's ddraw7 test_surface_attachment).
            const asAttached = (/** @type {string | undefined} */ made)=>via === undefined
                || made === undefined || this.#countOf(made) === this.#countOf(via);
            if (this.#depth === other)
            {
                if (!asAttached(this.#depthVia))
                {
                    return DDERR_SURFACENOTATTACHED;
                }
                this.#depth = null;
                other.release(this.#depthHeld);
                this.#depthVia = undefined;
                this.#depthHeld = undefined;
                return DD_OK;
            }
            if (this.#mipNext === other)
            {
                return DDERR_CANNOTDETACHSURFACE;
            }
            // A front buffer this one attached comes away from this end alone.
            if (other.flipNext === this && other.reversedLink)
            {
                const heldOn = other.attachedHeld;
                other.setFlipNext(null, false);
                this.#flipPrev = null;
                other.release(heldOn);
                leaveChain(other);
                leaveChain(this);
                return DD_OK;
            }
            if (this.#flipNext === other && this.#flipReversed)
            {
                return DDERR_CANNOTDETACHSURFACE;
            }
            if (this.#flipNext !== other)
            {
                // Attached the other way round by the program, or attached
                // only by the closure of the loop, is still attached -- it
                // just cannot be taken apart from this end. A link the
                // runtime made the other way is none of this surface's
                // (test_surface_attachment, ddraw1 6469-6470).
                if ((other.flipNext === this && !other.attachedImplicitly)
                    || (this.#flipPrev !== null && this.#chainHead() === other))
                {
                    return DDERR_CANNOTDETACHSURFACE;
                }
                return DDERR_SURFACENOTATTACHED;
            }
            if (this.#flipImplicit)
            {
                return DDERR_CANNOTDETACHSURFACE;
            }
            if (!asAttached(this.#flipVia))
            {
                return DDERR_SURFACENOTATTACHED;
            }
            // Splicing, not truncating: whatever was behind the detached
            // surface moves up to take its place, and the reference it held
            // on that successor transfers here rather than being retaken.
            const successor = other.flipNext;
            const released = this.#flipHeld;
            const successorVia = other.attachedVia;
            const successorHeld = other.attachedHeld;
            const successorImplicit = other.attachedImplicitly;
            other.setFlipNext(null, false);
            other.setFlipPrev(null);
            this.#flipNext = successor;
            this.#flipVia = successorVia;
            this.#flipHeld = successorHeld;
            this.#flipImplicit = successorImplicit;
            successor?.setFlipPrev(this);
            other.release(released);
            leaveChain(other);
            restyleChain(this);
            return DD_OK;
        }

        /**
         * An attached surface, where its caps hold every bit asked for.
         *
         * @param {Surface | null} candidate @param {number} wanted @param {number} wanted2
         */
        #holdingCaps(candidate, wanted, wanted2){
            return candidate !== null && /** @type {any} */ (candidate) !== this
                && (candidate.caps & wanted) === wanted >>> 0
                && (candidate.caps2 & wanted2) === wanted2 >>> 0 ? candidate : null;
        }

        /**
         * The first attached surface whose caps hold every bit asked for.
         * The last buffer of a flip chain counts the front as attached,
         * which is how a walk down the chain comes round again.
         *
         * @param {number} wanted   The DDSCAPS the caller is looking for.
         * @param {number} [wanted2]  DDSCAPS2, from the wider structure.
         * @returns {{ hr: number, surface: Surface | null }}
         */
        getAttachedSurface(wanted, wanted2 = 0){
            noticeDeactivation();
            if (this.#lost)
            {
                return { hr: DDERR_SURFACELOST, surface: null };
            }
            const next = this.#flipNext ?? (this.#flipPrev ? this.#chainHead() : null);
            let found = this.#holdingCaps(this.#mipNext, wanted, wanted2)
                ?? this.#holdingCaps(next, wanted, wanted2)
                ?? this.#holdingCaps(this.#depth, wanted, wanted2);
            for (let index = 0; !found && index < this.#faces.length; index++)
            {
                found = this.#holdingCaps(this.#faces[index], wanted, wanted2);
            }
            if (!found)
            {
                return { hr: DDERR_NOTFOUND, surface: null };
            }
            found.addRef();
            return { hr: DD_OK, surface: found };
        }

        /** @returns {Surface[]} */
        enumAttachedSurfaces(){
            // The last made first: a cube map's faces before the level below its first
            // (Wine's dsurface CubeMapTest).
            const found = [...this.#faces].reverse();
            if (this.#mipNext)
            {
                found.push(this.#mipNext);
            }
            if (this.#flipNext)
            {
                found.push(this.#flipNext);
            }
            if (this.#depth)
            {
                found.push(this.#depth);
            }
            return found;
        }

        /**
         * @param {Surface | null} [target]
         * @param {number} [flags]
         */
        flip(target = null, flags = 0){
            void flags;
            if (!(this.#caps & DDSCAPS_FLIP) || this.#flipNext === null || this.#flipPrev !== null)
            {
                return DDERR_NOTFLIPPABLE;
            }
            if (target !== null && (target === this || !this.#inChain(target)))
            {
                return DDERR_NOTFLIPPABLE;
            }
            // A lost surface says so first: one lost by leaving exclusive
            // mode is lost before it is out of that mode (test_lost_device).
            noticeDeactivation();
            if (this.#lost)
            {
                return DDERR_SURFACELOST;
            }
            // A primary surface in video memory is the screen, and only the
            // exclusive owner of the screen may change what it shows. One
            // held in system memory is a copy and flips regardless.
            if ((this.#caps & DDSCAPS_PRIMARYSURFACE) && !(this.#caps & DDSCAPS_SYSTEMMEMORY)
                && !exclusive())
            {
                return DDERR_NOEXCLUSIVEMODE;
            }
            if (target)
            {
                const swapped = this.#buffer;
                this.#buffer = target.buffer;
                target.setBuffer(swapped);
                this.present();
                return DD_OK;
            }
            const members = this.#chainMembers();
            const first = members[0].buffer;
            for (let index = 0; index < members.length - 1; index++)
            {
                members[index].setBuffer(members[index + 1].buffer);
            }
            members[members.length - 1].setBuffer(first);
            this.present();
            return DD_OK;
        }

        /**
         * Puts the surface over memory the program owns, with a new size,
         * pitch or format if it names one. Only a system-memory surface
         * the runtime does not manage can be moved -- video memory and
         * the screen are not the program's to point elsewhere -- and that
         * is decided before the descriptor is read. The memory has to be
         * named every time: the call hands memory over, it does not
         * resize. The pitch is the program's word, checked only for being
         * a positive whole number of dwords. Everything else the surface
         * has -- keys, palette, attachments -- is kept.
         *
         * @param {SurfaceRequest} request
         * @param {number} flags  The call's own, which are reserved.
         */
        setSurfaceDesc(request, flags){
            if (flags !== 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            if ((this.#caps & DDSCAPS_SYSTEMMEMORY) === 0
                || (this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0
                || (this.#spec.caps2 & (DDSCAPS2_TEXTUREMANAGE | DDSCAPS2_D3DTEXTUREMANAGE)) !== 0)
            {
                return DDERR_INVALIDSURFACETYPE;
            }
            const named = request.flags >>> 0;
            const has = (/** @type {number} */ flag)=>(named & flag) !== 0;
            if ((named & ~SETTABLE_FIELDS) !== 0 || !has(DDSD_LPSURFACE)
                || (request.surfacePointer ?? 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            if (has(DDSD_CAPS) && request.caps !== 0)
            {
                return DDERR_INVALIDCAPS;
            }
            const newPitch = (request.pitch ?? 0) | 0;
            if ((has(DDSD_HEIGHT) && !((request.height ?? 0) > 0))
                || has(DDSD_WIDTH) !== has(DDSD_PITCH)
                || (has(DDSD_WIDTH) && (!((request.width ?? 0) > 0) || newPitch <= 0
                    || (newPitch & 3) !== 0)))
            {
                return DDERR_INVALIDPARAMS;
            }
            if (this.#ownsBuffer)
            {
                free(this.#buffer);
                this.#ownsBuffer = false;
            }
            this.#buffer = /** @type {number} */ (request.surfacePointer);
            if (has(DDSD_WIDTH))
            {
                this.#width = /** @type {number} */ (request.width);
                this.#pitch = newPitch;
            }
            if (has(DDSD_HEIGHT))
            {
                this.#height = /** @type {number} */ (request.height);
            }
            if (has(DDSD_PIXELFORMAT) && request.pixelFormat)
            {
                this.#pixelFormat = request.pixelFormat;
                this.#bpp = bytesPerPixel(this.#pixelFormat);
            }
            this.#uniqueness++;
            return DD_OK;
        }

        /**
         * The ramp a gamma control on this surface holds. Only the
         * primary's reaches the screen, and there it is the display's;
         * another surface's is kept and read back.
         */
        get gammaRamp(){
            return this.#gammaRamp;
        }

        getGammaRamp(){
            return this.#gammaRamp ? this.#gammaRamp.slice() : identityRamp();
        }

        /**
         * @param {(index: number) => number} word  The ramp's words: red,
         *     green and blue, 256 each.
         */
        setGammaRamp(word){
            this.#gammaRamp = Uint16Array.from({ length: GAMMA_WORDS }, (_, index)=>word(index));
            if ((this.#caps & DDSCAPS_PRIMARYSURFACE) !== 0)
            {
                const channel = GAMMA_WORDS / 3;
                options.gamma?.set(this, {
                    red: this.#gammaRamp.subarray(0, channel),
                    green: this.#gammaRamp.subarray(channel, channel * 2),
                    blue: this.#gammaRamp.subarray(channel * 2),
                });
            }
            return DD_OK;
        }

        /**
         * The priority the texture manager evicts by. Kept and read back;
         * nothing is evicted here, so it orders nothing.
         */
        getPriority(){
            const hr = this.#priorityRefusal();
            return { hr, priority: hr === DD_OK ? this.#priority : 0 };
        }

        /** @param {number} value */
        setPriority(value){
            const hr = this.#priorityRefusal();
            if (hr === DD_OK)
            {
                this.#priority = value >>> 0;
            }
            return hr;
        }
    }

    /** The surfaces of the creation being made, listed once all of them are. @type {Surface[]} */
    let made = [];
    /** @param {SurfaceSpec} spec @returns {Surface} */
    function makeSurface(spec){
        const surface = new DrawSurface(spec);
        made.push(surface);
        return surface;
    }

    /**
     * @param {SurfaceRequest | null} request
     * @param {{ version?: 1 | 2 | 4 | 7, outer?: number }} [callOptions]
     * @returns {{ hr: number, surface: Surface | null }}
     */
    function createSurface(request, callOptions = {}){
        const version = callOptions.version ?? 7;
        creating = version;
        try
        {
            return storage.whole(()=>createSurfaceAs(request, callOptions, version),
                { hr: DDERR_OUTOFMEMORY, surface: null }, 'a surface');
        }
        finally
        {
            creating = undefined;
            made = [];
        }
    }

    /**
     * @param {SurfaceRequest | null} request
     * @param {{ version?: 1 | 2 | 4 | 7, outer?: number }} callOptions
     * @param {1 | 2 | 4 | 7} version
     */
    function createSurfaceAs(request, callOptions, version){
        const generation = GENERATION_OF[version];
        noticeScreen();

        // Order matters and is observable. Aggregation is refused before the
        // cooperative level is looked at, and the cooperative level before the
        // descriptor -- so a program that passed a malformed descriptor with no
        // cooperative level set never hears about the descriptor.
        if (callOptions.outer)
        {
            return { hr: CLASS_E_NOAGGREGATION, surface: null };
        }
        if (!levelSet)
        {
            return { hr: DDERR_NOCOOPERATIVELEVELSET, surface: null };
        }
        if (!request)
        {
            return { hr: DDERR_INVALIDPARAMS, surface: null };
        }

        // Without hardware a surface goes where the program did not say:
        // system memory, and a depth buffer the emulation has no format of
        // is refused (Wine's test_caps, DDCREATE_EMULATIONONLY).
        if (options.emulated)
        {
            const depthBits = (request.flags & DDSD_ZBUFFERBITDEPTH) !== 0
                ? request.zBufferBitDepth
                : (request.flags & DDSD_PIXELFORMAT) !== 0
                    && ((request.pixelFormat?.flags ?? 0) & DDPF_ZBUFFER) !== 0
                    ? request.pixelFormat?.bitCount : undefined;
            if ((request.caps & DDSCAPS_ZBUFFER) !== 0 && depthBits !== undefined
                && depthBits !== 16 && depthBits !== 32)
            {
                return { hr: DDERR_INVALIDPIXELFORMAT, surface: null };
            }
            if ((request.caps & (DDSCAPS_SYSTEMMEMORY | DDSCAPS_VIDEOMEMORY
                | DDSCAPS_PRIMARYSURFACE)) === 0)
            {
                request = { ...request, caps: (request.caps | DDSCAPS_SYSTEMMEMORY) >>> 0 };
            }
        }
        // A texture in a format the device does not offer is the
        // emulation's: in system memory, and never in video memory (Wine's
        // test_unsupported_formats).
        if ((request.caps & DDSCAPS_TEXTURE) !== 0 && (request.flags & DDSD_PIXELFORMAT) !== 0
            && request.pixelFormat && options.textureFormat
            && !options.textureFormat(request.pixelFormat))
        {
            if ((request.caps & DDSCAPS_VIDEOMEMORY) !== 0)
            {
                return { hr: DDERR_INVALIDPIXELFORMAT, surface: null };
            }
            if ((request.caps & DDSCAPS_SYSTEMMEMORY) === 0 && ((request.caps2 ?? 0)
                & (DDSCAPS2_TEXTUREMANAGE | DDSCAPS2_D3DTEXTUREMANAGE)) === 0)
            {
                request = { ...request, caps: (request.caps | DDSCAPS_SYSTEMMEMORY) >>> 0 };
            }
        }
        const caps2 = request.caps2 ?? 0;
        const backBufferCount = request.backBufferCount ?? 0;
        const validity = validateSurfaceCaps({
            caps: request.caps,
            caps2,
            backBufferCount,
            hasBackBufferCount: (request.flags & DDSD_BACKBUFFERCOUNT) !== 0,
            hasMipMapCount: (request.flags & DDSD_MIPMAPCOUNT) !== 0,
            exclusive: exclusive(),
            version,
        });
        if (validity.hr !== DD_OK)
        {
            return { hr: validity.hr, surface: null };
        }

        const sizeHr = validateSurfaceSize({
            caps: request.caps,
            width: request.width ?? 0,
            height: request.height ?? 0,
            hasWidth: (request.flags & DDSD_WIDTH) !== 0,
            hasHeight: (request.flags & DDSD_HEIGHT) !== 0,
        });
        if (sizeHr !== DD_OK)
        {
            return { hr: sizeHr, surface: null };
        }
        const keys = /** @type {[number, ColorKey | undefined][]} */ ([
            [DDCKEY_SRCBLT, request.srcColorKey],
            [DDCKEY_DESTBLT, request.destColorKey],
        ]).filter(([, key])=>key !== undefined);
        // A descriptor's key is a colour space: one value is a key, a range
        // is the same refusal SetColorKey gives one under DDCKEY_COLORSPACE.
        if (keys.some(([, key])=>key && key.low >>> 0 !== key.high >>> 0))
        {
            return { hr: DDERR_NOCOLORKEYHW, surface: null };
        }

        // A primary surface is the size and format of the display mode,
        // whatever the caller wrote in the width, height and format fields.
        const primary = (request.caps & DDSCAPS_PRIMARYSURFACE) !== 0;
        const width = primary ? displayMode.width : (request.width ?? 0);
        const height = primary ? displayMode.height : (request.height ?? 0);
        const modeFormat = /** @type {import("./structs.js").PixelFormatFields} */ (
            pixelFormatForDepth(displayMode.bitCount));
        // A pixel format named beside it is the one taken (Wine's dsurface zbufferbitdepth_test).
        const depthRequest = (request.caps & DDSCAPS_ZBUFFER) !== 0
            && (request.flags & (DDSD_ZBUFFERBITDEPTH | DDSD_PIXELFORMAT)) === DDSD_ZBUFFERBITDEPTH;
        if (depthRequest && ![16, 24, 32].includes(request.zBufferBitDepth ?? 16))
        {
            return { hr: request.zBufferBitDepth === 0 ? DDERR_INVALIDPARAMS
                : DDERR_INVALIDPIXELFORMAT, surface: null };
        }
        // The descriptor's format counts only under DDSD_PIXELFORMAT: without it
        // the fields hold whatever the caller left there, zeroes as often as
        // not, and the surface is in the display mode's format.
        const named = (request.flags & DDSD_PIXELFORMAT) !== 0 ? request.pixelFormat : undefined;
        const pixelFormat = depthRequest
            ? depthFormatOfBitDepth(request.zBufferBitDepth ?? 16)
            : (primary || !named ? modeFormat : named);
        const levels = mipLevelCount({
            caps: validity.caps,
            width,
            height,
            mipMapCount: (request.flags & DDSD_MIPMAPCOUNT) !== 0 ? request.mipMapCount ?? 0 : null,
            version,
        });
        // A DXTn surface is made of whole 4x4 blocks, a texture in any memory
        // and an overlay alike (Wine's test_block_formats_creation); only the
        // levels below a texture's top may be any size, and those are made here.
        if (levels === null
            || (blockRowBytes(pixelFormat, width) !== null && ((width | height) & 3) !== 0))
        {
            return { hr: DDERR_INVALIDPARAMS, surface: null };
        }
        // A FOURCC this device does not name (GetFourCCCodes lists DXT1 to
        // DXT5) is one it makes no surface of: its rows have no width here.
        if ((pixelFormat.flags & DDPF_FOURCC) !== 0 && blockRowBytes(pixelFormat, width) === null)
        {
            return { hr: DDERR_INVALIDPIXELFORMAT, surface: null };
        }
        // Memory of the program's own is system memory at a pitch it names, a
        // multiple of four that holds a row (Wine's test_create_surface_pitch).
        /** @type {{ pointer: number, pitch: number } | undefined} */
        let userMemory;
        // Only a texture is allocated when loaded (test_create_surface_pitch).
        if ((request.caps & DDSCAPS_ALLOCONLOAD) !== 0 && (request.caps & DDSCAPS_TEXTURE) === 0)
        {
            return { hr: DDERR_INVALIDCAPS, surface: null };
        }
        if ((request.flags & DDSD_LPSURFACE) !== 0)
        {
            // One block of memory is one surface: no mip chain or cube grows
            // from it, even one level long (Wine's test_user_memory).
            if ((request.caps & (DDSCAPS_VIDEOMEMORY | DDSCAPS_COMPLEX)) !== 0)
            {
                return { hr: DDERR_INVALIDCAPS, surface: null };
            }
            // The program's own memory is taken from IDirectDraw4 on (Wine's
            // ddraw1 and ddraw2 test_create_surface_pitch).
            if (version < 4)
            {
                return { hr: DDERR_INVALIDPARAMS, surface: null };
            }
            const given = (request.pitch ?? 0) | 0;
            const blockRow = blockRowBytes(pixelFormat, width);
            const row = blockRow ?? rowBytes(pixelFormat, width, bytesPerPixel(pixelFormat));
            if ((request.surfacePointer ?? 0) === 0)
            {
                return { hr: DDERR_INVALIDPARAMS, surface: null };
            }
            // Blocks are named by their whole size: dwLinearSize shares
            // lPitch's place, and holds every block row. IDirectDraw7 refuses
            // a pitch for them; IDirectDraw4 takes one, whatever its value
            // (Wine's test_block_formats_creation, ddraw4 and ddraw7).
            if (blockRow !== null)
            {
                const pitched = (request.flags & DDSD_PITCH) !== 0;
                const sized = (request.flags & DDSD_LINEARSIZE) !== 0
                    && (given >>> 0) >= blockRow * Math.ceil(height / 4);
                if (version === 7 ? pitched || !sized : !pitched && !sized)
                {
                    return { hr: DDERR_INVALIDPARAMS, surface: null };
                }
            }
            else if ((request.flags & DDSD_PITCH) === 0 || (given & 3) !== 0 || given < row)
            {
                return { hr: DDERR_INVALIDPARAMS, surface: null };
            }
            userMemory = { pointer: /** @type {number} */ (request.surfacePointer),
                pitch: blockRow ?? given };
        }
        // Windows' 64-bit ddraw.dll has no Direct3D 7 to give a texture to, and its IDirectDraw7
        // says so of one it would make (Wine's ddraw7 test_create_surface_pitch).
        if (options.wide && version === 7 && (request.caps & DDSCAPS_TEXTURE) !== 0)
        {
            return { hr: E_NOINTERFACE, surface: null };
        }
        const owner = OWNING_GENERATIONS.has(generation) ? generation : null;

        // A primary is the screen in the mode it was made in, and its
        // buffers with it: in another mode it cannot be restored.
        const primaryMode = (validity.caps & DDSCAPS_PRIMARYSURFACE) !== 0
            ? { mode: { width: displayMode.width, height: displayMode.height,
                bitCount: displayMode.bitCount } }
            : {};
        // A cube map is its faces, the first of those asked for the one handed
        // back and the others attached to it, each with a mip chain of its own
        // and its own face's bit alone among DDSCAPS2_CUBEMAP_ALLFACES.
        const faceBits = (caps2 & DDSCAPS2_CUBEMAP) === 0 ? [0]
            : [0, 1, 2, 3, 4, 5].map(face=>DDSCAPS2_CUBEMAP_POSITIVEX << face)
                .filter(bit=>(caps2 & bit) !== 0);
        const capsOf = (/** @type {number} */ face)=>(faceBits[face] === 0 ? caps2
            : (caps2 & ~DDSCAPS2_CUBEMAP_ALLFACES) | faceBits[face]);
        /** @param {Surface} top @param {number} faceCaps2 */
        const attachLevels = (top, faceCaps2)=>{
            // Each level holds the one below it, so the chain goes with its top.
            let above = top;
            for (let index = 1; index < levels; index++)
            {
                const level = makeSurface({
                    caps: validity.caps,
                    caps2: faceCaps2 | DDSCAPS2_MIPMAPSUBLEVEL,
                    width: Math.max(1, width >>> index),
                    height: Math.max(1, height >>> index),
                    backBufferCount: 0,
                    pixelFormat,
                    owner: null,
                    implicit: true,
                    mipMapCount: levels - index,
                    version,
                });
                above.setMipNext(level);
                above = level;
            }
        };
        const front = makeSurface({
            caps: validity.caps,
            caps2: capsOf(0),
            width,
            height,
            backBufferCount: validity.flipChain ? backBufferCount : 0,
            pixelFormat,
            owner,
            implicit: false,
            mipMapCount: levels,
            ...primaryMode,
            ...(userMemory ? { userMemory } : {}),
        });

        attachLevels(front, capsOf(0));
        front.setFaces(faceBits.slice(1).map((_, index)=>{
            const face = makeSurface({
                caps: validity.caps,
                caps2: capsOf(index + 1),
                width,
                height,
                backBufferCount: 0,
                pixelFormat,
                owner: null,
                implicit: true,
                mipMapCount: levels,
                version,
            });
            attachLevels(face, capsOf(index + 1));
            return face;
        }));

        if (validity.flipChain)
        {
            let previous = front;
            for (let index = 0; index < backBufferCount; index++)
            {
                const back = makeSurface({
                    caps: backBufferCaps(validity.caps, index === 0),
                    caps2,
                    width,
                    height,
                    // Only the front buffer knows how long the chain is; every
                    // buffer behind it reports zero.
                    backBufferCount: 0,
                    pixelFormat,
                    owner: null,
                    implicit: true,
                    ...primaryMode,
                });
                previous.setFlipNext(back, true);
                back.setFlipPrev(previous);
                previous = back;
            }
        }

        // There is room for all of it: it is the program's from here on.
        made.forEach(surface=>surfaces.add(surface));
        if (owner)
        {
            addRef(owner);
        }
        for (const [which, key] of keys)
        {
            front.setColorKey(which, key ?? null);
        }
        return { hr: DD_OK, surface: front };
    }

    const directDraw = {
        get destroyed(){
            return destroyed;
        },
        /** Has `told` called as the last reference goes, a device's or a buffer's included. @param {() => void} told */
        whenGone(told){
            tellGone = told;
        },
        get cooperativeLevel(){
            return cooperativeLevel;
        },
        get cooperativeWindow(){
            return cooperativeWindow;
        },
        get focusWindow(){
            return focusWindow;
        },
        get deviceWindow(){
            return deviceWindow;
        },
        /** Whether leaving exclusive mode puts the display mode back. */
        get restoresMode(){
            return !levelOfFirst;
        },
        /** The first generation's SetCooperativeLevel succeeded. */
        noteLevelOfFirst(){
            levelOfFirst = true;
        },

        /**
         * The window the screen is held through lost the activation, or
         * regained it. Losing it takes the screen's memory, as the
         * application's deactivation does.
         *
         * @param {boolean} inactive
         */
        setWindowInactive(inactive){
            noticeDeactivation();
            windowInactive = inactive;
            if (inactive && exclusive())
            {
                loseVideoMemory();
            }
        },
        /**
         * The bytes its surfaces in video memory take, which the memory a
         * program is told is free goes down by (Wine's test_create_surface_pitch).
         */
        /** Whether the object was made without hardware (DDCREATE_EMULATIONONLY). */
        get emulated(){
            return options.emulated === true;
        },
        /** Whether the object was made with the hardware alone (DDCREATE_HARDWAREONLY). */
        get hardwareOnly(){
            return options.hardwareOnly === true;
        },

        get videoBytes(){
            let bytes = 0;
            for (const surface of surfaces)
            {
                if ((surface.caps & DDSCAPS_VIDEOMEMORY) !== 0)
                {
                    bytes += surface.pitch * surface.height;
                }
            }
            return bytes;
        },
        get surfaceCount(){
            return surfaces.size;
        },

        /**
         * @param {(surface: Surface, rect: Rect | null, value: number) => void} watcher
         * @returns {() => void} what stops it
         */
        watchDepthFills(watcher){
            depthFillWatchers.add(watcher);
            return ()=>{
                depthFillWatchers.delete(watcher);
            };
        },

        /**
         * @param {(surface: Surface, rect: Rect | null, value: number) => boolean} watcher
         * @returns {() => void} what stops it
         */
        watchColorFills(watcher){
            colorFillWatchers.add(watcher);
            return ()=>{
                colorFillWatchers.delete(watcher);
            };
        },

        /**
         * @param {PixelWatcher} watcher
         * @returns {() => void} what stops it
         */
        watchPixels(watcher){
            pixelWatchers.add(watcher);
            return ()=>{
                pixelWatchers.delete(watcher);
            };
        },

        /** @param {string} [generation] */
        refCount(generation = seed){
            return counts.get(generation) ?? 0;
        },
        /** @param {string} [generation] */
        addRef(generation = seed){
            return addRef(generation);
        },
        /** @param {string} [generation] */
        release(generation = seed){
            return release(generation);
        },
        queryInterface,
        legacyD3dGeneration: legacyD3dGenerationHeld,
        d3dGenerationFor,

        /**
         * What SetCooperativeLevel's flags ask before anything changes: a
         * refusal, a focus window named and nothing more (an answer as
         * well), or the level to set, made for a window DirectDraw makes
         * itself first when `deviceWindow` (Wine's
         * test_coop_level_create_device_window).
         *
         * @param {number} window
         * @param {number} flags
         * @returns {number | { deviceWindow: boolean }}
         */
        planCooperativeLevel(window, flags){
            if ((flags & (DDSCL_SETFOCUSWINDOW | DDSCL_NORMAL | DDSCL_EXCLUSIVE)) === 0
                || ((flags & DDSCL_CREATEDEVICEWINDOW) !== 0 && (flags & DDSCL_EXCLUSIVE) === 0))
            {
                return DDERR_INVALIDPARAMS;
            }
            const naming = DDSCL_SETFOCUSWINDOW | DDSCL_CREATEDEVICEWINDOW;
            if ((flags & naming) === DDSCL_SETFOCUSWINDOW)
            {
                // Naming the focus window is a call of its own.
                const alone = DDSCL_MULTITHREADED | DDSCL_FPUSETUP | DDSCL_FPUPRESERVE
                    | DDSCL_ALLOWREBOOT | DDSCL_ALLOWMODEX | DDSCL_SETDEVICEWINDOW | DDSCL_NORMAL
                    | DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN;
                return (flags & alone) !== 0 ? DDERR_INVALIDPARAMS : this.setFocusWindow(window);
            }
            if ((flags & DDSCL_EXCLUSIVE) === 0)
            {
                return { deviceWindow: false };
            }
            if ((flags & DDSCL_FULLSCREEN) === 0
                || (window === 0 && (flags & DDSCL_CREATEDEVICEWINDOW) === 0))
            {
                return DDERR_INVALIDPARAMS;
            }
            if ((flags & DDSCL_CREATEDEVICEWINDOW) !== 0 && focusWindow === 0
                && (flags & DDSCL_SETFOCUSWINDOW) === 0)
            {
                return DDERR_NOFOCUSWINDOW;
            }
            return { deviceWindow: (flags & DDSCL_CREATEDEVICEWINDOW) !== 0 };
        },

        /**
         * The window made for the device. It is the object's whatever comes
         * after: a focus window refused next leaves it made, and normal mode
         * takes it away.
         *
         * @param {number} window
         */
        deviceWindowMade(window){
            deviceWindow = window;
        },

        /** @param {number} window */
        setFocusWindow(window){
            if (exclusive() && cooperativeWindow !== 0)
            {
                return DDERR_HWNDALREADYSET;
            }
            focusWindow = window;
            return DD_OK;
        },

        /**
         * @param {number} window
         * @param {number} flags
         * @param {{ putsModeBack?: boolean }} [leaving]  giving exclusive mode back
         *     puts the mode back, which takes the screen's memory even when the
         *     mode was the registry's all along, unless the level stays full
         *     screen (Wine's test_lost_device and test_flip, from IDirectDraw2 on)
         */
        setCooperativeLevel(window, flags, { putsModeBack = false } = {}){
            // Taking the screen exclusively is what invalidates what is on it.
            // Giving it back does not: the surfaces stay valid until somebody
            // claims the screen again, which is the order a program observes.
            const takingExclusive = (flags & DDSCL_EXCLUSIVE) !== 0 && !exclusive();
            const givingBack = (flags & (DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN)) === 0 && exclusive()
                && putsModeBack;
            // A deactivation while the screen was held is settled before the
            // level changes, and one before it was taken is not this level's.
            noticeDeactivation();
            cooperativeLevel = flags >>> 0;
            cooperativeWindow = window;
            levelSet = true;
            if ((flags & DDSCL_EXCLUSIVE) === 0)
            {
                focusWindow = 0;
                deviceWindow = 0;
            }
            if (takingExclusive)
            {
                windowInactive = false;
            }
            if (takingExclusive || givingBack)
            {
                loseVideoMemory();
            }
            return DD_OK;
        },

        /**
         * Whether the screen is this object's to draw on. Exclusive mode is
         * the screen held, lost while the application is not the active one
         * and held again once it is back; normal mode holds nothing to lose,
         * and hears only that another object holds the screen. A display
         * mode changed under a normal-mode object (DDERR_WRONGMODE) is not
         * answered: nothing here changes it behind a program's back.
         *
         * @param {{ heldElsewhere?: boolean }} [display]
         */
        testCooperativeLevel({ heldElsewhere = false } = {}){
            noticeDeactivation();
            if (exclusive())
            {
                return screenWithheld() ? DDERR_NOEXCLUSIVEMODE : DD_OK;
            }
            return heldElsewhere ? DDERR_EXCLUSIVEMODEALREADYSET : DD_OK;
        },

        createSurface,

        get displayMode(){
            noticeScreen();
            return { ...displayMode };
        },

        /** The mode as this object set it, before the display has been told. */
        get ownMode(){
            return { ...displayMode };
        },

        /** Whether this object set a mode it has not put back (RestoreDisplayMode). */
        get modeSet(){
            return modeSet;
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} bitCount
         * @param {number} [refreshRate]
         */
        setDisplayMode(width, height, bitCount, refreshRate = 0){
            // A zero extent is accepted and changes nothing: programs pass one
            // and expect success, and the mode they had is the mode they keep.
            // No cooperative level is needed to set a mode.
            if (!(width > 0) || !(height > 0))
            {
                return DD_OK;
            }
            if (pixelFormatForDepth(bitCount) === null)
            {
                return DDERR_INVALIDMODE;
            }
            noticeScreen();
            changeDisplayMode({ width, height, bitCount, refreshRate });
            screenSeen = { width, height };
            modeSet = true;
            return DD_OK;
        },

        /** The registry's mode back, read now: what the display was last told to keep. */
        restoreDisplayMode(){
            noticeScreen();
            const registry = options.registryMode?.() ?? nativeMode;
            changeDisplayMode({ width: registry.width, height: registry.height,
                bitCount: nativeMode.bitCount, refreshRate: 0 });
            screenSeen = { width: registry.width, height: registry.height };
            modeSet = false;
            return DD_OK;
        },

        /**
         * @param {number} paletteCaps
         * @param {number[]} entries
         * @param {{ version?: 1 | 2 | 4 | 7, outer?: number }} [callOptions]
         */
        createPalette(paletteCaps, entries, callOptions = {}){
            if (callOptions.outer)
            {
                return { hr: CLASS_E_NOAGGREGATION, palette: null };
            }
            if (!levelSet)
            {
                return { hr: DDERR_NOCOOPERATIVELEVELSET, palette: null };
            }
            const generation = GENERATION_OF[callOptions.version ?? 7];
            const owner = OWNING_GENERATIONS.has(generation) ? generation : null;
            if (owner)
            {
                addRef(owner);
            }
            return { hr: DD_OK, palette: makePalette(paletteCaps, entries, owner) };
        },

        /**
         * A clipper is the one child that does not tie itself to the object
         * that made it: DirectDraw can hand one out with no ddraw object at
         * all, so making one here takes no reference either.
         *
         * @param {number} flags
         * @param {{ outer?: number }} [callOptions]
         */
        createClipper(flags, callOptions = {}){
            void flags;
            if (callOptions.outer)
            {
                return { hr: CLASS_E_NOAGGREGATION, clipper: null };
            }
            return { hr: DD_OK, clipper: makeClipper() };
        },

        restoreAllSurfaces(){
            noticeDeactivation();
            if (screenWithheld())
            {
                return DDERR_WRONGMODE;
            }
            // Every surface that can come back does; the first that cannot
            // is what the program is told, so it does not take a lost
            // primary for a restored one.
            let answer = DD_OK;
            for (const surface of surfaces)
            {
                const hr = surface.restore();
                answer = answer === DD_OK ? hr : answer;
            }
            return answer;
        },

        /**
         * Storage from the same allocator surfaces come from, for a sibling
         * API whose objects live beside them: a Direct3D vertex buffer is a
         * guest allocation exactly as a surface is.
         *
         * @param {number} bytes
         * @returns {number} 0 where the heap has no room
         */
        allocateStorage(bytes){
            return storage.whole(()=>allocate(bytes), 0, 'a buffer');
        },

        /** @param {number} address  What allocateStorage handed out. */
        freeStorage(address){
            free(address);
        },

        /** @returns {Surface[]} every surface alive, in creation order */
        allSurfaces(){
            return [...surfaces];
        },

        /** @returns {Surface | null} the primary surface, if a program has made one */
        primarySurface(){
            for (const surface of surfaces)
            {
                if ((surface.caps & DDSCAPS_PRIMARYSURFACE) !== 0)
                {
                    return surface;
                }
            }
            return null;
        },

        /** @param {number} handle @returns {Surface | null} the surface a DC was taken on */
        surfaceWithDc(handle){
            for (const surface of surfaces)
            {
                if (surface.dc === (handle >>> 0))
                {
                    return surface;
                }
            }
            return null;
        },
    };
    return directDraw;
}
