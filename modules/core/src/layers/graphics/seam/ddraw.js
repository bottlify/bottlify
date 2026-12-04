/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectDraw, between a guest call and the object that implements it.
 *
 * As with `d3d8.js`, everything here is translation: a slot reads the words
 * the guest pushed, turns pointers into structures and interface pointers into
 * objects, calls the method `ddraw/` already has, and writes back whatever the
 * caller left room for. Two things make this seam larger than that one:
 *
 * - **Four generations of one object, five of another.** A program written
 *   against IDirectDraw2 and one written against IDirectDraw7 call the same
 *   method by different slot numbers, hand over descriptors of different
 *   sizes, and are owed different reference-counting. The tables in
 *   `vtables.js` settle the slots; the version threaded through every method
 *   here settles the rest, so a CreateSurface through the second generation
 *   takes no reference on the object and a Lock through the fourth reads the
 *   longer descriptor.
 * - **Pixels move.** A blit copies guest memory to guest memory, a lock hands
 *   out an address into it, and a device context on a surface has to be one
 *   GDI can draw through -- which is why this seam is handed a way to make one
 *   over a given address and a way to say the screen has changed, and does
 *   neither itself.
 *
 * The reference counts are the one place the seam adds a fact of its own.
 * The bridge names the interface an AddRef, Release or QueryInterface is for
 * by its identifier; the object model names a generation. The map between
 * the two lives here, and the object handed to the publisher is a facade over
 * the model that applies it -- so a reference taken through IDirectDraw7 lands
 * in IDirectDraw7's count and nowhere else.
 *
 * The three enumerations call back into guest code once per item. They are
 * asynchronous -- a call into the guest is -- and answer with a promise the
 * bridge suspends the caller on. Without a way to call the guest they report
 * success having named nothing, which is what a program with nothing to
 * enumerate would see, and is said so where each of them lives.
 */

import {
    describe, IDIRECTDRAW7_SLOTS, IDIRECTDRAW4_SLOTS, IDIRECTDRAW2_SLOTS, IDIRECTDRAW_SLOTS,
    IDIRECTDRAWSURFACE7_SLOTS, IDIRECTDRAWSURFACE4_SLOTS, IDIRECTDRAWSURFACE3_SLOTS,
    IDIRECTDRAWSURFACE2_SLOTS, IDIRECTDRAWSURFACE_SLOTS, IDIRECTDRAWPALETTE_SLOTS,
    IDIRECTDRAWCLIPPER_SLOTS,
} from './vtables.js';
import { IDIRECTDRAWGAMMACONTROL_SLOTS } from './vtables-ddraw.js';
import { IID_IUNKNOWN } from '../../win32/ole32/objects.js';
import {
    IID_IDirectDraw, IID_IDirectDraw2, IID_IDirectDraw4, IID_IDirectDraw7,
    IID_IDirectDrawSurface, IID_IDirectDrawSurface2, IID_IDirectDrawSurface3,
    IID_IDirectDrawSurface4, IID_IDirectDrawSurface7, IID_IDirectDrawPalette,
    IID_IDirectDrawClipper, IID_IDirectDrawGammaControl, IID_IDirect3D, IID_IDirect3D2,
    IID_IDirect3D3, IID_IDirect3DTexture, IID_IDirect3DTexture2, IID_IDirectDrawColorControl,
} from './iids.js';
import {
    DDBLTFX, DDCAPS, DDCAPS_SIZES, DDCOLORKEY, DDSCAPS2, RECT, createFields, } from './structs.js';
import {
    DDDEVICEIDENTIFIER2, DDSURFACEDESC, DDSURFACEDESC2, MAX_DDDEVICEID_STRING, bytesPerPixel,
    readSurfaceDesc, writePixelFormat, writeSurfaceDesc,
} from '../ddraw/structs.js';
import {
    DDBLTFAST_DESTCOLORKEY, DDBLTFAST_SRCCOLORKEY, DDBLT_COLORFILL, DDBLT_DEPTHFILL,
    DDBLT_KEYDEST, DDBLT_KEYDESTOVERRIDE, DDBLT_KEYSRC, DDBLT_WAIT, DDERR_DCALREADYCREATED,
    DDERR_NOCLIPLIST, E_FAIL,
    DDBLT_KEYSRCOVERRIDE, DDPF_ZBUFFER, DDCAPS2_CANRENDERWINDOWED, DDCAPS2_CERTIFIED,
    DDCAPS2_PRIMARYGAMMA,
    DDCAPS2_WIDESURFACES, DDCAPS_3D, DDCAPS_BLT, DDCAPS_BLTCOLORFILL, DDCAPS_BLTDEPTHFILL,
    DDCAPS_BLTSTRETCH, DDCAPS_CANBLTSYSMEM,
    DDCAPS_COLORKEY, DDCAPS_GDI, DDCAPS_PALETTE, DDCKEYCAPS_DESTBLT, DDCKEYCAPS_SRCBLT,
    DDFXCAPS_BLTMIRRORLEFTRIGHT, DDFXCAPS_BLTMIRRORUPDOWN, ROP,
    DDCKEY_DESTBLT, DDCKEY_SRCBLT, DDERR_ALREADYINITIALIZED, DDERR_INVALIDPARAMS,
    DDERR_NOTAOVERLAYSURFACE, DDERR_NOTFLIPPABLE, DDERR_NOTFOUND, DDERR_SURFACEBUSY,
    DDERR_SURFACELOST, DDERR_UNSUPPORTED, DDERR_BLTFASTCANTCLIP, DDPCAPS_1BIT, DDPCAPS_2BIT,
    DDPCAPS_4BIT,
    DDPCAPS_8BIT, DDPCAPS_ALLOW256,
    DDPCAPS_PRIMARYSURFACE, DDPF_ALPHAPIXELS, DDPF_FOURCC, DDPF_RGB, DDSCAPS_3DDEVICE, DXT_CODES,
    DDSCAPS_BACKBUFFER, DDSCAPS_COMPLEX,
    DDSCAPS_FLIP, DDSCAPS_FRONTBUFFER, DDSCAPS_LOCALVIDMEM, DDSCAPS_MIPMAP, DDSCAPS_OFFSCREENPLAIN,
    DDSCAPS_PALETTE,
    DDSCAPS_PRIMARYSURFACE, DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE, DDSCAPS_VIDEOMEMORY,
    DDSCAPS_ZBUFFER, DDSCL_CREATEDEVICEWINDOW, DDSCL_EXCLUSIVE, DDSCL_FULLSCREEN,
    DDSCL_NOWINDOWCHANGES, DDSCL_SETFOCUSWINDOW, DDERR_NOHWND,
    DDERR_NOEXCLUSIVEMODE, DDSD_BACKBUFFERCOUNT,
    DDSD_CAPS, DDSD_CKDESTBLT, DDSD_CKSRCBLT, DDSD_HEIGHT, DDSD_LINEARSIZE, DDSD_MIPMAPCOUNT,
    DDSD_PITCH,
    DDSD_PIXELFORMAT, DDSD_REFRESHRATE, DDSD_WIDTH, DD_OK, DDGDI_GETHOSTIDENTIFIER,
} from '../ddraw/constants.js';
import { DDBD_16, DDBD_32, DEVICE_IDS } from '../d3d7/constants.js';
import { pixelFormatForDepth } from '../ddraw/objects.js';
import { blitRooms, blt, bltFast } from '../ddraw/blit.js';
import { ADAPTER_GUID, describeAdapter } from './adapter.js';
import { createRaster } from './raster.js';
import { DDRAW_PRIVATE_DATA, createPrivateData } from './privatedata.js';
import { textureFormatOffered } from './texture-formats.js';
import { DISPLAY_DRIVER, REFRESH_HZ, displayModes, registryMode } from '../../win32/user32/display.js';
import { readGuid } from '../../../system/guid.js';
import { wholeAddress } from '../../../system/address.js';

/** The classes DDRAW.dll's DllGetClassObject makes. */
const CLSID_DirectDraw = '{D7B70EE0-4340-11CF-B063-0020AFC2CD35}';
const CLSID_DirectDraw7 = '{3C305196-50DB-11D3-9CFE-00C04FD930C5}';
const IID_IUnknown = '{00000000-0000-0000-C000-000000000046}';
const IID_IClassFactory = '{00000001-0000-0000-C000-000000000046}';
/** IClassFactory, after IUnknown's three. */
const ICLASSFACTORY_SLOTS = /** @type {[string, number][]} */ ([
    ['CreateInstance', 3],
    ['LockServer', 1],
]);
/**
 * The Blt flags a colour fill may carry and still be only a fill: DDBLT_ASYNC,
 * DDBLT_WAIT and DDBLT_DONOTWAIT say when, not what.
 */
const FILL_ONLY_FLAGS = DDBLT_COLORFILL | 0x00000200 | DDBLT_WAIT | 0x08000000;

/**
 * Whether a Blt's destination rectangle -- null for the whole -- lies within
 * the surface, edges the right way round.
 *
 * @param {{ left: number, top: number, right: number, bottom: number } | null} rect
 * @param {{ width: number, height: number }} surface
 */
const rectFitsSurface = (rect, surface)=>rect === null || (rect.left >= 0 && rect.top >= 0
    && rect.right > rect.left && rect.bottom > rect.top && rect.right <= surface.width
    && rect.bottom <= surface.height);

const E_POINTER = 0x80004003 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
const CLASS_E_CLASSNOTAVAILABLE = 0x80040111 | 0;

/** WaitForVerticalBlank: which edge of the blank to return at. */
const DDWAITVB_BLOCKBEGIN = 0x00000001;
const DDWAITVB_BLOCKBEGINEVENT = 0x00000002;
const DDWAITVB_BLOCKEND = 0x00000004;

/** The Direct3D 7 interface, whose count is IDirectDraw7's. */
const IID_IDirect3D7 = '{F5049E77-4861-11D2-A407-00A0C90629A8}';

/** The older Direct3D interfaces, which share the count of one earlier generation. */
const LEGACY_D3D_IIDS = Object.freeze(new Set([IID_IDirect3D, IID_IDirect3D2, IID_IDirect3D3]));

/** DDGAMMARAMP: red, green and blue, 256 words each. */
const DDGAMMARAMP_BYTES = 3 * 256 * 2;

/** A pointer argument the call could not use: the generic COM refusal. */
const E_INVALIDARG = 0x80070057;

/**
 * What the caps report as video memory where the graphics layer names no
 * figure (`videoMemory`): a round number nothing here measures.
 */
const VIDEO_MEMORY = 256 << 20;

/** The surfaces CreateSurface builds and the places it puts them. */
const SURFACE_CAPS = (DDSCAPS_BACKBUFFER | DDSCAPS_COMPLEX | DDSCAPS_FLIP | DDSCAPS_FRONTBUFFER
    | DDSCAPS_OFFSCREENPLAIN | DDSCAPS_PRIMARYSURFACE | DDSCAPS_SYSTEMMEMORY | DDSCAPS_TEXTURE
    | DDSCAPS_3DDEVICE | DDSCAPS_VIDEOMEMORY | DDSCAPS_ZBUFFER | DDSCAPS_MIPMAP
    | DDSCAPS_LOCALVIDMEM) >>> 0;

/** What the emulation (HEL) says it makes, as Windows 8 and later report it. */
const HEL_SURFACE_CAPS = (DDSCAPS_FLIP | DDSCAPS_OFFSCREENPLAIN | DDSCAPS_PALETTE
    | DDSCAPS_PRIMARYSURFACE | DDSCAPS_TEXTURE | DDSCAPS_ZBUFFER | DDSCAPS_MIPMAP) >>> 0;

/** What an enumeration callback answers to go on, and to stop. */
const DDENUMRET_CANCEL = 0;

/** DirectDrawEnumerateEx flags: which devices besides the primary to name. */
const DDENUM_KNOWN = 0x00000007;

/** EnumSurfaces flags: which surfaces the caller wants named. */
const DDENUMSURFACES_ALL = 0x00000001;
const DDENUMSURFACES_MATCH = 0x00000002;
const DDENUMSURFACES_NOMATCH = 0x00000004;
const DDENUMSURFACES_CANBECREATED = 0x00000008;
const DDENUMSURFACES_DOESEXIST = 0x00000010;

/** A message to every top-level window, and the one that tells them the display's size. */
const HWND_BROADCAST = 0xffff;
const SMTO_ABORTIFHUNG = 0x0002;
/**
 * How long a mode's WM_DISPLAYCHANGE waits for each window, as the system's
 * own broadcast does (user32 DISPLAY_CHANGE_WAIT_MS): a thread that does not
 * answer holds no mode change.
 */
const DISPLAY_CHANGE_WAIT_MS = 2000;
const WM_DISPLAYCHANGE = 0x007e;

/** The window DirectDraw makes for a device: its class and title, a popup, shown. */
const DEVICE_WINDOW = 'DirectDrawDeviceWnd';
const WS_POPUP = 0x80000000;
const SW_SHOW = 5;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;

/** @param {unknown} value @param {(answer: any) => any} then */
const andThen = (value, then)=>(typeof (/** @type {any} */ (value))?.then === 'function'
    ? /** @type {Promise<unknown>} */ (value).then(then) : then(value));

/** The depths a display mode can be set to; the sizes are the display's (user32/display.js). */
const DEPTHS = Object.freeze([8, 16, 32]);

/** RGNDATAHEADER: a size, a type that is always rectangles, a count, a byte size, a bound. */
const RGNDATAHEADER = Object.freeze({
    dwSize: 0x00,
    iType: 0x04,
    nCount: 0x08,
    nRgnSize: 0x0c,
    rcBound: 0x10,
    SIZE: 0x20,
});
const RDH_RECTANGLES = 1;

/**
 * The descriptor a size names: DDSURFACEDESC or DDSURFACEDESC2, whichever
 * generation the interface is (Wine's test_surface_desc_size: every
 * generation's Lock and GetDisplayMode take both).
 *
 * @param {number} size
 * @returns {typeof DDSURFACEDESC | typeof DDSURFACEDESC2 | null}
 */
function describedBy(size){
    return size === DDSURFACEDESC.SIZE ? DDSURFACEDESC
        : size === DDSURFACEDESC2.SIZE ? DDSURFACEDESC2 : null;
}

/**
 * What a Lock writes into. A texture in system memory made through
 * IDirectDraw7 takes a descriptor of any size, written as the newer one from
 * its size up and as the older below (Windows sets the texture stage of a
 * 248-byte one and leaves a 12-byte one's alone; nothing past the newer layout
 * is touched); one made through an older generation does not.
 *
 * @param {{ caps: number, generation: string }} surface
 * @param {number} size
 */
function lockLayoutOf(surface, size){
    const named = describedBy(size);
    if (named || surface.generation !== '7'
        || (surface.caps & (DDSCAPS_TEXTURE | DDSCAPS_VIDEOMEMORY)) !== DDSCAPS_TEXTURE)
    {
        return named;
    }
    return size >= DDSURFACEDESC2.SIZE ? DDSURFACEDESC2 : DDSURFACEDESC;
}

/**
 * Which generation an IDirectDraw version number names, and which surface
 * generation a surface made through it is handed back as. A program that asks
 * IDirectDraw2 for a surface gets IDirectDrawSurface (the first), not the
 * second: the two numberings never lined up.
 */
const GENERATIONS = Object.freeze({
    1: { id: IID_IDirectDraw, name: 'IDirectDraw', slots: IDIRECTDRAW_SLOTS,
        surface: IID_IDirectDrawSurface, layout: DDSURFACEDESC },
    2: { id: IID_IDirectDraw2, name: 'IDirectDraw2', slots: IDIRECTDRAW2_SLOTS,
        surface: IID_IDirectDrawSurface, layout: DDSURFACEDESC },
    4: { id: IID_IDirectDraw4, name: 'IDirectDraw4', slots: IDIRECTDRAW4_SLOTS,
        surface: IID_IDirectDrawSurface4, layout: DDSURFACEDESC2 },
    7: { id: IID_IDirectDraw7, name: 'IDirectDraw7', slots: IDIRECTDRAW7_SLOTS,
        surface: IID_IDirectDrawSurface7, layout: DDSURFACEDESC2 },
});

/** The surface generations, with the descriptor each takes and the ddraw interface it names. */
const SURFACE_GENERATIONS = Object.freeze([
    { id: IID_IDirectDrawSurface, slots: IDIRECTDRAWSURFACE_SLOTS, layout: DDSURFACEDESC,
        ddraw: 'IDirectDraw' },
    { id: IID_IDirectDrawSurface2, slots: IDIRECTDRAWSURFACE2_SLOTS, layout: DDSURFACEDESC,
        ddraw: 'IDirectDraw' },
    { id: IID_IDirectDrawSurface3, slots: IDIRECTDRAWSURFACE3_SLOTS, layout: DDSURFACEDESC,
        ddraw: 'IDirectDraw' },
    { id: IID_IDirectDrawSurface4, slots: IDIRECTDRAWSURFACE4_SLOTS, layout: DDSURFACEDESC2,
        ddraw: 'IDirectDraw4' },
    { id: IID_IDirectDrawSurface7, slots: IDIRECTDRAWSURFACE7_SLOTS, layout: DDSURFACEDESC2,
        ddraw: 'IDirectDraw7' },
]);

/** Each surface interface's own count (`surfaceCountOf`). */
const SURFACE_COUNTS = Object.freeze({
    [IID_IDirectDrawSurface]: '1', [IID_IDirectDrawSurface2]: '2',
    [IID_IDirectDrawSurface3]: '3', [IID_IDirectDrawSurface4]: '4',
    [IID_IDirectDrawSurface7]: '7', [IID_IDirectDrawGammaControl]: 'gamma',
    // A first-generation device is part of the surface it was asked of, and
    // counts with its IDirectDrawSurface (ddraw1 test_device_qi, test_rt_caps).
    [DEVICE_IDS.HAL]: '1', [DEVICE_IDS.RGB]: '1',
});

/**
 * Which of a surface's counts an interface keeps: each surface generation
 * and the gamma control their own; the texture interfaces the count of the
 * surface they were made beside (the fourth's, or the first's), and IUnknown
 * the first's (Wine's ddraw test_surface_qi, every version).
 *
 * @param {string} key  An interface identifier, or a count's name.
 * @param {string} own  The generation the surface was created as.
 * @returns {string}
 */
const surfaceCountOf = (key, own)=>{
    if (key === IID_IDirect3DTexture || key === IID_IDirect3DTexture2)
    {
        return own === '4' ? '4' : '1';
    }
    return /** @type {Record<string, string>} */ (SURFACE_COUNTS)[key]
        ?? (key === IID_IUNKNOWN ? '1' : key);
};

/**
 * Whether a surface answers QueryInterface for an interface: a surface of the
 * seventh generation is no Direct3D texture, and no first-generation device is
 * made of it (test_surface_qi).
 *
 * @param {string} key @param {string} own
 */
const surfaceSupports = (key, own)=>own !== '7'
    || (key !== IID_IDirect3DTexture && key !== IID_IDirect3DTexture2
        && !(/** @type {string[]} */ (Object.values(DEVICE_IDS))).includes(key));

/**
 * What a surface's QueryInterface answers for an interface it has not: a
 * surface of the generations Direct3D textures live beside refuses with
 * E_INVALIDARG, the colour control aside; a seventh-generation one with
 * E_NOINTERFACE (test_surface_qi).
 *
 * @param {string} key @param {string} own
 */
const surfaceRefusal = (key, own)=>(own !== '7' && key !== IID_IDirectDrawColorControl
    ? E_INVALIDARG : E_NOINTERFACE);

/**
 * The generation an interface identifier names, or null.
 *
 * @param {string} id
 * @returns {1 | 2 | 4 | 7 | null}
 */
function versionOf(id){
    const found = /** @type {(1 | 2 | 4 | 7)[]} */ ([1, 2, 4, 7]).find(
        version=>GENERATIONS[version].id === id);
    return found ?? null;
}

/**
 * @typedef {Object} SurfaceDcServices
 *     How a device context over a surface's own pixels is made and unmade.
 *     GDI owns device contexts; this seam only knows where the pixels are.
 * @property {(attributes: import('../ddraw/objects.js').DcAttributes) => number} createSurfaceDc
 * @property {(handle: number) => void} deleteSurfaceDc
 * @property {() => number} [displayDc]  A device context of the display, which
 *     GetSurfaceFromDC names as the one a surface's DC is made for.
 */

/**
 * @typedef {Object} PresentedSurface
 *     What the primary surface shows, for whoever puts it on the screen.
 * @property {number} buffer     Guest address of row zero.
 * @property {number} width
 * @property {number} height
 * @property {number} pitch
 * @property {number} bitCount
 * @property {number[] | null} palette  256 PALETTEENTRY dwords when the surface is indexed.
 */

/**
 * The DXTn FOURCCs whose blocks a copy decodes, by the S3TC kind they share;
 * DXT2 and DXT4 are their unmultiplied siblings' blocks.
 *
 * @type {Readonly<Record<number, import('../../media/internal/s3tc.js').S3tcKind>>}
 */
const S3TC_OF_FOURCC = Object.freeze({
    0x31545844: 'dxt1',
    0x32545844: 'dxt3',
    0x33545844: 'dxt3',
    0x34545844: 'dxt5',
    0x35545844: 'dxt5',
});

/**
 * @param {Object} deps
 * @param {any} deps.publisher    From createPublisher.
 * @param {any} deps.memory       readMemory/writeMemory.
 * @param {() => any} deps.screen The display this build is configured for.
 * @param {SurfaceDcServices} [deps.gdi]
 * @param {(surface: PresentedSurface, window: number, exclusive: boolean) => void}
 *     [deps.present]  Shows the primary, told whose window it is.
 * @param {() => Promise<void> | null} [deps.flipQueued]
 *     A flip queued a frame of the primary: what the call waits on before it
 *     answers, or null. Absent, a flip never waits.
 * @param {(call: { entry: number, args: number[], thread?: any })
 *          => Promise<number>} [deps.callGuest]
 * @param {() => any} [deps.currentThread]
 *        The bridge's way into guest code, for the enumerations.
 * @param {<T>(thread: unknown, fn: () => T) => T} [deps.answering]
 *        Runs `fn` as the call of `thread`, for what the windows hear of a
 *        mode once the window placed in it has been told.
 * @param {{ allocate: (bytes: number) => number, free: (address: number) => void }}
 *     [deps.privateHeap]  The process heap, where SetPrivateData keeps the bytes it is given.
 * @param {{ allocate: (bytes: number) => number }} [deps.scratch]
 *        Guest memory for the descriptor a callback is shown. One block is
 *        taken and reused: a descriptor is the callback's to read while it
 *        runs and nobody's afterwards.
 * @param {(name: string) => import('../../cache/scratch.js').Scratch} [deps.scratches]
 *        Host memory the blits keep between calls, held in the run's cache
 *        (`ddraw/blit.js` `blitRooms`); a blit throws without it.
 * @param {import('./com.js').InterfaceDescriptor[]} [deps.extraInterfaces]
 *        Interfaces other seams put on the DirectDraw object -- IDirect3D7 is
 *        reached by QueryInterface from it, not made by an entry point.
 * @param {import('./com.js').InterfaceDescriptor[]} [deps.extraSurfaceInterfaces]
 *        And on every surface: the texture interfaces of the Direct3D before
 *        the seventh, which a surface answers a QueryInterface for.
 * @param {() => number} [deps.now]  The clock the raster runs on, in milliseconds.
 * @param {() => number} [deps.refresh]  The display's rate, in hertz. REFRESH_HZ when none
 *     is given.
 * @param {(ms: number, run: () => void) => void} [deps.schedule]
 *        How a wait for the vertical blank is woken.
 * @param {() => import('./adapter.js').AdapterIdentity | null} [deps.identity]
 * @param {() => number | null} [deps.videoMemory]  The card's memory in bytes, as the
 *        graphics layer reports it to every API; null keeps this seam's own figure.
 *        The hardware behind the display, as the assembling caller knows it.
 * @param {import('../webgpu/internal/presenter.js').DisplayGamma} [deps.gamma]
 *        Where a primary surface's gamma ramp reaches the picture.
 * @param {() => boolean} [deps.deactivated]
 *        Whether the application has been told it is not the active one.
 *        Absent, it always is.
 * @param {() => number} [deps.deactivations]
 *        How many times it has been told so: an exclusive owner loses its
 *        video memory each time.
 * @param {(width: number, height: number,
 *     where?: { window?: number, fullscreen?: boolean }) => void} [deps.resolution]
 * @param {(hwnd: number) => { left: number, top: number, right: number, bottom: number }
 *     | null} [deps.windowClient]  a window's client area on the screen, which a clipper
 *     given the window clips to
 * @param {(api: string, detail: string, severity?: 'loss') => void} [deps.divergence]
 *     Told of a copy this build refuses between two formats, with both of them.
 *        The screen is this size now, and a fullscreen window is placed over it.
 * @param {(name: string) => { handler: (args: number[]) => unknown } | undefined} [deps.user32]
 *     user32's exports, through which a mode set here is told to every window
 *     (WM_DISPLAYCHANGE), as ChangeDisplaySettings tells it
 * @param {ReturnType<typeof import('./focus.js').createFocusWindows> | null} [deps.focus]
 *     The full-screen windows Direct3D 8 and 9 hold, which an exclusive
 *     full-screen DirectDraw object holds the same way
 * @param {(name: string, handler: (args: number[]) => unknown) => number} [deps.procedure]
 *     A window procedure of the host's, as a guest address: the device window's
 * @param {<T>(call: () => T) => T} [deps.aroundCall]  runs each method of a surface or
 *     the DirectDraw object: Direct3D 7's command rings made first, and what their
 *     routines check said again after
 */
export function createDirectDrawSeam(
    { publisher, memory, screen, gdi, present, flipQueued, callGuest, currentThread, scratch,
        scratches, privateHeap,
        extraInterfaces = [], extraSurfaceInterfaces = [], now = ()=>performance.now(),
        refresh = ()=>REFRESH_HZ, schedule = (ms, run)=>{
            setTimeout(run, ms);
        }, identity, videoMemory, gamma, deactivated, deactivations, resolution, divergence,
        aroundCall, windowClient, user32, focus, procedure, answering },
)
{
    const fields = createFields(memory);
    /** Where this seam's blits work, one call at a time (`ddraw/blit.js`). */
    const rooms = scratches ? blitRooms(scratches) : undefined;
    /**
     * An object whose count is read or lowered meets what Direct3D 7's rings
     * hold first: a texture the guest bound in a ring is held by the device
     * once the ring is made, and a Release before that would end it.
     *
     * @param {any} object
     */
    const settlesDevices = object=>{
        if (aroundCall && object && typeof object === 'object')
        {
            object.settleGuestRefs ??= ()=>aroundCall(()=>undefined);
        }
    };
    /**
     * A table's methods, each run by `aroundCall`: what Direct3D 7 holds in
     * its command ring is drawn before a surface is shown or read.
     *
     * @template {Record<string, any>} T
     * @param {T} methods
     * @returns {T}
     */
    const afterDevices = methods=>(aroundCall
        ? /** @type {T} */ (Object.fromEntries(Object.entries(methods).map(([name, method])=>[
            name, typeof method === 'function'
                ? (/** @type {any[]} */ ...args)=>aroundCall(()=>method(...args))
                : method])))
        : methods);
    /**
     * The objects that took exclusive mode, for another one's
     * TestCooperativeLevel: the screen is one, whichever object holds it.
     *
     * @type {Set<any>}
     */
    const exclusiveHolders = new Set();
    /**
     * Whether an object other than `root` holds the screen exclusively.
     *
     * @param {any} root
     */
    const heldElsewhere = root=>{
        for (const holder of exclusiveHolders)
        {
            if (holder.destroyed || (holder.cooperativeLevel & DDSCL_EXCLUSIVE) === 0)
            {
                exclusiveHolders.delete(holder);
            }
        }
        return [...exclusiveHolders].some(holder=>holder !== root);
    };

    const privateData = createPrivateData({ memory, publisher, rules: DDRAW_PRIVATE_DATA,
        heap: privateHeap,
        callGuest, currentThread });

    /**
     * Objects CoCreateInstance made, which wait for Initialize as COM leaves them.
     *
     * @type {WeakSet<any>}
     */
    const uninitialized = new WeakSet();

    /** The raster of a DirectDraw object's display mode. @param {any} root */
    const rasterOf = root=>createRaster({
        now, refresh, height: ()=>root.displayMode.height,
    });

    /** @type {number} the descriptor block, taken on the first enumeration */
    let descriptorBlock = 0;
    const descriptorScratch = ()=>{
        if (descriptorBlock === 0 && scratch)
        {
            descriptorBlock = scratch.allocate(DDSURFACEDESC2.SIZE);
        }
        return descriptorBlock;
    };
    /** Whether an enumeration can reach the program at all. */
    const canEnumerate = ()=>callGuest !== undefined && descriptorScratch() !== 0;

    /** One facade per model, so one object is one identity. */
    /** @type {WeakMap<object, any>} */
    const facades = new WeakMap();
    /**
     * Every DirectDraw object made, for the export that finds a surface by
     * its DC without naming one.
     *
     * @type {Set<WeakRef<any>>}
     */
    const roots = new Set();

    /**
     * The model, with its counts addressed by interface identifier.
     *
     * A prototype rather than a copy: every method and getter the model has
     * stays reachable, and only the two that take a generation are replaced.
     * An identifier that names no generation -- IUnknown, say -- counts
     * against the generation the object was created as, which is what the
     * model does when told nothing.
     *
     * @param {any} root
     */
    const facadeOf = root=>{
        const existing = facades.get(root);
        if (existing)
        {
            return existing;
        }
        // Either an identifier or a generation name arrives here: the bridge
        // sends identifiers, and the sibling APIs name the generation they
        // share a count with. IDirect3D7 is IDirectDraw7's count; the older
        // Direct3D interfaces share the one the model binds them to.
        const generationOf = (/** @type {string | undefined} */ id)=>{
            if (id === undefined)
            {
                return undefined;
            }
            if (id === IID_IDirect3D7)
            {
                return GENERATIONS[7].name;
            }
            if (LEGACY_D3D_IIDS.has(id))
            {
                return root.legacyD3dGeneration();
            }
            const version = versionOf(id);
            if (version !== null)
            {
                return GENERATIONS[version].name;
            }
            return GENERATION_BY_NAME[id] ? id : undefined;
        };
        // Plain properties, as an assignment makes them: a read-only,
        // non-configurable one may not be answered by anything but itself,
        // and the recording proxy remote graphics puts over every object it
        // hands out answers each method with its own recorded call.
        const facade = Object.create(root);
        facade.addRef = (/** @type {string} */ id)=>root.addRef(generationOf(id));
        facade.release = (/** @type {string} */ id)=>{
            const left = root.release(generationOf(id));
            // Gone, it puts back a mode it set and left, once the Release is
            // done (test_coop_level_mode_set), and takes the window it made
            // for a device away.
            if (root.destroyed && !ended.has(root))
            {
                ended.add(root);
                focus?.release(holderOf(facade));
                const device = root.deviceWindow;
                // The mode is left alone while another object holds the screen
                // (test_coop_level_mode_set_multi).
                publisher.owe?.(()=>andThen(heldElsewhere(root) ? 0 : leaveScreen(root),
                    ()=>(device !== 0 ? user32?.('DestroyWindow')?.handler([device]) : 0)));
            }
            return left;
        };
        facades.set(root, facade);
        roots.add(new WeakRef(root));
        return facade;
    };

    /**
     * The DirectDraw object that made a surface, as it was published -- a
     * back buffer or a mip level included, which no CreateSurface handed out.
     *
     * @param {any} surface
     */
    const ownerOf = surface=>(surface?.directDraw ? facadeOf(surface.directDraw) : null);

    /**
     * A RECT at an address. Typed loosely on purpose: the field reader answers
     * a record of dwords, and the four names are the rectangle. Its fields are
     * LONGs: a rectangle off the screen's left or top edge, as a window there
     * blits, has them negative.
     *
     * @param {number} address @returns {any}
     */
    const rectAt = address=>{
        const rect = fields.readStruct(address >>> 0, RECT);
        return { left: rect.left | 0, top: rect.top | 0, right: rect.right | 0,
            bottom: rect.bottom | 0 };
    };

    /** @param {number} pointer @returns {import('../ddraw/objects.js').Rect | null} */
    const readRect = pointer=>((pointer >>> 0) === 0 ? null : rectAt(pointer));

    /** @param {number} pointer @returns {any} a low and a high value */
    const readColorKey = pointer=>fields.readStruct(pointer >>> 0, DDCOLORKEY);

    /**
     * A resource, published as whichever interface it is, with the reference
     * the out-parameter carries.
     *
     * @param {any} object
     * @param {import('./com.js').InterfaceDescriptor[]} interfaces
     * @param {string} id
     * @param {number} out
     */
    const handBack = (object, interfaces, id, out)=>{
        settlesDevices(object);
        object.handedAs?.(id);
        const pointer = publisher.publish(object, interfaces, id);
        fields.writeU32(out, pointer);
        return pointer;
    };

    // --- palette ---

    /** @param {number} caps @returns {number} how many entries such a palette holds */
    const paletteEntryCount = caps=>{
        if ((caps & DDPCAPS_1BIT) !== 0)
        {
            return 2;
        }
        if ((caps & DDPCAPS_2BIT) !== 0)
        {
            return 4;
        }
        if ((caps & DDPCAPS_4BIT) !== 0)
        {
            return 16;
        }
        return 256;
    };

    /** @param {number} pointer @param {number} count @returns {number[]} PALETTEENTRY dwords */
    const readEntries = (pointer, count)=>Array.from({ length: count },
        (_, index)=>fields.readU32(wholeAddress(pointer) + index * 4));

    const paletteInterfaces = [describe(IID_IDirectDrawPalette, IDIRECTDRAWPALETTE_SLOTS, {
        /** @param {any} palette @param {number[]} args */
        GetCaps: (palette, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), palette.caps);
            return DD_OK;
        },
        /** @param {any} palette @param {number[]} args */
        GetEntries: (palette, [, start, count, out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const got = palette.getEntries(start >>> 0, count >>> 0);
            if (got.hr !== DD_OK)
            {
                return got.hr;
            }
            got.entries.forEach((/** @type {number} */ entry, /** @type {number} */ index)=>{
                fields.writeU32(wholeAddress(out) + index * 4, entry);
            });
            return DD_OK;
        },
        Initialize: ()=>DDERR_ALREADYINITIALIZED,
        /** @param {any} palette @param {number[]} args */
        SetEntries: (palette, [, start, count, entries])=>((entries >>> 0) === 0
            ? DDERR_INVALIDPARAMS
            : palette.setEntries(start >>> 0, readEntries(entries, count >>> 0))),
    })];

    // --- clipper ---

    /**
     * A clip list travels as RGNDATA: a header and then the rectangles. Only
     * rectangle regions exist here, and a program that hands over any other
     * kind has handed over one this cannot read.
     *
     * @param {number} pointer
     * @returns {import('../ddraw/objects.js').Rect[] | null}
     */
    const readRegion = pointer=>{
        const at = pointer >>> 0;
        if (fields.readU32(at + RGNDATAHEADER.iType) !== RDH_RECTANGLES)
        {
            return null;
        }
        const count = fields.readU32(at + RGNDATAHEADER.nCount);
        return Array.from({ length: count },
            (_, index)=>rectAt(at + RGNDATAHEADER.SIZE + index * RECT.SIZE));
    };

    /**
     * @param {number} pointer
     * @param {import('../ddraw/objects.js').Rect[]} rects
     */
    const writeRegion = (pointer, rects)=>{
        const at = pointer >>> 0;
        const bound = rects.reduce((box, rect)=>({
            left: Math.min(box.left, rect.left),
            top: Math.min(box.top, rect.top),
            right: Math.max(box.right, rect.right),
            bottom: Math.max(box.bottom, rect.bottom),
        }), rects[0] ?? { left: 0, top: 0, right: 0, bottom: 0 });
        fields.writeU32(at + RGNDATAHEADER.dwSize, RGNDATAHEADER.SIZE);
        fields.writeU32(at + RGNDATAHEADER.iType, RDH_RECTANGLES);
        fields.writeU32(at + RGNDATAHEADER.nCount, rects.length);
        fields.writeU32(at + RGNDATAHEADER.nRgnSize, rects.length * RECT.SIZE);
        fields.writeStruct(at + RGNDATAHEADER.rcBound, RECT, bound);
        rects.forEach((rect, index)=>{
            fields.writeStruct(at + RGNDATAHEADER.SIZE + index * RECT.SIZE, RECT, rect);
        });
    };

    // Windows' clipper checks the pointer it is called through, and Wine's
    // tests call it through a released one and through 0xdeadbeef: its counts
    // stay in the host, where an unknown pointer is refused, not followed.
    /**
     * What a clipper clips to: the list it was given, or, given a window, the
     * window's client area on the screen as far as the screen goes -- what
     * Windows' window clipper keeps of a blit to the primary.
     *
     * @param {any} clipper
     * @returns {{ left: number, top: number, right: number, bottom: number }[]}
     */
    const clipRectsOf = clipper=>{
        if (clipper.window === 0)
        {
            return clipper.clipList;
        }
        const client = windowClient?.(clipper.window >>> 0) ?? null;
        const { width, height } = screen();
        if (!client)
        {
            return [];
        }
        const visible = { left: Math.max(0, client.left), top: Math.max(0, client.top),
            right: Math.min(width, client.right), bottom: Math.min(height, client.bottom) };
        return visible.left < visible.right && visible.top < visible.bottom ? [visible] : [];
    };

    /**
     * @param {import('../ddraw/structs.js').PixelFormatFields} a
     * @param {import('../ddraw/structs.js').PixelFormatFields} b
     */
    const samePixelFormat = (a, b)=>a.flags === b.flags && a.fourCC === b.fourCC
        && a.bitCount === b.bitCount && a.redMask === b.redMask && a.greenMask === b.greenMask
        && a.blueMask === b.blueMask && a.alphaMask === b.alphaMask;

    /**
     * Why a clipper has no list to clip by, or DD_OK: a window it was bound to
     * that is gone (E_FAIL), or neither a window nor a list (DDERR_NOCLIPLIST).
     *
     * @param {any} clipper
     * @returns {number}
     */
    const clipperWindowGone = clipper=>{
        if (clipper.window !== 0)
        {
            return windowClient && windowClient(clipper.window >>> 0) === null ? E_FAIL : DD_OK;
        }
        return clipper.listed ? DD_OK : DDERR_NOCLIPLIST;
    };

    const clipperMethods = describe(IID_IDirectDrawClipper, IDIRECTDRAWCLIPPER_SLOTS, {
        /**
         * A null region buffer asks how large one has to be; a size too small
         * for the list is answered the same way, with the size and no list.
         *
         * @param {any} clipper @param {number[]} args
         */
        GetClipList: (clipper, [rect, region, size])=>{
            if ((size >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            // A window gone has no list to give; a clipper with neither a
            // window nor a list of its own has none either (test_clipper_blt).
            const gone = clipperWindowGone(clipper);
            if (gone !== DD_OK)
            {
                return gone;
            }
            const bounds = readRect(rect);
            const listed = clipRectsOf(clipper);
            const rects = bounds
                ? listed.filter((/** @type {any} */ item)=>
                    item.left < bounds.right && item.right > bounds.left
                        && item.top < bounds.bottom && item.bottom > bounds.top)
                : listed;
            const needed = RGNDATAHEADER.SIZE + rects.length * RECT.SIZE;
            if ((region >>> 0) === 0 || fields.readU32(wholeAddress(size)) < needed)
            {
                fields.writeU32(wholeAddress(size), needed);
                return (region >>> 0) === 0 ? DD_OK : DDERR_INVALIDPARAMS;
            }
            writeRegion(region, rects);
            fields.writeU32(wholeAddress(size), needed);
            return DD_OK;
        },
        /** @param {any} clipper @param {number[]} args */
        GetHWnd: (clipper, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), clipper.window);
            return DD_OK;
        },
        Initialize: ()=>DDERR_ALREADYINITIALIZED,
        /** @param {any} clipper @param {number[]} args */
        IsClipListChanged: (clipper, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), clipper.isClipListChanged() ? 1 : 0);
            return DD_OK;
        },
        /** @param {any} clipper @param {number[]} args */
        SetClipList: (clipper, [region])=>{
            if ((region >>> 0) === 0)
            {
                return clipper.setClipList(null);
            }
            const rects = readRegion(region);
            return rects === null ? DDERR_INVALIDPARAMS : clipper.setClipList(rects);
        },
        /** @param {any} clipper @param {number[]} args */
        SetHWnd: (clipper, [, window])=>clipper.setHWnd(window >>> 0),
    });
    const clipperInterfaces = [{ ...clipperMethods, countedInHost: true,
        stranger: DDERR_INVALIDPARAMS }];

    // --- surface ---

    /**
     * The block kind of a DXTn surface, which a copy decompresses from; null
     * for every other format.
     *
     * @param {any} surface
     * @returns {import('../../media/internal/s3tc.js').S3tcKind | null}
     */
    const compressedKind = surface=>{
        const format = surface.pixelFormat;
        if ((format.flags & DDPF_FOURCC) === 0)
        {
            return null;
        }
        return S3TC_OF_FOURCC[format.fourCC >>> 0] ?? null;
    };

    /** @param {any} surface */
    const formatName = surface=>{
        const format = surface.pixelFormat;
        return `${surface.width}x${surface.height} flags=0x${(format.flags >>> 0).toString(16)}`
            + ` fourcc=0x${(format.fourCC >>> 0).toString(16)}`
            + ` bits=${surface.bytesPerPixel * 8} r=0x${(format.redMask >>> 0).toString(16)}`
            + ` g=0x${(format.greenMask >>> 0).toString(16)}`
            + ` b=0x${(format.blueMask >>> 0).toString(16)}`
            + ` a=0x${(format.alphaMask >>> 0).toString(16)}`;
    };
    /**
     * A copy refused for its formats, said once per pair: what a program
     * meant by it is otherwise only an empty texture.
     *
     * @type {Set<string>}
     */
    const refusedPairs = new Set();
    /** @param {string} call @param {any} dest @param {any} src @param {number} outcome */
    const reportRefusal = (call, dest, src, outcome)=>{
        if (outcome !== DDERR_UNSUPPORTED || !divergence)
        {
            return;
        }
        const pair = `${formatName(src)} -> ${formatName(dest)}`;
        if (!refusedPairs.has(pair))
        {
            refusedPairs.add(pair);
            divergence('DirectDraw', `${call}: no copy from ${pair}`);
        }
    };

    /**
     * A key is compared on the colour a pixel shows: an RGB format's unused
     * bits take no part in it, and are copied with the rest of the pixel. The
     * channel masks are what a copy between two formats converts by.
     *
     * @param {any} surface @returns {import('../ddraw/blit.js').BlitSurface}
     */
    const blitView = surface=>{
        const format = surface.pixelFormat;
        const colour = (format.flags & DDPF_RGB) !== 0
            ? (format.redMask | format.greenMask | format.blueMask) >>> 0
            : 0;
        const compressed = compressedKind(surface);
        return {
            buffer: surface.buffer,
            pitch: surface.pitch,
            ...(compressed ? { compressed } : {}),
            width: surface.width,
            height: surface.height,
            bytesPerPixel: surface.bytesPerPixel,
            depth: (surface.caps & DDSCAPS_ZBUFFER) !== 0,
            // DDPIXELFORMAT keeps dwZBitMask where an RGB format keeps green.
            ...((format.flags & DDPF_ZBUFFER) !== 0 && format.greenMask !== 0
                ? { depthMask: format.greenMask >>> 0 }
                : {}),
            ...(colour !== 0 ? { keyMask: colour } : {}),
            ...(colour !== 0
                ? {
                    channels: {
                        red: format.redMask >>> 0,
                        green: format.greenMask >>> 0,
                        blue: format.blueMask >>> 0,
                        alpha: (format.flags & DDPF_ALPHAPIXELS) !== 0
                            ? format.alphaMask >>> 0
                            : 0,
                    },
                }
                : {}),
        };
    };

    /**
     * The colour keys a blit uses. A key named on the surface is the default;
     * an override flag takes the one in the effects structure instead.
     *
     * @param {any} surface @param {number} which DDCKEY
     * @param {boolean} override @param {number} fx address of a DDBLTFX, or zero
     * @param {number} offset the key's offset inside it
     */
    const keyFor = (surface, which, override, fx, offset)=>{
        if (override && (fx >>> 0) !== 0)
        {
            return readColorKey((fx >>> 0) + offset);
        }
        return surface.getColorKey(which).key ?? undefined;
    };

    /**
     * Exclusive full screen takes the cooperative window over the whole
     * display, as DirectDraw places it: at the origin, the mode's size. A
     * window left where the program made it offsets every rectangle the
     * program computes from it with ClientToScreen, and a blit to the primary
     * then falls off the screen.
     *
     * @param {any} root
     */
    const coverScreen = root=>{
        const both = DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN;
        if ((root.cooperativeLevel & both) === both && root.cooperativeWindow)
        {
            const mode = root.ownMode;
            resolution?.(mode.width, mode.height,
                { window: root.cooperativeWindow, fullscreen: true });
        }
    };

    /**
     * Each object as the full-screen window mechanism holds it: no device
     * state of its own to lose (its surfaces are lost by the activation), and
     * the mode it last set, set again as the application is active again.
     *
     * @type {WeakMap<any, import('./focus.js').FocusDevice>}
     */
    const holders = new WeakMap();
    /** @type {WeakMap<any, { width: number, height: number, bitCount: number, rate: number }>} */
    const modesSet = new WeakMap();
    /** @param {any} root */
    const holderOf = root=>{
        let holder = holders.get(root);
        if (!holder)
        {
            // Its window losing the activation loses the screen's memory.
            holder = { injectDeviceLoss: ()=>root.setWindowInactive(true), deviceState: 'ddraw' };
            holders.set(root, holder);
        }
        return holder;
    };
    /**
     * Takes the cooperative window as the level now asks, or gives it back.
     *
     * @param {any} root @param {number} window @param {number} flags  As asked.
     */
    const holdWindow = (root, window, flags)=>{
        if (!focus)
        {
            return 0;
        }
        const both = DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN;
        if ((flags & both) !== both || window === 0)
        {
            return focus.take(holderOf(root), { focus: 0, window: 0, fullscreen: false,
                noWindowChanges: (flags & DDSCL_NOWINDOWCHANGES) !== 0, extended: false,
                width: 0, height: 0, created: false });
        }
        const mode = root.displayMode;
        // A window DirectDraw made is the device's; the focus window named
        // before it is the one the application is activated through.
        const focusWindow = (flags & DDSCL_CREATEDEVICEWINDOW) !== 0 && root.focusWindow !== 0
            ? root.focusWindow : window;
        return focus.take(holderOf(root), { focus: focusWindow, window, fullscreen: true,
            noWindowChanges: (flags & DDSCL_NOWINDOWCHANGES) !== 0, extended: false,
            width: mode.width, height: mode.height, created: true, announce: true,
            regain: ()=>{
                root.setWindowInactive(false);
                const set = modesSet.get(root);
                if (!set || !root.modeSet)
                {
                    return 0;
                }
                root.setDisplayMode(set.width, set.height, set.bitCount, set.rate);
                return showMode(root);
            } });
    };

    /** The objects whose last reference went, and that let go of the screen. */
    const ended = new WeakSet();

    /**
     * What an object gives back of the display as it goes: the registry's
     * mode, when it set one and has not put it back.
     *
     * @param {any} root
     * @param {number} [window]  sized to the mode put back, as normal mode is set on it
     * @returns {unknown}
     */
    const leaveScreen = (root, window = 0)=>{
        if (!root.modeSet)
        {
            return undefined;
        }
        root.restoreDisplayMode();
        return showMode(root, window);
    };

    /** The device windows' class, registered with the first: its name, in the guest. */
    let deviceClass = 0;

    /**
     * The window DDSCL_CREATEDEVICEWINDOW asks DirectDraw to make: a popup
     * over the screen, of the class and title Wine's
     * test_coop_level_create_device_window finds it by. 0 when it could not
     * be made.
     *
     * @returns {unknown}
     */
    const makeDeviceWindow = ()=>{
        const create = user32?.('CreateWindowExA');
        const defaults = user32?.('DefWindowProcA');
        if (!create || !defaults || !procedure || !scratch)
        {
            return 0;
        }
        if (deviceClass === 0)
        {
            const name = scratch.allocate(DEVICE_WINDOW.length + 1);
            memory.writeMemory(name, new Uint8Array([...DEVICE_WINDOW, '\0']
                .map(c=>c.charCodeAt(0))));
            // WNDCLASSA: the procedure at 4, the class name at 36.
            const wndclass = scratch.allocate(40);
            memory.writeMemory(wndclass, new Uint8Array(40));
            fields.writeU32(wndclass + 4, procedure('ddraw device window',
                args=>defaults.handler(args)));
            fields.writeU32(wndclass + 36, name);
            user32?.('RegisterClassA')?.handler([wndclass]);
            deviceClass = name;
        }
        const display = screen();
        return andThen(create.handler([0, deviceClass, deviceClass, WS_POPUP, 0, 0,
            display.width, display.height, 0, 0, 0, 0]), made=>((made >>> 0) === 0 ? 0
            : andThen(user32?.('ShowWindow')?.handler([made >>> 0, SW_SHOW]), ()=>made >>> 0)));
    };

    /**
     * A mode set, or put back, is the screen's at any cooperative level:
     * SetDisplayMode needs none, and the display changes whoever asked. A
     * program that sets its game's mode exclusively and goes back to its
     * menu by setting the desktop's mode from normal mode was left with the
     * menu in a corner of the game's screen. Exclusive full screen takes its
     * window over the mode as well (`coverScreen`).
     *
     * @param {any} root
     * @param {number} [window]  a window sized to the mode before the others
     *     hear of it, at its corner (Wine's test_coop_level_mode_set: the
     *     window normal mode is set on as the mode is put back)
     */
    const showMode = (root, window = 0)=>{
        const both = DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN;
        const mode = root.ownMode;
        const display = screen();
        const changed = display.width !== mode.width || display.height !== mode.height;
        // A held window follows the mode as it hears of it (`focus.js`).
        if ((root.cooperativeLevel & both) === both && root.cooperativeWindow && !focus)
        {
            coverScreen(root);
        }
        else
        {
            resolution?.(mode.width, mode.height);
        }
        // Every window hears of a new size, as of one ChangeDisplaySettings set
        // (Wine's test_coop_level_mode_set: a normal-mode window hears this
        // alone).
        const size = ((mode.height & 0xffff) << 16 | (mode.width & 0xffff)) >>> 0;
        const sized = changed && window !== 0 ? user32?.('SetWindowPos')?.handler([window, 0, 0, 0,
            mode.width, mode.height, SWP_NOZORDER | SWP_NOACTIVATE]) : 0;
        // Told after a wait, it is still the setter's call: the procedures it
        // runs on that thread are run as that call.
        const thread = currentThread?.() ?? null;
        const waited = typeof (/** @type {any} */ (sized))?.then === 'function';
        /** @param {() => unknown} fn */
        const asCaller = fn=>(waited && thread && answering ? answering(thread, fn) : fn());
        return andThen(sized, ()=>(changed ? asCaller(()=>user32?.('SendMessageTimeoutA')?.handler([
            HWND_BROADCAST, WM_DISPLAYCHANGE, display.bitsPerPixel ?? 32, size, SMTO_ABORTIFHUNG,
            DISPLAY_CHANGE_WAIT_MS, 0]) ?? 0) : 0));
    };

    /**
     * What every blit refuses before a pixel moves: a lost surface, a locked
     * one, and one with no depth at all. Three bytes a pixel is the copy's
     * own question: it reads them where it converts the format.
     *
     * @param {any} dest @param {any} source
     */
    const blitPreconditions = (dest, source)=>{
        for (const surface of source ? [dest, source] : [dest])
        {
            if (surface.isLost() !== DD_OK)
            {
                return DDERR_SURFACELOST;
            }
            if (surface.locked || surface.dc !== null)
            {
                return DDERR_SURFACEBUSY;
            }
            // Blocks are copied from and into, never filled.
            if (surface.bytesPerPixel === 0 && !(source && compressedKind(surface)))
            {
                return DDERR_UNSUPPORTED;
            }
            // Pixels of 1, 2 or 4 bits share their bytes: the blitter moves
            // whole bytes a pixel, and is not asked to move them wrong.
            const bits = surface.pixelFormat?.bitCount ?? 8;
            if (bits > 0 && bits < 8)
            {
                return DDERR_UNSUPPORTED;
            }
        }
        return DD_OK;
    };

    /**
     * Runs a call once every surface it reads has its pixels in guest memory:
     * a render target the GPU draws into has them there only once they are
     * read back, and the caller is parked until then. At once, and as a plain
     * answer, when nobody keeps a copy elsewhere.
     *
     * @param {any[]} surfaces @param {() => number} run
     * @returns {number | Promise<number>}
     */
    const whenCurrent = (surfaces, run)=>{
        const pending = surfaces.map(surface=>surface.pixelsCurrent())
            .filter(answer=>answer !== null);
        return pending.length === 0 ? run() : Promise.all(pending).then(run);
    };

    /** @param {any} surface @returns {import('../ddraw/objects.js').Rect[] | undefined} */
    const clipListOf = surface=>{
        const clipper = surface.clipper;
        const rects = clipper ? clipRectsOf(clipper) : [];
        return rects.length > 0 ? rects : undefined;
    };

    /**
     * The descriptor a surface reports. Every field a surface has is marked
     * present, so a program that tests dwFlags before reading a field finds it.
     *
     * @param {any} surface
     * @param {number} [surfacePointer]
     */
    const descriptorOf = (surface, surfacePointer)=>{
        const srcColorKey = surface.getColorKey(DDCKEY_SRCBLT).key ?? undefined;
        const destColorKey = surface.getColorKey(DDCKEY_DESTBLT).key ?? undefined;
        // A DXTn surface has no rows a program can step by: it reports the
        // size of all its blocks instead, dwLinearSize in lPitch's place, and
        // a loader copies that many bytes of its file in one go.
        const compressed = compressedKind(surface) !== null;
        return {
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT
                | (compressed ? DDSD_LINEARSIZE : DDSD_PITCH)
                | (surface.backBufferCount > 0 ? DDSD_BACKBUFFERCOUNT : 0)
                | (surface.mipMapCount > 0 ? DDSD_MIPMAPCOUNT : 0)
                | (srcColorKey ? DDSD_CKSRCBLT : 0) | (destColorKey ? DDSD_CKDESTBLT : 0),
            srcColorKey,
            destColorKey,
            width: surface.width,
            height: surface.height,
            // Blocks in the program's own memory have no size the runtime
            // knows: it reports none (test_block_formats_creation).
            pitch: compressed
                ? (surface.programMemory ? 0xffffffff
                    : surface.pitch * Math.max(1, Math.ceil(surface.height / 4)))
                : surface.pitch,
            backBufferCount: surface.backBufferCount,
            mipMapCount: surface.mipMapCount,
            caps: surface.caps,
            caps2: surface.caps2,
            pixelFormat: surface.pixelFormat,
            surfacePointer,
        };
    };

    /**
     * The methods of one surface generation.
     *
     * @param {typeof SURFACE_GENERATIONS[number]} generation
     */
    const surfaceMethods = generation=>{
        const layout = generation.layout;
        const wide = layout === DDSURFACEDESC2;

        /** @param {number} pointer DDSCAPS or DDSCAPS2, by generation */
        const readCaps = pointer=>fields.readU32(wholeAddress(pointer)
            + (wide ? DDSCAPS2.dwCaps : 0));

        return {
            ...privateData.methods,
            /** @param {any} surface @param {number[]} args */
            AddAttachedSurface: (surface, [other])=>{
                const attached = publisher.objectAt(other);
                // The reference the attachment holds is taken through the
                // pointer passed, whichever interface that is: a first
                // surface attached through IDirectDrawSurface3 keeps its
                // first count (test_surface_interface_mismatch).
                return attached ? surface.addAttachedSurface(attached, generation.id,
                    publisher.interfaceAt(other) ?? generation.id)
                    : DDERR_INVALIDPARAMS;
            },

            /** @param {any} surface @param {number[]} args */
            Blt: (surface, [destRect, source, sourceRect, flags, fx])=>{
                const from = publisher.objectAt(source);
                // A depth fill of what holds no depth is a wrong argument
                // whatever the surface's format: a DXTn texture says so
                // before it says it has no pixels to fill (test_color_fill).
                if ((flags & (DDBLT_COLORFILL | DDBLT_DEPTHFILL)) === DDBLT_DEPTHFILL
                    && (surface.caps & DDSCAPS_ZBUFFER) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const hr = blitPreconditions(surface, from);
                if (hr !== DD_OK)
                {
                    reportRefusal('Blt', surface, from ?? surface, hr);
                    return hr;
                }
                // A clipper with nothing to clip by refuses the blit.
                if (surface.clipper && clipperWindowGone(surface.clipper) === DDERR_NOCLIPLIST)
                {
                    return DDERR_NOCLIPLIST;
                }
                // Between two DirectDraw objects a copy moves bytes as they are:
                // one that converts the format is not made (Wine's
                // test_cross_device_blt).
                if (from && from.directDraw !== surface.directDraw
                    && !samePixelFormat(from.pixelFormat, surface.pixelFormat))
                {
                    return DDERR_UNSUPPORTED;
                }
                // A key is the surface's or the override's, never both; an
                // override is read from the DDBLTFX there has to be; a key
                // the surface has none of is refused. The destination key is
                // the destination's own through IDirectDrawSurface4 and 7, and
                // through an older interface the source's: the one it last
                // had, taken away since or not, though the destination must
                // still have one (Wine's test_ck_operation).
                const newer = wide;
                const oldDestKey = newer ? null : from?.lastColorKey?.(DDCKEY_DESTBLT) ?? null;
                if (((flags & DDBLT_KEYSRC) !== 0 && (flags & DDBLT_KEYSRCOVERRIDE) !== 0)
                    || ((flags & DDBLT_KEYDEST) !== 0 && (flags & DDBLT_KEYDESTOVERRIDE) !== 0)
                    || ((flags & (DDBLT_KEYSRCOVERRIDE | DDBLT_KEYDESTOVERRIDE)) !== 0
                        && (fx >>> 0) === 0)
                    || ((flags & DDBLT_KEYSRC) !== 0
                        && !from?.getColorKey(DDCKEY_SRCBLT).key)
                    || ((flags & DDBLT_KEYDEST) !== 0
                        && !surface.getColorKey(DDCKEY_DESTBLT).key))
                {
                    return DDERR_INVALIDPARAMS;
                }
                // dwFillDepth shares dwFillColor's place in the structure.
                const fill = (fx >>> 0) === 0
                    ? 0
                    : fields.readU32(wholeAddress(fx) + DDBLTFX.dwFillColor);
                const rect = readRect(destRect);
                const request = {
                    memory,
                    destRect: rect,
                    srcRect: readRect(sourceRect),
                    flags: flags >>> 0,
                    fx: {
                        fillColor: fill,
                        fillDepth: fill,
                        rop: (fx >>> 0) === 0 ? 0
                            : fields.readU32(wholeAddress(fx) + DDBLTFX.dwROP),
                        ddfx: (fx >>> 0) === 0 ? 0
                            : fields.readU32(wholeAddress(fx) + DDBLTFX.dwDDFX),
                        srcColorKey: from
                            ? keyFor(from, DDCKEY_SRCBLT,
                                (flags & DDBLT_KEYSRCOVERRIDE) !== 0, fx, DDBLTFX.ddckSrcColorkey)
                            : undefined,
                        destColorKey: (flags & DDBLT_KEYDESTOVERRIDE) !== 0
                            ? keyFor(surface, DDCKEY_DESTBLT, true, fx, DDBLTFX.ddckDestColorkey)
                            : (newer ? surface.getColorKey(DDCKEY_DESTBLT).key : oldDestKey)
                                ?? undefined,
                    },
                    clipList: clipListOf(surface),
                    fxGiven: (fx >>> 0) !== 0,
                };
                // A plain colour fill of a surface drawn on the GPU is filled
                // there, no read-back first: a clipped or keyed one reads the
                // pixels it keeps.
                if (!from && (flags & ~FILL_ONLY_FLAGS) === DDBLT_COLORFILL && request.fxGiven
                    && !request.clipList && !request.fx.destColorKey && !surface.depth
                    && rectFitsSurface(rect, surface) && surface.colorFilled?.(rect, fill))
                {
                    surface.changeUniquenessValue();
                    surface.present();
                    return DD_OK;
                }
                return whenCurrent(from ? [surface, from] : [surface], ()=>{
                    const outcome = blt({
                        ...request,
                        rooms,
                        dest: blitView(surface),
                        src: from ? blitView(from) : undefined,
                    });
                    reportRefusal('Blt', surface, from, outcome);
                    if (outcome === DD_OK)
                    {
                        surface.changeUniquenessValue();
                        surface.present();
                        if ((flags & DDBLT_DEPTHFILL) !== 0)
                        {
                            surface.depthFilled(rect, fill);
                        }
                    }
                    return outcome;
                });
            },

            /** @param {any} surface @param {number[]} args */
            BltFast: (surface, [x, y, source, sourceRect, flags])=>{
                const from = publisher.objectAt(source);
                if (!from)
                {
                    return DDERR_INVALIDPARAMS;
                }
                // BltFast does not clip: to a surface with a clipper it is refused.
                if (surface.clipper)
                {
                    return DDERR_BLTFASTCANTCLIP;
                }
                const hr = blitPreconditions(surface, from);
                if (hr !== DD_OK)
                {
                    return hr;
                }
                const request = {
                    memory,
                    x: x | 0,
                    y: y | 0,
                    srcRect: readRect(sourceRect),
                    flags: flags >>> 0,
                    srcColorKey: (flags & DDBLTFAST_SRCCOLORKEY) !== 0
                        ? from.getColorKey(DDCKEY_SRCBLT).key ?? undefined
                        : undefined,
                    destColorKey: (flags & DDBLTFAST_DESTCOLORKEY) !== 0
                        ? surface.getColorKey(DDCKEY_DESTBLT).key ?? undefined
                        : undefined,
                };
                return whenCurrent([surface, from], ()=>{
                    const outcome = bltFast({
                        ...request, rooms, dest: blitView(surface), src: blitView(from),
                    });
                    reportRefusal('BltFast', surface, from, outcome);
                    if (outcome === DD_OK)
                    {
                        surface.changeUniquenessValue();
                        surface.present();
                    }
                    return outcome;
                });
            },

            /** @param {any} surface @param {number[]} args */
            DeleteAttachedSurface: (surface, [, other])=>{
                if ((other >>> 0) === 0)
                {
                    return surface.deleteAttachedSurface(null);
                }
                const attached = publisher.objectAt(other);
                return attached ? surface.deleteAttachedSurface(attached, generation.id)
                    : DDERR_INVALIDPARAMS;
            },

            /**
             * Each attached surface is handed to the callback with a
             * reference of its own, which the program releases, and with its
             * descriptor written into the scratch block for the duration.
             *
             * @param {any} surface @param {number[]} args
             */
            EnumAttachedSurfaces: (surface, [context, callback])=>{
                if ((callback >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                if (!canEnumerate())
                {
                    return DD_OK;
                }
                return enumerateSurfaces(surface.enumAttachedSurfaces(), generation,
                    callback >>> 0, context >>> 0);
            },

            /**
             * A flip is the end of a frame, and like a present it waits, once
             * the device is enough frames behind, for the oldest to finish.
             * Only the flip does: a blit or an unlock onto the primary is as
             * often one piece of a frame as the whole of it.
             *
             * @param {any} surface @param {number[]} args
             */
            Flip: (surface, [target, flags])=>{
                const hr = surface.flip(publisher.objectAt(target), flags >>> 0);
                const held = hr === DD_OK ? flipQueued?.() ?? null : null;
                return held ? held.then(()=>hr) : hr;
            },

            /**
             * Before the seventh generation only dwCaps is matched: a program
             * of that era fills it alone and leaves the rest of its DDSCAPS2
             * as the stack had it, and the runtime looks no further.
             *
             * @param {any} surface @param {number[]} args
             */
            GetAttachedSurface: (surface, [caps, out])=>{
                if ((caps >>> 0) === 0 || (out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const found = surface.getAttachedSurface(readCaps(caps),
                    generation.id === IID_IDirectDrawSurface7
                        ? fields.readU32(wholeAddress(caps) + DDSCAPS2.dwCaps2) : 0);
                if (found.hr === DD_OK)
                {
                    handBack(found.surface, surfaceInterfaces, generation.id, out >>> 0);
                }
                return found.hr;
            },

            GetBltStatus: ()=>DD_OK,

            /** @param {any} surface @param {number[]} args */
            GetCaps: (surface, [out])=>{
                if ((out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                if (wide)
                {
                    fields.writeStruct(out >>> 0, DDSCAPS2, {
                        dwCaps: surface.caps, dwCaps2: surface.caps2, dwCaps3: 0, dwCaps4: 0,
                    });
                }
                else
                {
                    fields.writeU32(wholeAddress(out), surface.caps);
                }
                return DD_OK;
            },

            /** @param {any} surface @param {number[]} args */
            GetClipper: (surface, [out])=>{
                const got = surface.getClipper();
                if (got.hr === DD_OK && (out >>> 0) !== 0)
                {
                    handBack(got.clipper, clipperInterfaces, IID_IDirectDrawClipper, out >>> 0);
                }
                return got.hr;
            },

            /** @param {any} surface @param {number[]} args */
            GetColorKey: (surface, [which, out])=>{
                const got = surface.getColorKey(which >>> 0);
                if (got.hr === DD_OK && (out >>> 0) !== 0)
                {
                    fields.writeStruct(out >>> 0, DDCOLORKEY, got.key);
                }
                return got.hr;
            },

            /**
             * The handle is written only on success: a refused second GetDC
             * leaves the caller's variable exactly as it was.
             *
             * @param {any} surface @param {number[]} args
             */
            GetDC: (surface, [out])=>{
                if ((out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const got = surface.getDC();
                if (got.hr !== DD_OK)
                {
                    // A refusal hands back no DC, except that a second GetDC
                    // leaves the handle as it was (test_getdc).
                    if (got.hr !== DDERR_DCALREADYCREATED)
                    {
                        fields.writeU32(wholeAddress(out), 0);
                    }
                    return got.hr;
                }
                return whenCurrent([surface], ()=>{
                    fields.writeU32(wholeAddress(out), got.dc);
                    return DD_OK;
                });
            },

            GetFlipStatus: ()=>DD_OK,

            /** @param {any} surface @param {number[]} args */
            GetPalette: (surface, [out])=>{
                const got = surface.getPalette();
                if (got.hr === DD_OK && (out >>> 0) !== 0)
                {
                    handBack(got.palette, paletteInterfaces, IID_IDirectDrawPalette, out >>> 0);
                }
                else if ((out >>> 0) !== 0)
                {
                    fields.writeU32(wholeAddress(out), 0);
                }
                return got.hr;
            },

            /** @param {any} surface @param {number[]} args */
            GetPixelFormat: (surface, [out])=>{
                if ((out >>> 0) === 0 || fields.readU32(wholeAddress(out)) !== 0x20)
                {
                    return DDERR_INVALIDPARAMS;
                }
                writePixelFormat(memory.guest, out >>> 0, surface.pixelFormat);
                return DD_OK;
            },

            /** @param {any} surface @param {number[]} args */
            GetSurfaceDesc: (surface, [out])=>{
                if ((out >>> 0) === 0 || fields.readU32(wholeAddress(out)) !== layout.SIZE)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const described = descriptorOf(surface);
                // The primary is the screen: after a mode change it names the
                // mode's depth, though it was made in another and is lost
                // (test_primary_palette).
                const mode = (surface.caps & DDSCAPS_PRIMARYSURFACE) !== 0
                    ? surface.directDraw?.displayMode : null;
                if (mode && mode.bitCount !== surface.pixelFormat.bitCount)
                {
                    described.pixelFormat = pixelFormatForDepth(mode.bitCount);
                }
                writeSurfaceDesc(memory.guest, out >>> 0, layout, described);
                return DD_OK;
            },

            Initialize: ()=>DDERR_ALREADYINITIALIZED,

            /** @param {any} surface */
            IsLost: (/** @type {any} */ surface)=>surface.isLost(),

            /**
             * The descriptor is written on success with the address of the
             * locked corner in lpSurface, and on failure with a null there:
             * a caller that follows the pointer without reading the code
             * then faults rather than writing into memory it does not own.
             *
             * @param {any} surface @param {number[]} args
             */
            Lock: (surface, [rect, desc, flags])=>{
                if ((desc >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const given = fields.readU32(wholeAddress(desc));
                const lockLayout = lockLayoutOf(surface, given);
                if (!lockLayout)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const locked = surface.lock(readRect(rect), flags >>> 0);
                if (locked.hr === DDERR_SURFACELOST)
                {
                    // Refused before anything is written: the descriptor the
                    // program passed comes back as it went (Wine's ddraw7
                    // test_coop_level_d3d_state).
                    return locked.hr;
                }
                if (locked.hr !== DD_OK)
                {
                    fields.writeU32(wholeAddress(desc) + lockLayout.lpSurface, 0);
                    return locked.hr;
                }
                writeSurfaceDesc(memory.guest, desc >>> 0, lockLayout,
                    descriptorOf(surface, locked.surfacePointer));
                fields.writeU32(wholeAddress(desc), given);
                return whenCurrent([surface], ()=>DD_OK);
            },

            /** @param {any} surface @param {number[]} args */
            ReleaseDC: (surface, [handle])=>surface.releaseDC(handle >>> 0),

            /** @param {any} surface */
            Restore: (/** @type {any} */ surface)=>surface.restore(),

            /** @param {any} surface @param {number[]} args */
            SetClipper: (surface, [clipper])=>surface.setClipper(publisher.objectAt(clipper)),

            /** @param {any} surface @param {number[]} args */
            SetColorKey: (surface, [which, key])=>surface.setColorKey(which >>> 0,
                (key >>> 0) === 0 ? null : readColorKey(key)),

            /** @param {any} surface @param {number[]} args */
            SetPalette: (surface, [palette])=>surface.setPalette(publisher.objectAt(palette)),

            // The older generations take the address the lock handed out, the
            // newer ones the rectangle; only a rectangle names which lock to
            // release, and the address form releases the latest one.
            /** @param {any} surface @param {number[]} args */
            Unlock: (surface, [argument])=>surface.unlock(wide ? readRect(argument) : null),

            /** @param {any} surface @param {number[]} args */
            GetDDInterface: (surface, [out])=>{
                if ((out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const root = ownerOf(surface);
                if (!root)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const queried = root.queryInterface(generation.ddraw);
                if (queried.hr !== DD_OK)
                {
                    return queried.hr;
                }
                handBack(root, ddrawInterfaces, GENERATION_BY_NAME[generation.ddraw].id,
                    out >>> 0);
                return DD_OK;
            },

            PageLock: ()=>DD_OK,
            PageUnlock: ()=>DD_OK,

            // No surface is an overlay -- creating one is refused for want of
            // the hardware -- so every call that works on one is answered as
            // it is for any other surface, and the call that lists the
            // overlays over a surface lists none.
            UpdateOverlay: ()=>DDERR_NOTAOVERLAYSURFACE,
            GetOverlayPosition: ()=>DDERR_NOTAOVERLAYSURFACE,
            SetOverlayPosition: ()=>DDERR_NOTAOVERLAYSURFACE,
            UpdateOverlayZOrder: ()=>DDERR_NOTAOVERLAYSURFACE,
            UpdateOverlayDisplay: ()=>DDERR_NOTAOVERLAYSURFACE,
            /** @param {any} surface @param {number[]} args */
            EnumOverlayZOrders: (surface, [, , callback])=>((callback >>> 0) === 0
                ? DDERR_INVALIDPARAMS
                : DD_OK),

            /** @param {any} surface @param {number[]} args */
            SetPriority: (surface, [value])=>surface.setPriority(value >>> 0),

            /**
             * A refusal leaves the caller's variable as it was.
             *
             * @param {any} surface @param {number[]} args
             */
            GetPriority: (surface, [out])=>{
                if ((out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                const got = surface.getPriority();
                if (got.hr === DD_OK)
                {
                    fields.writeU32(wholeAddress(out), got.priority);
                }
                return got.hr;
            },

            /** @param {any} surface @param {number[]} args */
            SetSurfaceDesc: (surface, [desc, flags])=>{
                const request = (desc >>> 0) === 0
                    ? null
                    : readSurfaceDesc(memory.guest, desc >>> 0, layout);
                return request ? surface.setSurfaceDesc(request, flags >>> 0) : DDERR_INVALIDPARAMS;
            },

            /** @param {any} surface @param {number[]} args */
            GetUniquenessValue: (surface, [out])=>{
                if ((out >>> 0) === 0)
                {
                    return DDERR_INVALIDPARAMS;
                }
                fields.writeU32(wholeAddress(out), surface.uniquenessValue());
                return DD_OK;
            },

            /** @param {any} surface */
            ChangeUniquenessValue: (/** @type {any} */ surface)=>{
                surface.changeUniquenessValue();
                return DD_OK;
            },
        };
    };

    /**
     * The gamma control a surface answers for: a DDGAMMARAMP, three channels
     * of 256 little-endian words, read and written whole. Both flags are
     * taken as the runtime takes them -- the calibration flag asks for a
     * calibrator there is none of -- so only a missing ramp is refused.
     */
    const gammaInterface = describe(IID_IDirectDrawGammaControl, IDIRECTDRAWGAMMACONTROL_SLOTS, {
        /** @param {any} surface @param {number[]} args */
        GetGammaRamp: (surface, [, out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const ramp = surface.getGammaRamp();
            memory.writeMemory(wholeAddress(out), new Uint8Array(ramp.buffer, ramp.byteOffset,
                ramp.byteLength));
            return DD_OK;
        },
        /** @param {any} surface @param {number[]} args */
        SetGammaRamp: (surface, [, ramp])=>{
            if ((ramp >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const bytes = memory.readMemory(wholeAddress(ramp), DDGAMMARAMP_BYTES);
            return surface.setGammaRamp(new Uint16Array(bytes.slice().buffer));
        },
    });

    /** Every surface generation, so a QueryInterface across them succeeds. */
    const surfaceInterfaces = [
        ...SURFACE_GENERATIONS.map(generation=>
            describe(generation.id, generation.slots, afterDevices(surfaceMethods(generation)), {},
                privateData.released)),
        gammaInterface,
        ...extraSurfaceInterfaces,
    ];

    /**
     * Names each surface to the callback in turn, stopping when it says so.
     *
     * @param {any[]} list
     * @param {{ id: string, layout: any }} generation  Which interface and descriptor to show.
     * @param {number} callback
     * @param {number} context
     */
    async function enumerateSurfaces(list, generation, callback, context){
        const call = /** @type {NonNullable<typeof callGuest>} */ (callGuest);
        // Whose call this is, before the loop awaits anything: only the first
        // callback of an enumeration runs on the thread standing here.
        const asked = currentThread?.();
        for (const surface of list)
        {
            surface.addRef();
            surface.handedAs(generation.id);
            settlesDevices(surface);
            const pointer = publisher.publish(surface, surfaceInterfaces, generation.id);
            const desc = descriptorScratch();
            writeSurfaceDesc(memory.guest, desc, generation.layout, descriptorOf(surface));
            const answer = await call({
                entry: callback, args: [pointer, desc, context], thread: asked,
            });
            if ((answer >>> 0) === DDENUMRET_CANCEL)
            {
                break;
            }
        }
        return DD_OK;
    }

    /**
     * Whether a display mode is one a descriptor names, by the fields its
     * flags name: the size, and the depth its pixel format has.
     *
     * @param {number} address  The descriptor, or zero for every mode.
     * @param {typeof DDSURFACEDESC | typeof DDSURFACEDESC2} layout
     * @returns {(width: number, height: number, depth: number) => boolean}
     */
    const describedMode = (address, layout)=>{
        const asked = (address >>> 0) === 0 ? null
            : readSurfaceDesc(memory.guest, address >>> 0, layout);
        if (!asked)
        {
            return ()=>true;
        }
        return (width, height, depth)=>((asked.flags & DDSD_WIDTH) === 0 || asked.width === width)
            && ((asked.flags & DDSD_HEIGHT) === 0 || asked.height === height)
            && ((asked.flags & DDSD_PIXELFORMAT) === 0 || asked.pixelFormat.bitCount === depth);
    };

    /**
     * Whether a surface is one a descriptor names, by the fields its flags
     * name and no others.
     *
     * @param {import('../ddraw/structs.js').SurfaceDescFields} asked @param {any} surface
     */
    const describes = (asked, surface)=>((asked.flags & DDSD_CAPS) === 0
            || ((asked.caps & ~surface.caps) === 0 && ((asked.caps2 ?? 0) & ~surface.caps2) === 0))
        && ((asked.flags & DDSD_WIDTH) === 0 || asked.width === surface.width)
        && ((asked.flags & DDSD_HEIGHT) === 0 || asked.height === surface.height)
        && ((asked.flags & DDSD_PIXELFORMAT) === 0
            || samePixelFormat(asked.pixelFormat, surface.pixelFormat));

    /**
     * The surfaces that could be made as a descriptor asks, each named to the
     * callback with no surface: at its size, or at every display size, in its
     * format or the display's. A format no surface is made in names none.
     *
     * @param {any} root
     * @param {import('../ddraw/structs.js').SurfaceDescFields | null} asked
     * @param {typeof DDSURFACEDESC | typeof DDSURFACEDESC2} layout
     * @param {number} callback @param {number} context
     */
    async function enumerateCreatable(root, asked, layout, callback, context){
        const call = /** @type {NonNullable<typeof callGuest>} */ (callGuest);
        const askedBy = currentThread?.();
        const named = asked && (asked.flags & DDSD_PIXELFORMAT) !== 0;
        const pixelFormat = named
            ? /** @type {import('../ddraw/structs.js').SurfaceDescFields} */ (asked).pixelFormat
            : /** @type {import('../ddraw/structs.js').PixelFormatFields} */ (
                pixelFormatForDepth(root.displayMode.bitCount));
        if ((pixelFormat.flags & DDPF_FOURCC) !== 0
            && !DXT_CODES.includes(pixelFormat.fourCC >>> 0))
        {
            return DD_OK;
        }
        const sized = asked && (asked.flags & (DDSD_WIDTH | DDSD_HEIGHT))
            === (DDSD_WIDTH | DDSD_HEIGHT);
        const sizes = sized
            ? [[(asked).width, /** @type {any} */ (asked).height]]
            : [...new Map(displayModes(screen()).map(mode=>[`${mode.width}x${mode.height}`,
                [mode.width, mode.height]])).values()];
        for (const [width, height] of sizes)
        {
            const desc = descriptorScratch();
            writeSurfaceDesc(memory.guest, desc, layout, {
                flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PITCH | DDSD_PIXELFORMAT,
                width,
                height,
                pitch: width * bytesPerPixel(pixelFormat),
                backBufferCount: 0,
                mipMapCount: 0,
                caps: asked?.caps ?? 0,
                caps2: asked?.caps2 ?? 0,
                pixelFormat,
            });
            const answer = await call({ entry: callback, args: [0, desc, context],
                thread: askedBy });
            if ((answer >>> 0) === DDENUMRET_CANCEL)
            {
                break;
            }
        }
        return DD_OK;
    }

    // --- the ddraw object ---

    /** @type {Record<string, typeof GENERATIONS[keyof typeof GENERATIONS]>} */
    const GENERATION_BY_NAME = Object.fromEntries(
        Object.values(GENERATIONS).map(generation=>[generation.name, generation]));

    /**
     * The capabilities this build reports, for the hardware and the emulation
     * layer alike: one backend answers as both, and a program that branches on
     * the difference finds none. 3D is among them -- DirectDraw carries
     * Direct3D 7, and a DirectX 7 program looks for DDCAPS_3D here before it
     * asks Direct3D anything -- with the depth fill Blt does and the depths of
     * the z-buffer formats Direct3D enumerates.
     *
     * @param {number} pointer
     * @param {'hal' | 'hel' | 'none'} kind  The hardware's, the emulation's,
     *        or the hardware's of an object made without any.
     * @param {number} [used]  The video memory the object's surfaces take, which
     *        is not free (ddraw1 test_create_surface_pitch).
     */
    const writeCaps = (pointer, kind, used = 0)=>{
        const at = pointer >>> 0;
        const size = fields.readU32(at + DDCAPS.dwSize);
        if (!DDCAPS_SIZES.includes(size))
        {
            return DDERR_INVALIDPARAMS;
        }
        memory.writeMemory(at, new Uint8Array(size));
        // The emulation's surfaces are those Windows 8 and later name, and an
        // object made without hardware has none in hardware (test_caps).
        const surfaceCaps = { hal: SURFACE_CAPS, hel: HEL_SURFACE_CAPS, none: 0 }[kind];
        fields.writeStruct(at, DDCAPS, {
            dwSize: size,
            dwCaps: (DDCAPS_3D | DDCAPS_BLT | DDCAPS_BLTSTRETCH | DDCAPS_BLTCOLORFILL
                | DDCAPS_BLTDEPTHFILL | DDCAPS_COLORKEY | DDCAPS_GDI | DDCAPS_PALETTE
                | DDCAPS_CANBLTSYSMEM) >>> 0,
            // A primary's gamma ramp is claimed where the display applies it.
            dwCaps2: DDCAPS2_CERTIFIED | DDCAPS2_WIDESURFACES | DDCAPS2_CANRENDERWINDOWED
                | (gamma?.applies() ? DDCAPS2_PRIMARYGAMMA : 0),
            dwCKeyCaps: DDCKEYCAPS_SRCBLT | DDCKEYCAPS_DESTBLT,
            // Blt's effects and raster operations, as ddraw/blit.js makes them.
            dwFXCaps: DDFXCAPS_BLTMIRRORLEFTRIGHT | DDFXCAPS_BLTMIRRORUPDOWN,
            dwPalCaps: DDPCAPS_8BIT | DDPCAPS_PRIMARYSURFACE | DDPCAPS_ALLOW256,
            dwZBufferBitDepths: kind === 'hal' ? DDBD_16 | DDBD_32 : DDBD_16,
            dwVidMemTotal: videoMemory?.() ?? VIDEO_MEMORY,
            dwVidMemFree: Math.max(0, (videoMemory?.() ?? VIDEO_MEMORY) - used),
            ddsOldCaps: surfaceCaps,
        });
        if (size >= DDCAPS.SIZE)
        {
            fields.writeU32(at + DDCAPS.ddsCaps, surfaceCaps);
        }
        // dwRops: a bit for each raster operation, by its index (the ROP's third byte).
        for (const rop of [ROP.BLACKNESS, ROP.WHITENESS, ROP.SRCCOPY])
        {
            const index = (rop >>> 16) & 0xff;
            const word = at + DDCAPS.dwRops + 4 * (index >>> 5);
            fields.writeU32(word, (fields.readU32(word) | 1 << (index & 31)) >>> 0);
        }
        return DD_OK;
    };

    /**
     * DDDEVICEIDENTIFIER, or its second form with the WHQL level after it,
     * from what the assembling caller knows of the hardware -- the answer
     * Direct3D's adapter identifier gives, so a program asking both finds one
     * card. The driver is named as a DLL because that is what the field holds
     * on Windows and what a program parsing it looks for. Only the structure's
     * own bytes are written: rounded up to its alignment it would run four
     * bytes into whatever the caller keeps after it.
     *
     * @param {number} address @param {boolean} withWhql
     */
    const writeDeviceIdentifier = (address, withWhql)=>{
        const { vendorId, deviceId, description } = describeAdapter(identity?.() ?? null);
        const block = new Uint8Array(withWhql
            ? DDDEVICEIDENTIFIER2.SIZE
            : DDDEVICEIDENTIFIER2.dwWHQLLevel);
        /** @param {string} text @param {number} at */
        const ascii = (text, at)=>{
            for (let index = 0; index < Math.min(text.length, MAX_DDDEVICEID_STRING - 1); index++)
            {
                block[at + index] = text.charCodeAt(index) & 0x7f;
            }
        };
        ascii(DISPLAY_DRIVER.file, DDDEVICEIDENTIFIER2.szDriver);
        ascii(description, DDDEVICEIDENTIFIER2.szDescription);
        const view = new DataView(block.buffer);
        // Version 1.0.0.0: the product word is the LARGE_INTEGER's high dword.
        view.setUint32(DDDEVICEIDENTIFIER2.liDriverVersion + 4, 0x00010000, true);
        view.setUint32(DDDEVICEIDENTIFIER2.dwVendorId, vendorId, true);
        view.setUint32(DDDEVICEIDENTIFIER2.dwDeviceId, deviceId, true);
        block.set(ADAPTER_GUID, DDDEVICEIDENTIFIER2.guidDeviceIdentifier);
        if (withWhql)
        {
            view.setUint32(DDDEVICEIDENTIFIER2.dwWHQLLevel, 1, true);
        }
        memory.writeMemory(address, block);
    };

    /**
     * The level set, on the window named or the one DirectDraw made for the
     * device. The window is taken before the level is: a program that sets
     * another level from the WM_ACTIVATEAPP taking it sends is answered,
     * and then this level is the object's (Wine's
     * test_coop_level_activateapp). Giving the screen back puts back the
     * mode it was given in, sizing the window normal mode is set on to it,
     * unless the first generation has set a level on the object (Wine's
     * test_coop_level_mode_set and test_coop_level_versions).
     *
     * @param {any} root
     * @param {number} window
     * @param {number} flags
     * @param {1 | 2 | 4 | 7} version
     */
    const setLevel = (root, window, flags, version)=>{
        const wasExclusive = (root.cooperativeLevel & DDSCL_EXCLUSIVE) !== 0;
        return andThen(holdWindow(root, window, flags), ()=>{
            const restores = root.restoresMode && version !== 1;
            const hr = root.setCooperativeLevel(window, flags, { putsModeBack: restores });
            if (!focus)
            {
                coverScreen(root);
            }
            const exclusive = (root.cooperativeLevel & DDSCL_EXCLUSIVE) !== 0;
            if (exclusive)
            {
                exclusiveHolders.add(root);
            }
            else
            {
                exclusiveHolders.delete(root);
            }
            if (hr === DD_OK && version === 1)
            {
                root.noteLevelOfFirst();
            }
            return hr === DD_OK && wasExclusive && !exclusive && restores
                ? andThen(leaveScreen(root, window), ()=>hr) : hr;
        });
    };

    /**
     * The methods of one ddraw generation.
     *
     * @param {typeof GENERATIONS[keyof typeof GENERATIONS]} generation
     * @param {1 | 2 | 4 | 7} version
     */
    const ddrawMethods = (generation, version)=>({
        Compact: ()=>DD_OK,

        /** @param {any} root @param {number[]} args */
        CreateClipper: (root, [flags, out, outer])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const made = root.createClipper(flags >>> 0, { outer: outer >>> 0 });
            if (made.hr === DD_OK)
            {
                handBack(made.clipper, clipperInterfaces, IID_IDirectDrawClipper, out >>> 0);
            }
            return made.hr;
        },

        /** @param {any} root @param {number[]} args */
        CreatePalette: (root, [flags, entries, out, outer])=>{
            if ((out >>> 0) === 0 || (entries >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const made = root.createPalette(flags >>> 0,
                readEntries(entries, paletteEntryCount(flags >>> 0)),
                { version, outer: outer >>> 0 });
            if (made.hr === DD_OK)
            {
                handBack(made.palette, paletteInterfaces, IID_IDirectDrawPalette, out >>> 0);
            }
            return made.hr;
        },

        /**
         * The descriptor is read after the checks the object makes first:
         * a malformed one under no cooperative level is never mentioned,
         * which is why null is passed through rather than refused here.
         *
         * @param {any} root @param {number[]} args
         */
        CreateSurface: (root, [desc, out, outer])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            // The pointer is probed before anything is made: one the program
            // cannot write through is refused rather than written through
            // (Wine's ddraw test_surface_qi, every version).
            if (memory.writable && !memory.writable(out >>> 0, 4))
            {
                return E_INVALIDARG;
            }
            const request = (desc >>> 0) === 0
                ? null
                : readSurfaceDesc(memory.guest, desc >>> 0, generation.layout);
            const made = root.createSurface(request, { version, outer: outer >>> 0 });
            if (made.hr !== DD_OK)
            {
                return made.hr;
            }
            handBack(made.surface, surfaceInterfaces, generation.surface, out >>> 0);
            return DD_OK;
        },

        /**
         * Every size the display lists, at every depth, and the screen's own size
         * if the table lacks it. Without a way into the guest this reports
         * success having named nothing.
         *
         * @param {any} root @param {number[]} args
         */
        EnumDisplayModes: (root, [, filter, context, callback])=>{
            if ((callback >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            if (!canEnumerate())
            {
                return DD_OK;
            }
            const call = /** @type {NonNullable<typeof callGuest>} */ (callGuest);
            // Whose call this is, before the loop awaits anything: only the
            // first callback of an enumeration runs on the thread standing here.
            const asked = currentThread?.();
            // The same sizes user32 and Direct3D list, each once whatever the
            // rates it is listed at there.
            const sizes = [...new Map(displayModes(screen())
                .map(mode=>[`${mode.width}x${mode.height}`, [mode.width, mode.height]])).values()];
            // A descriptor names the modes wanted by the fields it flags.
            const wanted = describedMode(filter, generation.layout);
            return (async()=>{
                for (const [width, height] of sizes)
                {
                    for (const depth of DEPTHS)
                    {
                        if (!wanted(width, height, depth))
                        {
                            continue;
                        }
                        const pixelFormat =
                            /** @type {import('../ddraw/structs.js').PixelFormatFields} */ (
                                pixelFormatForDepth(depth));
                        const desc = descriptorScratch();
                        writeSurfaceDesc(memory.guest, desc, generation.layout, {
                            flags: DDSD_WIDTH | DDSD_HEIGHT | DDSD_PITCH | DDSD_PIXELFORMAT
                                | DDSD_REFRESHRATE,
                            width,
                            height,
                            pitch: width * bytesPerPixel(pixelFormat),
                            backBufferCount: 0,
                            mipMapCount: 0,
                            caps: 0,
                            caps2: 0,
                            pixelFormat,
                        });
                        const answer = await call({ entry: callback >>> 0,
                            args: [desc, context >>> 0], thread: asked });
                        if ((answer >>> 0) === DDENUMRET_CANCEL)
                        {
                            return DD_OK;
                        }
                    }
                }
                return DD_OK;
            })();
        },

        /**
         * The surfaces that exist, or the ones that could be made, that a
         * descriptor names (or does not): only the fields its flags name are
         * compared. What could be made is enumerated, with no surface, at the
         * descriptor's size, or at every display size when it names none, in
         * the descriptor's format or the display's; it is asked by a match
         * alone and leaves out what exists (Wine's test_enum_surfaces).
         *
         * @param {any} root @param {number[]} args
         */
        EnumSurfaces: (root, [flags, desc, context, callback])=>{
            const existing = (flags & DDENUMSURFACES_DOESEXIST) !== 0;
            const creatable = (flags & DDENUMSURFACES_CANBECREATED) !== 0;
            const how = flags
                & (DDENUMSURFACES_ALL | DDENUMSURFACES_MATCH | DDENUMSURFACES_NOMATCH);
            if ((callback >>> 0) === 0 || (!existing && !creatable)
                || (creatable && (how !== DDENUMSURFACES_MATCH || (desc >>> 0) === 0))
                || ((desc >>> 0) === 0 && how !== DDENUMSURFACES_ALL))
            {
                return DDERR_INVALIDPARAMS;
            }
            if (!canEnumerate())
            {
                return DD_OK;
            }
            const asked = (desc >>> 0) === 0 ? null
                : readSurfaceDesc(memory.guest, desc >>> 0, generation.layout);
            if (creatable)
            {
                return enumerateCreatable(root, asked, generation.layout, callback >>> 0,
                    context >>> 0);
            }
            const matches = (/** @type {any} */ surface)=>!asked || describes(asked, surface);
            const chosen = root.allSurfaces().filter((/** @type {any} */ surface)=>(how
                === DDENUMSURFACES_ALL ? true : how === DDENUMSURFACES_NOMATCH
                    ? !matches(surface) : matches(surface)));
            return enumerateSurfaces(chosen, { id: generation.surface, layout: generation.layout },
                callback >>> 0, context >>> 0);
        },

        /**
         * The primary is what GDI draws on, so flipping to it needs one, and
         * one that flips.
         *
         * @param {any} root
         */
        FlipToGDISurface: root=>{
            const primary = root.primarySurface();
            if (!primary)
            {
                return DDERR_NOTFOUND;
            }
            return (primary.caps & DDSCAPS_FLIP) !== 0 ? DD_OK : DDERR_NOTFLIPPABLE;
        },

        /** @param {any} root @param {number[]} args */
        GetCaps: (root, [hal, hel])=>{
            if ((hal >>> 0) === 0 && (hel >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            for (const [pointer, emulation] of /** @type {const} */ ([[hal, false], [hel, true]]))
            {
                if ((pointer >>> 0) !== 0)
                {
                    // An object of the hardware alone describes no emulation
                    // (ddraw7 test_caps), one of the emulation alone no hardware.
                    const hr = writeCaps(pointer, emulation
                        ? (root.hardwareOnly ? 'none' : 'hel')
                        : root.emulated ? 'none' : 'hal', root.videoBytes ?? 0);
                    if (hr !== DD_OK)
                    {
                        return hr;
                    }
                }
            }
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetDisplayMode: (root, [out])=>{
            const given = (out >>> 0) === 0 ? 0 : fields.readU32(wholeAddress(out));
            const written = describedBy(given);
            if (!written)
            {
                return DDERR_INVALIDPARAMS;
            }
            for (let at = 0; at < given; at += 4)
            {
                fields.writeU32(wholeAddress(out) + at, 0);
            }
            const mode = root.displayMode;
            const pixelFormat = /** @type {import('../ddraw/structs.js').PixelFormatFields} */ (
                pixelFormatForDepth(mode.bitCount));
            writeSurfaceDesc(memory.guest, out >>> 0, written, {
                flags: DDSD_WIDTH | DDSD_HEIGHT | DDSD_PITCH | DDSD_PIXELFORMAT | DDSD_REFRESHRATE,
                width: mode.width,
                height: mode.height,
                pitch: mode.width * bytesPerPixel(pixelFormat),
                backBufferCount: 0,
                // A mode set with no rate, or never set, runs at the display's.
                mipMapCount: mode.refreshRate > 0 ? mode.refreshRate : refresh(),
                caps: 0,
                caps2: 0,
                pixelFormat,
            });
            fields.writeU32(wholeAddress(out), generation.layout.SIZE);
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        // The compressed formats a surface may be made in: DXT1 to DXT5. With
        // no list, or one too short, the count is what a list needs.
        GetFourCCCodes: (root, [count, codes])=>{
            if ((count >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const room = fields.readU32(wholeAddress(count));
            fields.writeU32(wholeAddress(count), DXT_CODES.length);
            if ((codes >>> 0) !== 0 && room >= DXT_CODES.length)
            {
                DXT_CODES.forEach((code, index)=>
                    fields.writeU32(wholeAddress(codes) + 4 * index, code));
            }
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetGDISurface: (root, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const primary = root.primarySurface();
            if (!primary)
            {
                fields.writeU32(wholeAddress(out), 0);
                return DDERR_NOTFOUND;
            }
            primary.addRef();
            handBack(primary, surfaceInterfaces, generation.surface, out >>> 0);
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetMonitorFrequency: (root, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), refresh());
            return DD_OK;
        },

        // The scan line counts on through the blank, past the last visible
        // line, the way the documentation's example numbers it.
        /** @param {any} root @param {number[]} args */
        GetScanLine: (root, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), rasterOf(root).position().line);
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetVerticalBlankStatus: (root, [out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            fields.writeU32(wholeAddress(out), rasterOf(root).position().inBlank ? 1 : 0);
            return DD_OK;
        },

        /** One a class factory made waits for this call; every other is born ready. */
        Initialize: (/** @type {any} */ root)=>(uninitialized.delete(root)
            ? DD_OK : DDERR_ALREADYINITIALIZED),

        /** @param {any} root */
        RestoreDisplayMode: (/** @type {any} */ root)=>{
            const hr = root.restoreDisplayMode();
            return hr === DD_OK ? andThen(showMode(root), ()=>hr) : hr;
        },

        /** @param {any} root @param {number[]} args */
        SetCooperativeLevel: (root, [window, flags])=>{
            const asked = window >>> 0;
            const level = flags >>> 0;
            const plan = root.planCooperativeLevel(asked, level);
            if (typeof plan === 'number')
            {
                if (plan === DD_OK && version === 1)
                {
                    root.noteLevelOfFirst();
                }
                return plan;
            }
            // Normal mode takes away the window DirectDraw made for a device.
            const made = (level & DDSCL_EXCLUSIVE) === 0 && root.deviceWindow !== 0
                ? user32?.('DestroyWindow')?.handler([root.deviceWindow]) : 0;
            return andThen(made, ()=>andThen(plan.deviceWindow ? makeDeviceWindow() : asked,
                (/** @type {number} */ target)=>{
                    if (!plan.deviceWindow)
                    {
                        return setLevel(root, target >>> 0, level, version);
                    }
                    if ((target >>> 0) === 0)
                    {
                        return E_FAIL;
                    }
                    root.deviceWindowMade(target >>> 0);
                    if ((level & DDSCL_SETFOCUSWINDOW) !== 0)
                    {
                        const hr = asked === 0 ? DDERR_NOHWND : root.setFocusWindow(asked);
                        if (hr !== DD_OK)
                        {
                            return hr;
                        }
                    }
                    return setLevel(root, target >>> 0, level, version);
                }));
        },

        // The first generation takes width, height and depth; every later one
        // adds a refresh rate and flags after them.
        /** @param {any} root @param {number[]} args */
        SetDisplayMode: (root, [width, height, depth, rate])=>{
            // The screen another object holds exclusively is not this one's
            // to change (Wine's test_coop_level_mode_set_multi).
            if (heldElsewhere(root))
            {
                return DDERR_NOEXCLUSIVEMODE;
            }
            const hr = root.setDisplayMode(
                width >>> 0, height >>> 0, depth >>> 0, version === 1 ? 0 : (rate >>> 0));
            if (hr === DD_OK && root.modeSet)
            {
                modesSet.set(root, { width: width >>> 0, height: height >>> 0,
                    bitCount: depth >>> 0, rate: version === 1 ? 0 : (rate >>> 0) });
            }
            return hr === DD_OK ? andThen(showMode(root), ()=>hr) : hr;
        },

        /**
         * Parks the caller until the blank begins, or ends. The event form is
         * the one the documentation says is not supported.
         *
         * @param {any} root @param {number[]} args
         */
        WaitForVerticalBlank: (root, [flags])=>{
            const edge = (flags >>> 0) === DDWAITVB_BLOCKBEGIN ? 'begin'
                : (flags >>> 0) === DDWAITVB_BLOCKEND ? 'end' : null;
            if (edge === null)
            {
                return (flags >>> 0) === DDWAITVB_BLOCKBEGINEVENT
                    ? DDERR_UNSUPPORTED
                    : DDERR_INVALIDPARAMS;
            }
            return new Promise(resolve=>{
                schedule(rasterOf(root).untilBlank(edge), ()=>resolve(DD_OK));
            });
        },

        /** @param {any} root @param {number[]} args */
        GetAvailableVidMem: (root, [, total, free])=>{
            if ((total >>> 0) === 0 && (free >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const whole = videoMemory?.() ?? VIDEO_MEMORY;
            if ((total >>> 0) !== 0)
            {
                fields.writeU32(wholeAddress(total), whole);
            }
            if ((free >>> 0) !== 0)
            {
                fields.writeU32(wholeAddress(free), Math.max(0, whole - (root.videoBytes ?? 0)));
            }
            return DD_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetSurfaceFromDC: (root, [handle, out])=>{
            if ((out >>> 0) === 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            const surface = root.surfaceWithDc(handle >>> 0);
            // A DC no surface of this object handed out names none.
            if (!surface)
            {
                fields.writeU32(wholeAddress(out), 0);
                return DDERR_NOTFOUND;
            }
            surface.addRef();
            // IDirectDraw4 hands back the first generation's interface, as
            // DDRAW.dll's export does; IDirectDraw7 its own (Wine's ddraw4 and
            // ddraw7 test_get_surface_from_dc).
            handBack(surface, surfaceInterfaces, generation.surface === IID_IDirectDrawSurface4
                ? IID_IDirectDrawSurface : generation.surface, out >>> 0);
            return DD_OK;
        },

        /** @param {any} root */
        RestoreAllSurfaces: (/** @type {any} */ root)=>root.restoreAllSurfaces(),

        /** @param {any} root */
        TestCooperativeLevel: root=>root.testCooperativeLevel(
            { heldElsewhere: heldElsewhere(root) }),

        /**
         * The host flag asks after the adapter a 3D-only card is attached to,
         * and the one adapter here is its own host.
         *
         * @param {any} root @param {number[]} args
         */
        GetDeviceIdentifier: (root, [out, flags])=>{
            if ((out >>> 0) === 0 || (flags & ~DDGDI_GETHOSTIDENTIFIER) !== 0)
            {
                return DDERR_INVALIDPARAMS;
            }
            writeDeviceIdentifier(out >>> 0, version === 7);
            return DD_OK;
        },
    });

    /**
     * Names the one DirectDraw device there is to a program's callback: the
     * primary display driver, which a program then creates by passing a null
     * GUID. The Ex form's callback takes a monitor handle as well, and the
     * primary device's is null -- it is the whole desktop, not one monitor.
     * Without a way into the guest nothing is named, and the program sees a
     * machine with no devices to choose between.
     *
     * @param {number} callback @param {number} context @param {boolean} withMonitor
     * @returns {number | Promise<number>}
     */
    const enumerateDevices = (callback, context, withMonitor)=>{
        if (!canEnumerate())
        {
            return DD_OK;
        }
        const call = /** @type {NonNullable<typeof callGuest>} */ (callGuest);
        const at = descriptorScratch();
        const name = at + 0x40;
        for (const [where, text] of /** @type {const} */ ([
            [at, 'Primary Display Driver'], [name, 'display'],
        ]))
        {
            memory.writeMemory(where, Uint8Array.from([...text, '\0'], c=>c.charCodeAt(0)));
        }
        return call({
            entry: callback,
            args: [0, at, name, context, ...(withMonitor ? [0] : [])],
            thread: currentThread?.(),
        }).then(()=>DD_OK);
    };

    /** Every generation, so a QueryInterface across them succeeds. */
    const ddrawInterfaces = [
        .../** @type {[1, 2, 4, 7]} */ ([1, 2, 4, 7]).map(version=>
            describe(GENERATIONS[version].id, GENERATIONS[version].slots,
                afterDevices(ddrawMethods(GENERATIONS[version], version)))),
        ...extraInterfaces,
    ];

    /**
     * The class object DllGetClassObject hands out for DirectDraw and
     * DirectDraw7: its CreateInstance makes an object that waits for
     * Initialize, answering any of the object's own interfaces.
     *
     * @param {(version: 1 | 7) => any} create
     * @param {1 | 7} version
     */
    const factoryFor = (create, version)=>{
        let references = 1;
        return {
            create,
            version,
            addRef: ()=>++references,
            release: ()=>(references = Math.max(0, references - 1)),
            get destroyed(){
                return references === 0;
            },
        };
    };
    const factoryInterfaces = [describe(IID_IClassFactory, ICLASSFACTORY_SLOTS, {
        /** @param {any} factory @param {number[]} args */
        CreateInstance: (factory, [outer, riid, out])=>{
            if ((out >>> 0) === 0)
            {
                return E_POINTER;
            }
            fields.writeU32(wholeAddress(out), 0);
            if ((outer >>> 0) !== 0)
            {
                return CLASS_E_NOAGGREGATION;
            }
            const wanted = (riid >>> 0) === 0 ? '' : readGuid(memory.guest, riid >>> 0);
            if (!ddrawInterfaces.some(entry=>entry.id === wanted))
            {
                return E_NOINTERFACE;
            }
            const root = factory.create(factory.version);
            if (!root)
            {
                return E_OUTOFMEMORY;
            }
            const facade = facadeOf(root);
            uninitialized.add(facade);
            fields.writeU32(wholeAddress(out), publisher.publish(facade, ddrawInterfaces, wanted));
            return DD_OK;
        },
        LockServer: ()=>DD_OK,
    })];

    return {
        /**
         * HRESULT DllGetClassObject(REFCLSID, REFIID, LPVOID *ppv): the class
         * object for DirectDraw or DirectDraw7, which CoCreateInstance reaches
         * through the class's InprocServer32 key.
         *
         * @param {number} clsid @param {number} riid @param {number} out
         * @param {(version: 1 | 7) => any} create
         */
        classObject(clsid, riid, out, create){
            if ((out >>> 0) === 0)
            {
                return E_POINTER;
            }
            fields.writeU32(wholeAddress(out), 0);
            const asked = (clsid >>> 0) === 0 ? '' : readGuid(memory.guest, clsid >>> 0);
            const version = asked === CLSID_DirectDraw ? 1 : asked === CLSID_DirectDraw7 ? 7 : 0;
            if (version === 0)
            {
                return CLASS_E_CLASSNOTAVAILABLE;
            }
            const wanted = (riid >>> 0) === 0 ? '' : readGuid(memory.guest, riid >>> 0);
            if (wanted !== IID_IClassFactory && wanted !== IID_IUnknown)
            {
                return E_NOINTERFACE;
            }
            fields.writeU32(wholeAddress(out),
                publisher.publish(factoryFor(create, version), factoryInterfaces, wanted));
            return DD_OK;
        },

        /**
         * HRESULT GetSurfaceFromDC(HDC hdc, IDirectDrawSurface **surface, HDC *device_dc)
         *
         * DDRAW.dll's own export: the surface a GetDC handed this DC out
         * of, whichever DirectDraw object made it, as its first generation.
         *
         * @param {number} hdc @param {number} out @param {number} deviceOut
         */
        surfaceFromDc(hdc, out, deviceOut){
            if ((out >>> 0) === 0 || (deviceOut >>> 0) === 0)
            {
                if ((out >>> 0) !== 0)
                {
                    fields.writeU32(wholeAddress(out), 0);
                }
                return E_INVALIDARG;
            }
            for (const reference of roots)
            {
                const root = reference.deref();
                if (!root)
                {
                    roots.delete(reference);
                    continue;
                }
                const surface = root.surfaceWithDc?.(hdc >>> 0);
                if (surface)
                {
                    surface.addRef();
                    handBack(surface, surfaceInterfaces, IID_IDirectDrawSurface, out >>> 0);
                    // The display's DC, which the surface's is made like
                    // (Wine's test_get_surface_from_dc: OBJ_DC, a raster display).
                    fields.writeU32(wholeAddress(deviceOut),
                        (gdi?.displayDc?.() ?? 0) || (hdc >>> 0));
                    return DD_OK;
                }
            }
            fields.writeU32(wholeAddress(out), 0);
            fields.writeU32(wholeAddress(deviceOut), 0);
            return DDERR_NOTFOUND;
        },

        /**
         * The options a ddraw object is created with so that its device
         * contexts are GDI's and its screen changes are seen.
         *
         * @param {1 | 2 | 4 | 7} version
         * @returns {import('../ddraw/objects.js').DirectDrawOptions}
         */
        rootOptions(version, emulated = false, hardwareOnly = false){
            /** @type {import('../ddraw/objects.js').DirectDrawOptions} */
            const options = {
                version,
                emulated,
                hardwareOnly,
                textureFormat: textureFormatOffered,
                surfaceCountOf,
                surfaceRefusal,
                surfaceSupports,
                onPresent: (surface, window, exclusive)=>{
                    if (present)
                    {
                        present({
                            buffer: surface.buffer,
                            width: surface.width,
                            height: surface.height,
                            pitch: surface.pitch,
                            bitCount: surface.bytesPerPixel * 8,
                            palette: surface.palette ? surface.palette.entries : null,
                        }, window, exclusive);
                    }
                },
            };
            if (gdi)
            {
                options.createDc = attributes=>gdi.createSurfaceDc(attributes);
                options.releaseDc = handle=>gdi.deleteSurfaceDc(handle);
            }
            if (gamma)
            {
                options.gamma = gamma;
            }
            if (deactivated)
            {
                options.application = {
                    deactivated,
                    deactivations: deactivations ?? (()=>0),
                };
            }
            const display = screen();
            options.screenWidth = display.width;
            options.screenHeight = display.height;
            options.screenMode = ()=>screen();
            options.registryMode = ()=>registryMode(screen());
            // The primary gone in a mode other than the registry's, its window
            // is drawn again (Wine's test_coop_level_mode_set: WM_PAINT then,
            // and not in the registry's mode).
            options.onPrimaryGone = ({ window, mode })=>{
                const registry = registryMode(screen());
                if (window !== 0 && (mode.width !== registry.width
                    || mode.height !== registry.height))
                {
                    user32?.('InvalidateRect')?.handler([window, 0, 1]);
                }
            };
            return options;
        },

        /**
         * Publishes the object DirectDrawCreate hands back, as the generation
         * the entry point promises.
         *
         * @param {any} root  What graphics.create('ddraw') returned.
         * @param {1 | 2 | 4 | 7} version
         * @returns {number}
         */
        publishRoot: (root, version)=>
            publisher.publish(facadeOf(root), ddrawInterfaces, GENERATIONS[version].id),

        /**
         * DirectDrawEnumerate, in the four forms DDRAW.dll exports. The wide
         * ones were never implemented by the runtime and answer that they are
         * not, having called nothing; a null callback is refused first.
         */
        enumerate: {
            /** @param {number} callback @param {number} context */
            ansi: (callback, context)=>((callback >>> 0) === 0
                ? DDERR_INVALIDPARAMS
                : enumerateDevices(callback >>> 0, context >>> 0, false)),
            /** @param {number} callback @param {number} context @param {number} flags */
            ansiEx: (callback, context, flags)=>((callback >>> 0) === 0
                || (flags & ~DDENUM_KNOWN) !== 0
                ? DDERR_INVALIDPARAMS
                : enumerateDevices(callback >>> 0, context >>> 0, true)),
            /** @param {number} callback */
            wide: callback=>((callback >>> 0) === 0 ? DDERR_INVALIDPARAMS : DDERR_UNSUPPORTED),
            wideEx: ()=>DDERR_UNSUPPORTED,
        },

        ownerOf,

        /** For tests, which have no guest to call through. */
        interfaces: {
            ddraw: ddrawInterfaces,
            surface: surfaceInterfaces,
            palette: paletteInterfaces,
            clipper: clipperInterfaces,
        },
    };
}
