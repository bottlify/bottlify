/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 9, between a guest call and the object that implements it.
 *
 * Everything here is translation and nothing is behaviour: a slot reads the
 * arguments the guest pushed, turns pointers into structures and interface
 * pointers into objects, calls the method that already exists in `d3d9/`, and
 * writes back whatever the caller left room for. A slot with no method in the
 * tables below answers E_NOTIMPL, which a program handles; a slot that answers
 * a failure code rather than doing what was asked is making the same point
 * more loudly, and says so where it stands.
 *
 * Out-parameters are where this is easy to get wrong in a way nothing reports.
 * A method that hands back an interface writes a pointer *and* takes a
 * reference; one that hands back a number writes it only if the caller passed
 * somewhere to put it. Both are done here rather than in the API objects,
 * because both are facts about the ABI rather than about Direct3D.
 *
 * Two things this version's ABI does that 8's did not, and that decide the
 * shape of several slots: nearly every create ends in a shared-handle pointer
 * that has to be null, and a handful of methods return something other than
 * an HRESULT -- a count, a boolean, a float -- which the caller reads as that.
 */

import { describe as describeAny } from './vtables.js';
import { fpuSetupCode } from './fpu.js';
import {
    D3DBOX, D3DDISPLAYMODE, D3DLIGHT7, D3DLOCKED_BOX, D3DLOCKED_BOX64, D3DLOCKED_RECT,
    D3DLOCKED_RECT64, lockRectInto, D3DPRESENT_PARAMETERS9, D3DPRESENT_PARAMETERS9_64,
    POINT, RECT, createFields, createLightReader, dwordsAt, floatsAt, intsAt, putLight,
    putMaterial, transformInto,
} from './structs.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DBASETEXTURE9_SLOTS, IDIRECT3DCUBETEXTURE9_SLOTS,
    IDIRECT3DDEVICE9_SLOTS,
    IDIRECT3DINDEXBUFFER9_SLOTS, IDIRECT3DQUERY9_SLOTS, IDIRECT3DRESOURCE9_SLOTS,
    IDIRECT3DSHADER9_SLOTS, IDIRECT3DSTATEBLOCK9_SLOTS,
    IDIRECT3DSURFACE9_SLOTS, IDIRECT3DSWAPCHAIN9_SLOTS, IDIRECT3DTEXTURE9_SLOTS,
    IDIRECT3DVERTEXBUFFER9_SLOTS, IDIRECT3DVERTEXDECLARATION9_SLOTS, IDIRECT3DVOLUME9_SLOTS,
    IDIRECT3DVOLUMETEXTURE9_SLOTS, IID_IDirect3D9, IID_IDirect3DVolume9,
    IID_IDirect3DVolumeTexture9, IDIRECT3D9EX_SLOTS, IDIRECT3DDEVICE9EX_SLOTS,
    IDIRECT3DSWAPCHAIN9EX_SLOTS, IID_IDirect3D9Ex, IID_IDirect3DDevice9Ex,
    IID_IDirect3DSwapChain9Ex,
    IID_IDirect3DBaseTexture9, IID_IDirect3DCubeTexture9, IID_IDirect3DDevice9,
    IID_IDirect3DIndexBuffer9, IID_IDirect3DResource9,
    IID_IDirect3DPixelShader9, IID_IDirect3DQuery9, IID_IDirect3DStateBlock9,
    IID_IDirect3DSurface9, IID_IDirect3DSwapChain9, IID_IDirect3DTexture9,
    IID_IDirect3DVertexBuffer9, IID_IDirect3DVertexDeclaration9, IID_IDirect3DVertexShader9,
} from '../d3d9/interfaces.js';
import {
    D3DADAPTER_IDENTIFIER9, D3DADAPTER_IDENTIFIER9_FIELDS, D3DCAPS9, D3DCAPS9_FLOATS,
    D3DCLIPSTATUS9, D3DDECL_END_STREAM, D3DDISPLAYMODEEX, D3DDISPLAYMODEFILTER,
    D3DINDEXBUFFER_DESC9, D3DSURFACE_DESC9, D3DVERTEXBUFFER_DESC9, D3DVERTEXELEMENT9,
    D3DVIEWPORT9, D3DVOLUME_DESC9,
} from '../d3d9/structs.js';
import {
    ADAPTER_STRING_LENGTH, D3DDEVICE_CREATION_PARAMETERS, D3DDEVICE_CREATION_PARAMETERS64,
    D3DGAMMARAMP, D3DRASTER_STATUS,
    GAMMA_RAMP_ENTRIES,
} from '../d3d8/structs.js';
import { D3DFMT_INDEX, D3DFMT, D3DPOOL, D3DRTYPE, PRIMARY_MONITOR } from '../d3d8/constants.js';
import { vertexCountOf } from '../d3d8/primitives.js';
import { drawArray } from '../internal/guest-records.js';
import { GuestSpan } from '../internal/guest-span.js';
import { createCursorTeller } from './cursor.js';
import { writeCard } from './adapter.js';
import { VIDEO_ADAPTER_NAME, videoCard } from '../../win32/devices.js';
import { capabilityWords } from '../d3d9/caps.js';
import { D3DCREATE, D3DDEVTYPE, DISPLAY_MODE_FORMATS, EX_SURFACE_USAGE, PALETTE_BYTES }
    from '../d3d9/device.js';
import { MAX_DECLARATION_LENGTH } from '../d3d9/declaration.js';
import { andThen, clearRects, createDisplayMode, createGuestSelection, createScreenState }
    from './d3d-common.js';
import { DISPLAY_DRIVER, REFRESH_HZ, displayModes, refreshRatesOf }
    from '../../win32/user32/display.js';
import { functionLength } from '../../win32/common/shader-tokens.js';
import { createPresentQueue, createRaster, rasterStatus } from './raster.js';
import { queryAs } from './guid.js';
import { readGuid } from '../../../system/guid.js';
import { cursorMoved } from './d3d8.js';
import { D3D_PRIVATE_DATA, createPrivateData } from './privatedata.js';
import {
    createShadow, syncedMethods, HOST_MIRRORS, appendCommand, createLevelLocks,
    levelIndex, facePlace, createDeviceRings,
} from './shadow.js';
import { compiledAt } from '../../../system/guest-code.js';
import { APART } from './apart.js';
import { createLockTimes } from './lock-times.js';
import { createLockTouches } from './lock-touches.js';
import { hostNow } from '../../../system/host-clock.js';
import { BOUND, COMMAND, POLLS_BETWEEN, QUERY, COUNT_STATE } from './block.js';
import { SpanWords } from '../internal/span-words.js';
import {
    DRAWABLE_MIRRORS, RENDER_STATE_MIRROR, SAMPLER_STATE_MIRROR, TRANSFORM_MIRROR,
    DEPTH_STENCIL_MIRROR, RENDER_TARGET_MIRROR, VIEWPORT_GUARD_9, VIEWPORT_MIRROR, commandCode,
    SCISSOR_MIRROR, SOFTWARE_MIRROR, STRETCH_GUARD, UPDATE_GUARD, stageStateMirror,
} from './routines/command.js';
import {
    getDeviceCode, getLevelDescCode, getTypeCode,
    getRenderStateCode, getTargetCode, getSamplerStateCode, getSurfaceDescCode,
    getSurfaceLevelCode, getTextureStageStateCode, getTransformCode, getViewportCode,
    getScissorCode,
} from './routines/getters.js';
import { BOUND_GETTERS_9, BOUND_MIRRORS, boundGetterCode, getFormatCode } from './routines/bound.js';
import { I386, X64 } from './routines/assemble.js';
import {
    lockCode, moveCopyCode, unlockCode, lockLevelCode, unlockLevelCode,
} from './routines/locks.js';
import { COMPILED as IN_GUEST } from './inguest.calls.js';
import { D3DTSS9 } from '../d3d9/samplerstates.js';
import { commandWord, walkWords, wordBase } from '../d3d8/commands.js';
import { APART_COMMANDS, COMMANDS, D3D9_COMMANDS, commandSlot } from '../d3d9/commands.js';
import { createRingNames } from './ring-names.js';
import { ringTally } from './ring-tally.js';
import { loudRefusals } from './refusals.js';
import { createPresentWindows } from './present-window.js';
import { wholeAddress } from '../../../system/address.js';

/**
 * Every interface here is its object's IUnknown: one inheritance chain, one
 * pointer (com.js `identity`).
 *
 * @param {Parameters<typeof describeAny>} args
 * @returns {import('./com.js').InterfaceDescriptor}
 */
const describe = (...args)=>({ ...describeAny(...args), identity: true });

/**
 * A plain interface list as the front of an extended object's: the plain
 * interface answered by the extended one's pointer, as single inheritance lays
 * an IDirect3DDevice9Ex out (Wine's d3d9ex.c test_reset_resources: an orphaned
 * back buffer's GetContainer for IDirect3DDevice9 is the device the program holds).
 *
 * @param {import('./com.js').InterfaceDescriptor[]} plain
 * @param {string} base @param {string} extended
 */
const frontOf = (plain, base, extended)=>plain.map(face=>(face.id === base
    ? { ...face, sharedWith: extended } : face));


/** Direct3D 9's stage state types below 32, a bit each: what the guest routine takes. */
const STAGE_STATE_TYPES_9 = Object.values(D3DTSS9)
    .reduce((mask, type)=>(type < 32 ? mask | (1 << type) : mask), 0) >>> 0;

/**
 * What the command routines keep in the block beside the record (`shadow.js`):
 * the values the getters in the guest read, and the state the routines of
 * later calls check theirs against -- a viewport's own checks first.
 *
 * @type {Record<string, any[]>}
 */
export const COMMAND_MIRRORS = {
    SetRenderState: [...RENDER_STATE_MIRROR],
    SetTransform: [...TRANSFORM_MIRROR],
    SetTextureStageState: stageStateMirror(STAGE_STATE_TYPES_9),
    SetViewport: [...VIEWPORT_GUARD_9, ...VIEWPORT_MIRROR],
    SetScissorRect: [...SCISSOR_MIRROR],
    SetSamplerState: [...SAMPLER_STATE_MIRROR],
    SetSoftwareVertexProcessing: [...SOFTWARE_MIRROR],
    BeginScene: [...DRAWABLE_MIRRORS.BeginScene],
    EndScene: [...DRAWABLE_MIRRORS.EndScene],
    SetFVF: [...DRAWABLE_MIRRORS.SetFVF,
        ...BOUND_MIRRORS.SetFVF],
    SetVertexDeclaration: [...DRAWABLE_MIRRORS.SetVertexDeclaration,
        ...BOUND_MIRRORS.SetVertexDeclaration],
    SetStreamSource: [...DRAWABLE_MIRRORS.SetStreamSource9,
        ...BOUND_MIRRORS.SetStreamSource9],
    SetIndices: [...DRAWABLE_MIRRORS.SetIndices,
        ...BOUND_MIRRORS.SetIndices9],
    DrawPrimitiveUP: [...DRAWABLE_MIRRORS.DrawPrimitiveUP,
        ...BOUND_MIRRORS.DrawPrimitiveUP],
    DrawIndexedPrimitiveUP: [...DRAWABLE_MIRRORS.DrawIndexedPrimitiveUP,
        ...BOUND_MIRRORS.DrawIndexedPrimitiveUP],
    SetTexture: [...BOUND_MIRRORS.SetTexture9],
    SetVertexShader: [...BOUND_MIRRORS.SetVertexShader],
    SetPixelShader: [...BOUND_MIRRORS.SetPixelShader],
    SetRenderTarget: [...RENDER_TARGET_MIRROR],
    SetDepthStencilSurface: [...DEPTH_STENCIL_MIRROR],
    StretchRect: [...STRETCH_GUARD],
    UpdateTexture: [...UPDATE_GUARD],
};

const UPDATE_SLOT = commandSlot('UpdateTexture');
/** An UpdateTexture's record: its two textures. */
const UPDATE_BYTES = COMMAND.ARGS + 2 * 4;
const NEAR = new SpanWords();
/** Where the first UpdateTexture of a run of records is, in bytes, -1 for none.
 * @param {import('../internal/guest-span.js').ByteSource} records */
const updateIn = records=>{
    const all = walkWords(records, NEAR);
    const base = wordBase(records);
    const last = base + (records.byteLength >>> 2);
    for (let at = base; at < last;)
    {
        const length = commandWord(all, at + 1) >>> 2;
        if (commandWord(all, at) === UPDATE_SLOT)
        {
            return (at - base) * 4;
        }
        if (length === 0)
        {
            break;
        }
        at += length;
    }
    return -1;
};

/**
 * The same mirrors as the host keeps them (`HOST_MIRRORS`), for the setters
 * whose records it writes itself (`appendCommand`); a method with a mirror
 * not here goes into the guest.
 */
export const HOST_COMMAND_MIRRORS = {
    SetRenderState: HOST_MIRRORS.renderState,
    SetTransform: HOST_MIRRORS.transform,
    SetTextureStageState: HOST_MIRRORS.stageState(STAGE_STATE_TYPES_9),
    SetViewport: HOST_MIRRORS.viewport9,
    SetScissorRect: HOST_MIRRORS.scissor,
    SetSamplerState: HOST_MIRRORS.samplerState,
    SetSoftwareVertexProcessing: HOST_MIRRORS.software,
    BeginScene: HOST_MIRRORS.beginScene,
    EndScene: HOST_MIRRORS.endScene,
    SetFVF: HOST_MIRRORS.fvf,
    SetVertexDeclaration: HOST_MIRRORS.declaration,
    SetStreamSource: HOST_MIRRORS.streamSource9,
    SetIndices: HOST_MIRRORS.indices,
    SetTexture: HOST_MIRRORS.texture9,
    SetVertexShader: HOST_MIRRORS.vertexShader,
    SetPixelShader: HOST_MIRRORS.pixelShader,
    SetRenderTarget: HOST_MIRRORS.renderTarget,
    SetDepthStencilSurface: HOST_MIRRORS.depthStencil,
    StretchRect: HOST_MIRRORS.stretch,
};

const D3D_OK = 0;
const S_FALSE = 1;
const D3DERR_INVALIDCALL = 0x8876086c | 0;
const D3DERR_NOTFOUND = 0x88760866;
/** D3DQUERYTYPE_OCCLUSION. */
const D3DQUERYTYPE_OCCLUSION = 9;
/** D3DISSUE_BEGIN. */
const D3DISSUE_BEGIN = 2;
const D3DERR_NOTAVAILABLE = 0x8876086a | 0;
const D3DSCANLINEORDERING_PROGRESSIVE = 1;
const D3DSCANLINEORDERING_INTERLACED = 2;
const D3DDISPLAYROTATION_IDENTITY = 1;
/** The adapter's LUID, low part; the high part is zero. */
const ADAPTER_LUID = 0x00000001;
const D3DERR_OUTOFVIDEOMEMORY = 0x8876017c | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;

/** The program keeps its windows itself: a full-screen device changes neither (`focus.js`). */
const D3DCREATE_NOWINDOWCHANGES = 0x00000800;

/** What a device of the plain interface answers a shared handle with. */
const E_NOTIMPL = 0x80004001 | 0;
/** D3DENUM_NO_WHQL_LEVEL: skip the certification lookup, which took seconds on real Windows. */
const D3DENUM_NO_WHQL_LEVEL = 0x00000002;
/** D3DPRESENTFLAG_LOCKABLE_BACKBUFFER. */
const LOCKABLE_BACKBUFFER = 0x00000001;


/** The most dwords a shader read from guest memory may run to before it is given up on. */
const MAX_SHADER_DWORDS = 1 << 16;

/**
 * @param {Object} deps
 * @param {any} deps.publisher   From createPublisher.
 * @param {any} deps.memory      readMemory/writeMemory.
 * @param {() => any} deps.screen  The display this build is configured for.
 * @param {(api: string, detail: string, severity?: 'loss') => void} [deps.divergence]
 * @param {(cursor: import('./d3d8.js').CursorNotice) => void} [deps.cursor]
 * @param {(x: number, y: number) => void} [deps.placeCursor]  The cursor put on the screen, as
 *     SetCursorPos puts it: SetCursorPosition's, for a device with a cursor set.
 * @param {() => { x: number, y: number } | null} [deps.cursorAt]  Where the cursor is.
 * @param {(pointer: number) => void} [deps.devicePublished]  Told of every device a
 *     create hands out, by its interface pointer.
 *     Where the program's cursor goes; without a taker the call is refused.
 * @param {(width: number, height: number,
 *          where?: { window?: number, fullscreen?: boolean, announce?: boolean },
 *          ) => void} [deps.resolution]
 *     Told the resolution a device is created or reset at, to report as the
 *     screen -- and which window it presents into, so a fullscreen one can be
 *     placed. `announce` asks that the window be told its size even if it
 *     did not change.
 * @param {import('./adapter.js').VideoCard} [deps.card]
 * @param {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [deps.callGuest]  A call into the program: its own objects' AddRef and
 *     Release, which private data holds them by.
 * @param {() => any} [deps.currentThread]
 * @param {ReturnType<typeof import('./focus.js').createFocusWindows> | null} [deps.focus]
 *        A full-screen device's focus and device windows (`focus.js`).
 * @param {(window: number) => { width: number, height: number } | null} [deps.windowClientSize]
 *     The client area of a window, which is the size a back buffer asked for
 *     as zero by zero takes. Without it the configured display is the nearest
 *     size this layer knows.
 * @param {(window: number) => boolean} [deps.windowShown]  Whether a window and its
 *     ancestors are shown, which decides whether a present into it is (`present-window.js`);
 *     absent, every present is.
 * @param {import('./present-window.js').ShownIn} [deps.shownIn]  Hears each
 *     picture shown, with its window (`present-window.js`).
 * @param {import('../d3d9/resources.js').SurfaceGdi} [deps.gdi]
 *     Device contexts over a surface's pixels, for GetDC; absent, none is handed out.
 * @param {() => number} [deps.now]  The clock the display's raster runs on, in milliseconds.
 * @param {() => number} [deps.refresh]  The display's rate, in hertz: its raster's and its
 *     current mode's. REFRESH_HZ when none is given.
 * @param {(listener: () => void) => void} [deps.onModeSet]  Has it told each time the display's
 *     mode is set, whoever sets it.
 * @param {(deadline: number, result: number | Promise<number>) => any} [deps.waitUntil]
 *     Stops the calling thread
 *     until that time of `now`'s clock, where its call answers `result`: how a
 *     Present waits for the blank its interval names. Absent, a Present answers at once.
 * @param {() => void} [deps.presented]  Told of every frame a device presents.
 * @param {Set<string>} [deps.traps]  Guest routines kept as traps, by name or group
 *     (`guestsBut`).
 * @param {(bytes: number) => number} [deps.allocate]  Guest memory, for a device's
 *     block of the state its setters write without leaving the guest.
 * @param {(address: number) => void} [deps.free]  Where it goes back with the device.
 * @param {{ allocate: (bytes: number) => number, free: (address: number) => void }}
 *     [deps.privateHeap]  The process heap, where SetPrivateData keeps the bytes it is given.
 * @param {number} [deps.ringBytes]  A device's command ring's size (`shadow.js`).
 * @param {(bytes: number, unbroken?: boolean) => number} [deps.allocateCode]  Pages of
 *     their own for those setters' code, which no slice ends inside unless `unbroken`
 *     is false.
 * @param {import('./shadow.js').ShadowPhases} [deps.phases]  Where a device's entry work is timed.
 * @param {4 | 8} [deps.pointerSize]  8 for a 64-bit process, whose structures lay out a
 *     pointer or a handle in eight bytes and whose out parameters take one whole.
 * @param {(value: number) => void} [deps.floatResult]  Sets a float a method answers
 *     where its caller reads it, when that is not EAX: XMM0 in a 64-bit process.
 * @param {import('./lock-touches.js').Progress | null} [deps.lockTouches]
 *     What is touched of a locked target is counted
 *     (`lock-touches.js`).
 * @param {ReturnType<typeof import('./ring-names.js').createRingNames>} [deps.ringNames]
 *     The objects a run of the ring names.
 */
export function createDirect3D9Seam(
    { focus: focusWindows = null, publisher, memory, screen, divergence, cursor, placeCursor,
        privateHeap,
        cursorAt, devicePublished, resolution,
        card = videoCard(), callGuest, currentThread,
        windowClientSize, windowShown, shownIn, gdi, now = ()=>performance.now(), waitUntil,
        presented,
        refresh = ()=>REFRESH_HZ, onModeSet,
        allocate, free, allocateCode, ringBytes,
        traps = new Set(), phases, pointerSize = 4, floatResult, lockTouches = null,
        ringNames = createRingNames({ publisher }) },
)
{
    /** The getters a device answers in the guest, as against the calls its ring carries. */
    const GUEST_GETTERS = new Set(['GetDisplayMode', 'GetDirect3D',
        'GetRenderState', 'GetTransform', 'GetTextureStageState',
        'GetViewport', 'GetSamplerState', 'GetRenderTarget', 'GetDepthStencilSurface',
        'GetCreationParameters', 'GetScissorRect', 'GetSoftwareVertexProcessing', 'GetFVF',
        ...Object.keys(BOUND_GETTERS_9)]);
    const { guestsBut, deviceGroup } = createGuestSelection(traps, GUEST_GETTERS);
    const fields = createFields(memory);
    const long = pointerSize === 8;
    if (memory.guest.pointerSize !== pointerSize)
    {
        throw new Error(`the seam was told of ${pointerSize}-byte pointers over a port of ${
            memory.guest.pointerSize}`);
    }
    /** What the guest routines are built for: the process's width (`routines/assemble.js`). */
    const routineWidth = long ? X64 : I386;
    const bits = long ? 64 : 32;
    /**
     * A guest builder whose routine is built for `routineWidth`, which a 64-bit
     * process takes as a 32-bit one does (`createVtables`); every other one
     * stays a trap there.
     *
     * @template {Function} F
     * @param {F} build
     * @returns {F & { wide: true }}
     */
    const builtWide = build=>Object.assign(build, { wide: /** @type {true} */ (true) });
    /**
     * An interface, an address or a handle written to an out parameter: in a
     * 64-bit process the parameter is eight bytes and its high half is
     * written too, as zero -- whatever the program left there would otherwise
     * make the pointer it reads back another one.
     *
     * @param {number} address @param {number} value
     */
    const PRESENT_PARAMETERS = long ? D3DPRESENT_PARAMETERS9_64 : D3DPRESENT_PARAMETERS9;
    const CREATION_PARAMETERS = long ? D3DDEVICE_CREATION_PARAMETERS64
        : D3DDEVICE_CREATION_PARAMETERS;
    const LOCKED_RECT = long ? D3DLOCKED_RECT64 : D3DLOCKED_RECT;
    const LOCKED_BOX = long ? D3DLOCKED_BOX64 : D3DLOCKED_BOX;
    const privateData = createPrivateData({ memory, publisher, rules: D3D_PRIVATE_DATA,
        heap: privateHeap,
        callGuest, currentThread });
    /**
     * The rate of the mode the device runs in: the one a full-screen device
     * asked for, when the display lists it, else the display's own. A program
     * that steps its world once a frame is paced by this rate, not by how
     * often the page shows a frame.
     */
    const modeRefresh = ()=>{
        const asked = presenting && !presenting.windowed
            ? presenting.fullScreenRefreshRateInHz >>> 0 : 0;
        return refreshRatesOf(screen()).includes(asked) ? asked : refresh();
    };
    const displayMode = createDisplayMode({ screen, rate: modeRefresh, onModeSet });
    const raster = createRaster({
        now, refresh: modeRefresh, height: ()=>screen().height,
    });
    const presents = createPresentQueue(raster, waitUntil);
    /**
     * A Present's answer, once its frame has room in the queue of frames
     * waiting for their blanks (`createPresentQueue`): Direct3D beat-syncs
     * presentation to the retrace for every interval but IMMEDIATE, and a
     * program that steps its world once a frame keeps the display's time only
     * under that queue. A refused one shows nothing.
     *
     * Paced by the presenting device's own interval and mode: a program may make a
     * second device - a first start probing its card, IMMEDIATE - and let it go,
     * and the one it draws with keeps its own.
     *
     * @param {number | Promise<number>} hr
     * @param {any} device  the device presenting
     * @returns {any}
     */
    const pacedPresent = (hr, device)=>{
        presenting = parametersOf.get(device) ?? presenting;
        displayMode.rateMoved();
        if (typeof hr === 'number' && hr !== D3D_OK)
        {
            return hr;
        }
        presented?.();
        shadowOf(device)?.presented();
        return presents.held(hr, now(), presenting?.presentationInterval ?? 0);
    };

    /**
     * The device each resource was made by, for GetDevice. Weak, so this map
     * keeps nothing alive.
     *
     * @type {WeakMap<object, any>}
     */
    const owners = new WeakMap();

    /**
     * A record in the device's ring may name an object of its: the ring is played before the
     * count is touched on the host.
     *
     * @param {any} object @param {Set<number>} pointers  where it was published
     */
    const settles = (object, pointers)=>shadowOf(owners.get(object))?.syncFor(object, pointers);
    /**
     * A resource's methods, which the host makes after the calls the program made before them:
     * those its device's command ring still holds are made first, as before the device's own
     * methods. A draw in the ring that samples a texture, or reads a buffer, then meets it as it
     * was rather than as the lock about to be taken leaves it.
     *
     * @param {Record<string, any> | undefined} methods
     */
    const playedFirst = methods=>methods && Object.fromEntries(
        Object.entries(methods).map(([name, method])=>[name,
            (/** @type {any} */ object, /** @type {number[]} */ args)=>{
                const shadow = shadowOf(owners.get(object)
                    ?? (object.container ? owners.get(object.container) : undefined));
                // Before the ring is played, which clears what sent it here.
                if (name === 'Lock')
                {
                    shadow?.noteHostLock(object, args[3] >>> 0);
                }
                else if (name === 'LockRect' || name === 'LockBox')
                {
                    levelLocks.hostLock(owners.get(object) ?? owners.get(object.container), object,
                        levelIndex(args, object));
                }
                if (name === 'LockRect')
                {
                    shadow?.noteLockOverUpdates();
                    return timedLock(method, object, args, shadow);
                }
                if (!APART.has(name))
                {
                    shadow?.sync(name);
                }
                name === 'Lock' && shadow?.beforeLock(object, args[0] >>> 0, args[1] >>> 0,
                    args[3] >>> 0);
                return method(object, args);
            }]));
    const lockTimes = createLockTimes();
    const touches = lockTouches ? createLockTouches({ memory, progress: lockTouches }) : null;
    /**
     * A lock of a level, made as any method is, and what it cost written down.
     *
     * @param {(object: any, args: number[]) => any} method @param {any} object
     * @param {number[]} args  its flags last
     * @param {ReturnType<typeof createShadow> | null | undefined} shadow
     */
    const timedLock = (method, object, args, shadow)=>{
        // The machine's clock: the program's stands while a call of its is made.
        const began = hostNow();
        shadow?.sync('LockRect');
        const played = hostNow();
        const answer = method(object, args);
        lockTimes.took(object, args[args.length - 1] >>> 0, played - began, hostNow() - played);
        return answer;
    };
    /**
     * Where the object's device has a block.
     *
     * @param {(object: any, shadow: ReturnType<typeof createShadow>) => number} state
     */
    const inBlock = state=>(/** @type {any} */ object)=>{
        const shadow = shadowOf(owners.get(object));
        return shadow ? state(object, shadow) : 0;
    };
    /**
     * A resource's interface, its methods `playedFirst` and its count settled likewise (`settles`):
     * the last reference's Release is always the host's. `state` is the block its guest routines
     * read, made as it is published.
     *
     * @param {string} id @param {readonly any[]} slots @param {Record<string, any>} [methods]
     * @param {Record<string, any>} [guests] @param {(object: any) => void} [released]
     * @param {(object: any, shadow: ReturnType<typeof createShadow>) => number} [state]
     * @returns {import('./com.js').InterfaceDescriptor}
     */
    const describeResource = (id, slots, methods, guests, released, state)=>({ settles,
        maker: deviceOf, state: state && inBlock(state),
        ...describe(id, slots, playedFirst(methods), { ...deviceGuest(), ...guests }, released) });
    /** The device a resource is of. @param {any} object */
    const deviceOf = object=>owners.get(object) ?? owners.get(object.container);
    /** GetDevice in the guest, for every resource: one routine to a trap. */
    const deviceGuest = ()=>guestsBut('getters', allocate
        // cold: as the method tables are made.
        ? { GetDevice: builtWide((/** @type {{ trap: number }} */ { trap })=>
            // cold: as the method tables are made.
            placeCode(at=>getDeviceCode(at, trap, routineWidth))) }
        : {});

    /**
     * A create that failed leaves a null where its interface would have gone,
     * as Direct3D does.
     *
     * @param {number} out @param {number} hr
     */
    const clearAndRefuse = (out, hr)=>{
        if (out !== 0)
        {
            guest.setPtr(out, 0);
        }
        return hr;
    };

    /**
     * Whether a surface was made by a device other than this one: no target
     * of another device is bound (Wine's d3d9
     * test_render_target_device_mismatch).
     *
     * @param {any} device @param {any} surface
     */
    const madeElsewhere = (device, surface)=>{
        const owner = surface ? owners.get(surface) ?? owners.get(surface.container) : null;
        return owner !== null && owner !== undefined && owner !== device;
    };

    /**
     * A resource, published as whichever interface it is, with the reference
     * the out-parameter owes taken. Publishing can fail -- guest memory for a
     * vtable is finite -- and the failure is the whole call's: the pointer
     * written is the zero the publisher answered.
     *
     * @param {any} object
     * @param {import('./com.js').InterfaceDescriptor[]} interfaces
     * @param {string} id
     * @param {number} out
     * @param {number} [failure]
     * @param {any} [owner]
     */
    const handBack = (object, interfaces, id, out, failure = E_OUTOFMEMORY, owner = null)=>{
        const pointer = publishOwned(object, interfaces, id, owner);
        guest.setPtr(out, pointer);
        if (pointer && (interfaces === deviceInterfaces || interfaces === exDeviceInterfaces))
        {
            rings.add(pointer);
        }
        return pointer === 0 ? failure : D3D_OK;
    };

    /**
     * A resource published with what its owner gives it (`handBack`), no
     * reference taken: memoised, so the pointer is the one the program holds
     * or will be handed.
     *
     * @param {any} object
     * @param {import('./com.js').InterfaceDescriptor[]} interfaces
     * @param {string} id
     * @param {any} owner
     */
    const publishOwned = (object, interfaces, id, owner)=>{
        if (owner)
        {
            owners.set(object, owner);
        }
        return publisher.publish(object, interfaces, id);
    };

    /**
     * The window each additional swap chain presents into, where its pictures
     * are seen; the device's own chain presents into the device's window.
     *
     * @type {WeakMap<object, number>}
     */
    const chainWindows = new WeakMap();
    const presentWindows = createPresentWindows({ api: 'Direct3D 9', windowShown, divergence,
        shownIn });
    /**
     * Whether a present is shown: one into a shown window is, and every one of
     * a full-screen device.
     *
     * @param {any} device @param {number} window  Where it goes.
     * @param {any} [maker]  the swap chain, where it is not the device's own
     */
    const shows = (device, window, maker = device)=>
        presentWindows(window, fullScreen.has(device), maker);

    /**
     * Each device's block (`shadow.js`): its command ring, the buffers its
     * guest unlocked, and the render states, transforms and stage states the
     * getters in the guest read, laid out as Direct3D 8's are.
     *
     * @type {WeakMap<any, ReturnType<typeof createShadow>>}
     */
    const shadows = new WeakMap();
    /** @param {any} device */
    const shadowOf = device=>shadows.get(device) ?? null;
    const rings = createDeviceRings(pointer=>shadowOf(publisher.objectAt(pointer)));
    /**
     * The program let go of a resource. A call in the command ring that names
     * it is made now, while its pointer still resolves; after this the pointer
     * is nobody's.
     *
     * @param {any} resource
     */
    const retire = resource=>{
        privateData.released(resource);
        shadowOf(owners.get(resource))?.forget(resource);
    };
    /**
     * @param {(at: number) => Uint8Array} code
     * @param {boolean} [unbroken]  false for code a slice may end inside
     */
    const placeCode = (code, unbroken = true)=>{
        // Sized by a throwaway rendering: the bytes depend on where they
        // land only through relative jumps, never in length.
        const length = code(0).length;
        const at = allocateCode ? allocateCode(length, unbroken)
            : /** @type {(bytes: number) => number} */ (allocate)(length);
        memory.writeMemory(at, code(at));
        return at;
    };
    /** Where the copy a buffer's move makes (`moveCopyCode`) is, once placed. */
    let moveCopyAt = 0;
    const moveCopy = ()=>{
        if (moveCopyAt === 0)
        {
            moveCopyAt = placeCode(()=>moveCopyCode(routineWidth), false);
        }
        return moveCopyAt;
    };

    /**
     * The method that hands a resource its device: the same pointer the
     * program already holds, with the reference the call owes.
     *
     * @param {any} resource @param {number[]} args
     */
    const getDevice = (resource, [out])=>{
        const device = owners.get(resource);
        if (out === 0 || !device)
        {
            return D3DERR_INVALIDCALL;
        }
        device.addRef();
        const pointer = publisher.publish(device, deviceInterfaces, IID_IDirect3DDevice9);
        publisher.hands(device, pointer);
        guest.setPtr(out, pointer);
        return D3D_OK;
    };

    /**
     * What every resource interface answers in its first eight slots. A
     * priority is the resource's own, and only a managed one keeps it; a
     * surface has none to keep and reads back zero whatever it was told.
     *
     * @param {number} type  D3DRTYPE, or a function of the object for a texture.
     */
    const resourceMethods = (/** @type {number | ((object: any) => number)} */ type)=>({
        ...privateData.methods,
        GetDevice: getDevice,
        /** @param {any} resource @param {number[]} args */
        SetPriority: (resource, [priority])=>resource.SetPriority?.(priority >>> 0) ?? 0,
        /** @param {any} resource */
        GetPriority: resource=>resource.GetPriority?.() ?? 0,
        /** A texture's: a buffer goes to the GPU at its unlock. @param {any} resource */
        PreLoad: resource=>{
            resource.PreLoad?.();
            return 0;
        },
        /** @param {any} object */
        GetType: object=>(typeof type === 'function' ? type(object) : type),
    });

    /** A resource's type, which never changes. @param {number} type  D3DRTYPE */
    // cold: once an interface.
    const typeRoutine = type=>builtWide((/** @type {{ trap: number }} */ { trap })=>
        // cold: and its code.
        placeCode(at=>getTypeCode(at, trap, type, routineWidth)));
    /**
     * The guest's answer to it.
     *
     * @param {number} type @returns {Record<string, (builder: { trap: number }) => number>}
     */
    const typeGuests = type=>guestsBut('getters', allocate ? { GetType: typeRoutine(type) } : {});
    /** And to how many levels a texture has. */
    const countGuests = guestsBut('getters', allocate
        ? { GetLevelCount: builtWide((/** @type {{ trap: number }} */ { trap })=>
            // cold: once an interface.
            placeCode(at=>compiledAt(IN_GUEST.GetLevelCount.at(bits), at, trap))) }
        : {});
    /** And to a buffer's description. */
    const describedGuests = guestsBut('getters', allocate
        ? { GetDesc: builtWide((/** @type {{ trap: number }} */ { trap })=>
            // cold: once an interface.
            placeCode(at=>compiledAt(IN_GUEST.BufferGetDesc.at(bits), at, trap))) }
        : {});

    /** @param {number} pointer @returns {any} */
    const readRect = pointer=>(pointer === 0
        ? null
        : fields.readStruct(pointer, RECT));

    const { guest } = memory;
    /** @param {number} pointer @param {number} length */
    const readArray = (pointer, length)=>drawArray(guest, pointer, length);

    /** A colour in a material is four floats, and a material is four of those plus a power. */
    const readMaterial = (/** @type {number} */ pointer)=>{
        const f = floatsAt(guest, pointer, 17);
        const colour = (/** @type {number} */ at)=>(
            { r: f[at], g: f[at + 1], b: f[at + 2], a: f[at + 3] });
        return {
            Diffuse: colour(0),
            Ambient: colour(4),
            Specular: colour(8),
            Emissive: colour(12),
            Power: f[16],
        };
    };

    /** @param {number} address @param {any} material */
    const writeMaterial = (address, material)=>{
        putMaterial(fields.staged(17).floats, material);
        fields.writeStaged(address, 17);
    };

    /** D3DLIGHT9 is D3DLIGHT7's layout under this version's names. */
    const readLight = createLightReader(fields);

    /** @param {number} address @param {any} light */
    const writeLight = (address, light)=>{
        const { floats, dwords } = fields.staged(D3DLIGHT7.SIZE >>> 2);
        putLight(floats, dwords, light);
        fields.writeStaged(address, D3DLIGHT7.SIZE >>> 2);
    };

    /** @param {number} address @param {any} ramp */
    const writeGammaRamp = (address, ramp)=>{
        const words = new Uint16Array(GAMMA_RAMP_ENTRIES * 3);
        words.set(ramp.red, 0);
        words.set(ramp.green, GAMMA_RAMP_ENTRIES);
        words.set(ramp.blue, GAMMA_RAMP_ENTRIES * 2);
        memory.writeMemory(address, new Uint8Array(words.buffer));
    };

    /**
     * A declaration's elements up to the sentinel, which is not returned.
     * Reading stops one past the most a declaration may hold, so a caller
     * that forgot the sentinel is refused rather than read to the end of
     * memory.
     *
     * @param {number} pointer
     * @returns {import('../d3d9/declaration.js').VertexElement[] | null}
     */
    const readElements = pointer=>{
        /** @type {import('../d3d9/declaration.js').VertexElement[]} */
        const elements = [];
        for (let index = 0; index <= MAX_DECLARATION_LENGTH; index++)
        {
            const at = pointer + index * D3DVERTEXELEMENT9.SIZE;
            // Each field read in place: no copy of the element to read it from.
            const stream = guest.u16(at);
            if (stream === D3DDECL_END_STREAM)
            {
                return elements;
            }
            elements.push({
                Stream: stream,
                Offset: guest.u16(at + 2),
                Type: guest.u8(at + 4),
                Method: guest.u8(at + 5),
                Usage: guest.u8(at + 6),
                UsageIndex: guest.u8(at + 7),
            });
        }
        return null;
    };

    /**
     * @param {number} address
     * @param {readonly import('../d3d9/declaration.js').VertexElement[]} elements
     *        Sentinel included.
     */
    const writeElements = (address, elements)=>{
        const bytes = new Uint8Array(elements.length * D3DVERTEXELEMENT9.SIZE);
        elements.forEach((element, index)=>{
            const at = index * D3DVERTEXELEMENT9.SIZE;
            bytes[at] = element.Stream & 0xff;
            bytes[at + 1] = (element.Stream >>> 8) & 0xff;
            bytes[at + 2] = element.Offset & 0xff;
            bytes[at + 3] = (element.Offset >>> 8) & 0xff;
            bytes[at + 4] = element.Type & 0xff;
            bytes[at + 5] = element.Method & 0xff;
            bytes[at + 6] = element.Usage & 0xff;
            bytes[at + 7] = element.UsageIndex & 0xff;
        });
        memory.writeMemory(address, bytes);
    };

    /**
     * Follow instruction lengths on the port. The shader owns exactly the
     * words ending at END, with no intermediate list or speculative window.
     *
     * @param {number} pointer
     * @returns {Uint32Array | null}
     */
    const readTokens = pointer=>{
        const start = pointer;
        const length = functionLength(at=>memory.guest.u32(start + at * 4), MAX_SHADER_DWORDS);
        return length ? dwordsAt(memory.guest, start, length) : null;
    };

    /**
     * The levels the guest locks (`createLevelLocks`): a level in system
     * memory is never lent, since the recording makes an update's copy out of
     * it itself (`remote/replay.js`).
     */
    const levelLocks = createLevelLocks({ shadowOf });
    /**
     * A lock or unlock of a level the host made, told to the level's block
     * when it was answered D3D_OK.
     *
     * @param {any} object  a texture or a surface
     * @param {number | null} index  the texture's level
     * @param {boolean} locked @param {any} hr
     */
    const noteLevel = (object, index, locked, hr)=>{
        if (hr === D3D_OK)
        {
            levelLocks.locked(owners.get(object) ?? owners.get(object.container), object, index,
                locked);
        }
        return hr;
    };
    /**
     * A cube face's lock or unlock the host made, told to the face's block: a lock of the
     * face's surface the guest then tries finds it held (Wine's test_lockrect_invalid, a cube
     * face locked twice through two interfaces).
     *
     * @param {any} texture @param {number} face @param {number} level
     * @param {boolean} locked @param {any} hr
     */
    const noteFace = (texture, face, level, locked, hr)=>noteLevel(texture,
        facePlace(texture, face, level), locked, hr);
    /** @param {string} name */
    const levelGroup = name=>(name.startsWith('AddDirty') ? 'ring'
        : name.startsWith('Lock') || name.startsWith('Unlock') ? 'locks' : 'levels');
    /**
     * A texture's or a surface's lock and unlock as guest code, and a
     * texture's dirty region as a record of the device's ring.
     *
     * @param {'texture' | 'cube' | 'surface'} find @param {boolean} [box]
     */
    const levelGuests = (find, box = false)=>{
        const lock = box ? 'LockBox' : 'LockRect';
        const unlock = box ? 'UnlockBox' : 'UnlockRect';
        const dirty = box ? 'VolumeTexture.AddDirtyBox' : 'Texture.AddDirtyRect';
        return {
            [lock]: builtWide((/** @type {{ trap: number }} */ { trap })=>
                placeCode(at=>lockLevelCode(at, trap, { find, box }, routineWidth))),
            [unlock]: builtWide((/** @type {{ trap: number }} */ { trap })=>
                placeCode(at=>unlockLevelCode(at, trap, { find }, routineWidth))),
            ...(find === 'texture'
                ? { [box ? 'AddDirtyBox' : 'AddDirtyRect']: builtWide(
                    (/** @type {{ trap: number }} */ { trap })=>placeCode(at=>commandCode(at, trap,
                        { ...COMMANDS[dirty], slot: commandSlot(dirty) }, routineWidth))) }
                : {}),
        };
    };

    /** @type {import('./com.js').InterfaceDescriptor[]} */
    /**
     * Its description in a block of its own, for the guest's GetDesc: nothing changes it while
     * the surface lives.
     *
     * @param {any} surface @param {ReturnType<typeof createShadow>} shadow
     */
    const surfaceState = (surface, shadow)=>shadow.attachSurface(surface, at=>{
        /** @type {{ desc?: any }} */
        const held = {};
        if (surface.GetDesc(held) === D3D_OK && held.desc)
        {
            fields.writeStruct(at, D3DSURFACE_DESC9,
                { ...held.desc, MultiSampleType: 0, MultiSampleQuality: 0 });
        }
    });
    const surfaceInterfaces = [describeResource(IID_IDirect3DSurface9, IDIRECT3DSURFACE9_SLOTS, {
        ...resourceMethods(D3DRTYPE.SURFACE),
        /** @param {any} surface @param {number[]} args */
        GetDesc: (surface, [out])=>{
            /** @type {{ desc?: any }} */
            const held = {};
            const hr = surface.GetDesc(held);
            if (hr === D3D_OK && out !== 0 && held.desc)
            {
                fields.writeStruct(out, D3DSURFACE_DESC9,
                    { ...held.desc, MultiSampleType: 0, MultiSampleQuality: 0 });
            }
            return hr;
        },
        /** @param {any} surface @param {number[]} args */
        LockRect: (surface, [out, rect, flags])=>{
            const hr = noteLevel(surface, null, true,
                lockRectInto(fields, out, locked=>surface.LockRect(locked, readRect(rect),
                    flags), LOCKED_RECT));
            return touches === null ? hr : touches.after(hr, surface, readRect(rect), flags);
        },
        /** @param {any} surface */
        UnlockRect: surface=>{
            touches?.unlocked(surface);
            return noteLevel(surface, null, false, surface.UnlockRect());
        },
        /** @param {any} surface @param {number[]} args */
        GetDC: (surface, [out])=>{
            if (out === 0 || !gdi)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ dc?: number }} */
            const held = {};
            /** @param {number} hr */
            const answer = hr=>{
                if (hr === D3D_OK)
                {
                    guest.setPtr(out, held.dc ?? 0);
                    // Every level's lock is the host's while it is held.
                    shadowOf(owners.get(surface) ?? owners.get(surface.container))
                        ?.familyBusy(surface.container ?? surface, true);
                }
                return hr;
            };
            const hr = surface.GetDC(gdi, held);
            return hr instanceof Promise ? hr.then(answer) : answer(hr);
        },
        /** @param {any} surface @param {number[]} args */
        ReleaseDC: (surface, [dc])=>{
            const hr = gdi ? surface.ReleaseDC(dc >>> 0, gdi) : D3DERR_INVALIDCALL;
            if (hr === D3D_OK)
            {
                shadowOf(owners.get(surface) ?? owners.get(surface.container))
                    ?.familyBusy(surface.container ?? surface, false);
            }
            return hr;
        },

        /**
         * QueryInterface on what holds the surface: the texture a level
         * belongs to, the swap chain a back buffer belongs to, and the device
         * for a surface of its own (Wine's d3d9 test_surface_get_container and
         * test_refcount).
         *
         * @param {any} surface @param {number[]} args
         * @returns {number}
         */
        GetContainer: (surface, [riid, out])=>{
            if (riid === 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const id = readGuid(memory.guest, riid);
            const container = surface.container ?? null;
            if (container?.GetBackBuffer)
            {
                return queryAs(publisher, guest, container,
                    chainInterfacesOf(owners.get(surface)), id, out);
            }
            if (container)
            {
                return queryAs(publisher, guest, container, textureInterfacesFor(container), id,
                    out);
            }
            const device = owners.get(surface);
            if (!device)
            {
                return D3DERR_INVALIDCALL;
            }
            return queryAs(publisher, guest, device, deviceInterfacesOf(device), id, out);
        },
    }, { ...typeGuests(D3DRTYPE.SURFACE), ...guestsBut(levelGroup, allocate
        ? { GetDesc: builtWide((/** @type {{ trap: number }} */ { trap })=>
            placeCode(at=>getSurfaceDescCode(at, trap, routineWidth))),
        ...levelGuests('surface') }
        : {}) }, retire, surfaceState)];

    /**
     * The six every texture kind shares, over the resource eight.
     *
     * @param {any} texture
     */
    const baseTextureMethods = {
        /** @param {any} texture @param {number[]} args */
        SetLOD: (texture, [lod])=>texture.SetLOD(lod >>> 0),
        /** @param {any} texture */
        GetLOD: texture=>texture.GetLOD(),
        /** @param {any} texture */
        GetLevelCount: texture=>texture.levels ?? 1,
        /** @param {any} texture @param {number[]} args */
        SetAutoGenFilterType: (texture, [filter])=>texture.SetAutoGenFilterType(filter >>> 0),
        // Answers the filter rather than an HRESULT, and GenerateMipSubLevels
        // nothing at all.
        /** @param {any} texture */
        GetAutoGenFilterType: texture=>texture.GetAutoGenFilterType(),
        /** @param {any} texture */
        GenerateMipSubLevels: texture=>{
            texture.GenerateMipSubLevels();
            return 0;
        },
    };

    /**
     * A texture's level published, so the guest hands it out (GetSurfaceLevel)
     * and describes it (GetLevelDesc) from the texture's block from now on:
     * the pointer is the publisher's, not read back from the program's
     * variable, which another thread may have written meanwhile.
     *
     * @param {any} texture @param {number} level @param {any} surface
     */
    const publishLevel = (texture, level, surface)=>{
        const owner = owners.get(texture);
        shadowOf(owner)?.noteLevel(texture, level,
            publishOwned(surface, surfaceInterfaces, IID_IDirect3DSurface9, owner));
    };

    /**
     * A level's description is the description of its surface, which is also
     * the only way to reach one; the reference that reaching it took is given
     * straight back. A texture's level is published on the way, so the next
     * call is the guest's.
     *
     * @param {any} texture @param {number} level @param {number} out
     */
    const writeLevelDesc = (texture, level, out)=>{
        /** @type {{ surface?: any }} */
        const held = {};
        // Every face of a cube's level has one description: the first's.
        const hr = texture.cube
            ? texture.GetCubeMapSurface(0, level, held)
            : texture.GetSurfaceLevel(level, held);
        if (hr !== D3D_OK || !held.surface)
        {
            return hr;
        }
        if (!texture.cube)
        {
            publishLevel(texture, level, held.surface);
        }
        /** @type {{ desc?: any }} */
        const described = {};
        held.surface.GetDesc(described);
        held.surface.release();
        if (out !== 0 && described.desc)
        {
            fields.writeStruct(out, D3DSURFACE_DESC9,
                { ...described.desc, MultiSampleType: 0, MultiSampleQuality: 0 });
        }
        return D3D_OK;
    };

    const textureMethods = {
        ...resourceMethods(D3DRTYPE.TEXTURE),
        ...baseTextureMethods,
        /** @param {any} texture @param {number[]} args */
        GetLevelDesc: (texture, [level, out])=>writeLevelDesc(texture, level >>> 0, out),
        /** @param {any} texture @param {number[]} args */
        GetSurfaceLevel: (texture, [level, out])=>{
            // Refused before the level is taken: a reference taken for nowhere
            // to go would keep the texture alive after its last Release.
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = texture.GetSurfaceLevel(level >>> 0, held);
            if (hr === D3D_OK && held.surface && out !== 0)
            {
                const answer = handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, owners.get(texture));
                publishLevel(texture, level >>> 0, held.surface);
                return answer;
            }
            return hr;
        },
        /** @param {any} texture @param {number[]} args */
        LockRect: (texture, [level, out, rect, flags])=>noteLevel(texture, level >>> 0, true,
            lockRectInto(fields, out, locked=>texture.LockRect(level >>> 0, locked,
                readRect(rect), flags), LOCKED_RECT)),
        /** @param {any} texture @param {number[]} args */
        UnlockRect: (texture, [level])=>noteLevel(texture, level >>> 0, false,
            texture.UnlockRect(level >>> 0)),
        /** @param {any} texture @param {number[]} args */
        AddDirtyRect: (texture, [rect])=>texture.AddDirtyRect(readRect(rect)),
    };
    // A cube map's own methods name a face before the level.
    const cubeTextureMethods = {
        ...resourceMethods(D3DRTYPE.CUBETEXTURE),
        ...baseTextureMethods,
        GetLevelDesc: textureMethods.GetLevelDesc,
        /** @param {any} texture @param {number[]} args */
        GetCubeMapSurface: (texture, [face, level, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = texture.GetCubeMapSurface(face >>> 0, level >>> 0, held);
            if (hr === D3D_OK && held.surface && out !== 0)
            {
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, owners.get(texture));
            }
            return hr;
        },
        /** @param {any} texture @param {number[]} args */
        LockRect: (texture, [face, level, out, rect, flags])=>noteFace(texture, face, level, true,
            lockRectInto(fields, out, locked=>texture.LockCubeRect(face >>> 0, level >>> 0,
                locked, readRect(rect), flags >>> 0), LOCKED_RECT)),
        /** @param {any} texture @param {number[]} args */
        UnlockRect: (texture, [face, level])=>noteFace(texture, face, level, false,
            texture.UnlockCubeRect(face >>> 0, level >>> 0)),
        /** @param {any} texture @param {number[]} args */
        AddDirtyRect: (texture, [face, rect])=>texture.AddDirtyRect(readRect(rect), face >>> 0),
    };

    /**
     * A flat texture's format and pool, for the guest to answer for its updates; undefined for
     * one whose updates are the host's: a cube, a volume, one that makes its own levels.
     *
     * @param {any} texture
     */
    const sendsOf = texture=>(texture.cube || texture.volume || texture.autoGen
        || texture.format === undefined ? undefined
        : { format: texture.format, pool: texture.pool }); // cold: once a texture
    /**
     * Its block, where the guest finds the levels and what its locks of them need.
     *
     * @param {any} texture @param {ReturnType<typeof createShadow>} shadow
     */
    const textureState = (texture, shadow)=>shadow.attachTexture(texture,
        publisher.countCell(texture), texture.extent ?? undefined, sendsOf(texture));
    /**
     * A texture kind's own interface, and the two it derives from over the
     * same methods: their slots are the front of its own.
     *
     * @param {string} id @param {readonly [string, number, string][]} slots @param {any} methods
     */
    const textureFamily = (id, slots, methods, guests = {})=>[
        describeResource(id, slots, methods, guests, retire, textureState),
        { ...describeResource(IID_IDirect3DBaseTexture9, IDIRECT3DBASETEXTURE9_SLOTS, methods),
            sharedWith: id },
        { ...describeResource(IID_IDirect3DResource9, IDIRECT3DRESOURCE9_SLOTS, methods),
            sharedWith: id },
    ];
    const textureInterfaces = textureFamily(IID_IDirect3DTexture9, IDIRECT3DTEXTURE9_SLOTS,
        textureMethods, { ...typeGuests(D3DRTYPE.TEXTURE), ...countGuests,
            ...guestsBut(levelGroup, allocate
                ? { GetSurfaceLevel: builtWide((/** @type {{ trap: number }} */ { trap })=>
                    placeCode(at=>getSurfaceLevelCode(at, trap, routineWidth))),
                GetLevelDesc: builtWide((/** @type {{ trap: number }} */ { trap })=>
                    placeCode(at=>getLevelDescCode(at, trap, routineWidth))),
                ...levelGuests('texture') }
                : {}) });
    const cubeTextureInterfaces = textureFamily(IID_IDirect3DCubeTexture9,
        IDIRECT3DCUBETEXTURE9_SLOTS, cubeTextureMethods,
        { ...typeGuests(D3DRTYPE.CUBETEXTURE), ...countGuests,
            ...guestsBut(levelGroup, allocate ? levelGuests('cube') : {}) });

    /**
     * A box as the guest passed it, or null for none -- the whole volume.
     *
     * @param {number} pointer
     */
    const readBox = pointer=>{
        if (pointer === 0)
        {
            return null;
        }
        const box = fields.readStruct(pointer, D3DBOX);
        return {
            left: box.Left, top: box.Top, right: box.Right, bottom: box.Bottom,
            front: box.Front, back: box.Back,
        };
    };
    /**
     * A lock of a volume: the two pitches and the address on success, and on
     * a refusal a null address -- the pointer a program would otherwise write
     * through (Wine's d3d9 test_volume_locking).
     *
     * @param {number} out @param {(locked: any) => number} lock
     */
    const lockBox = (out, lock)=>{
        /** @type {any} */
        const locked = {};
        const hr = lock(locked);
        if (out === 0)
        {
            return hr;
        }
        if (hr === D3D_OK)
        {
            fields.writeStruct(out, LOCKED_BOX, locked);
        }
        else
        {
            guest.setPtr(out + LOCKED_BOX.pBits, 0);
        }
        return hr;
    };
    /** @param {any} volume @param {number} out */
    const writeVolumeDesc = (volume, out)=>{
        /** @type {{ desc?: any }} */
        const described = {};
        volume.GetDesc(described);
        if (out !== 0 && described.desc)
        {
            fields.writeStruct(out, D3DVOLUME_DESC9, described.desc);
        }
        return D3D_OK;
    };

    // A volume texture's level is not a resource (Wine's d3d9
    // test_volume_resource): it answers for itself and IUnknown alone, and
    // names its texture as its container (test_volume_get_container).
    /** @type {import('./com.js').InterfaceDescriptor[]} */
    const volumeInterfaces = [describeResource(IID_IDirect3DVolume9, IDIRECT3DVOLUME9_SLOTS, {
        ...privateData.methods,
        /** @param {any} volume @param {number[]} args */
        GetDevice: (volume, args)=>getDevice(volume.container, args),
        /** @param {any} volume @param {number[]} args @returns {number} */
        GetContainer: (volume, [riid, out])=>{
            if (riid === 0 || out === 0 || !volume.container)
            {
                return D3DERR_INVALIDCALL;
            }
            return queryAs(publisher, guest, volume.container, volumeTextureInterfaces,
                readGuid(memory.guest, riid), out);
        },
        /** @param {any} volume @param {number[]} args */
        GetDesc: (volume, [out])=>writeVolumeDesc(volume, out),
        /** @param {any} volume @param {number[]} args */
        LockBox: (volume, [out, box, flags])=>lockBox(out,
            locked=>volume.LockBox(locked, readBox(box), flags)),
        /** @param {any} volume */
        UnlockBox: volume=>volume.UnlockBox(),
    }, {}, retire)];

    const volumeTextureMethods = {
        ...resourceMethods(D3DRTYPE.VOLUMETEXTURE),
        ...baseTextureMethods,
        /** @param {any} texture @param {number[]} args */
        GetLevelDesc: (texture, [level, out])=>{
            /** @type {{ volume?: any }} */
            const held = {};
            const hr = texture.GetVolumeLevel(level >>> 0, held);
            if (hr !== D3D_OK || !held.volume)
            {
                return hr;
            }
            held.volume.release();
            return writeVolumeDesc(held.volume, out);
        },
        /** @param {any} texture @param {number[]} args @returns {number} */
        GetVolumeLevel: (texture, [level, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ volume?: any }} */
            const held = {};
            const hr = texture.GetVolumeLevel(level >>> 0, held);
            if (hr !== D3D_OK || !held.volume || out === 0)
            {
                return hr;
            }
            return handBack(held.volume, volumeInterfaces, IID_IDirect3DVolume9, out,
                E_OUTOFMEMORY, owners.get(texture));
        },
        /** @param {any} texture @param {number[]} args */
        LockBox: (texture, [level, out, box, flags])=>noteLevel(texture, level >>> 0, true,
            lockBox(out, locked=>texture.LockBox(level >>> 0, locked, readBox(box),
                flags >>> 0))),
        /** @param {any} texture @param {number[]} args */
        UnlockBox: (texture, [level])=>noteLevel(texture, level >>> 0, false,
            texture.UnlockBox(level >>> 0)),
        /** @param {any} texture @param {number[]} args */
        AddDirtyBox: (texture, [box])=>texture.AddDirtyBox(readBox(box)),
    };
    /** @type {import('./com.js').InterfaceDescriptor[]} */
    const volumeTextureInterfaces = textureFamily(IID_IDirect3DVolumeTexture9,
        IDIRECT3DVOLUMETEXTURE9_SLOTS, volumeTextureMethods,
        { ...typeGuests(D3DRTYPE.VOLUMETEXTURE), ...countGuests,
            ...guestsBut(levelGroup, allocate ? levelGuests('texture', true) : {}) });

    /**
     * A buffer hands back an address in the guest's own memory, so locking is
     * one out-parameter and nothing else: the program writes there itself, and
     * the unlock is what tells this engine to look.
     *
     * Both usually run in the guest, as Direct3D 8's do (`shadow.js`); the
     * host's path is the one the guest routine leaves for it -- a lock already
     * held, a read-only lock, a full ring -- and it settles what the guest did
     * to the buffer first, then tells the block what it did, so the two paths
     * see one lock.
     */
    const bufferMethods = {
        /** @param {any} buffer @param {number[]} args */
        Lock: (buffer, [offset, size, out, flags])=>{
            const shadow = shadowOf(owners.get(buffer));
            shadow?.settleBuffer(buffer);
            /** @type {{ pBits?: number }} */
            const locked = {};
            const hr = buffer.Lock(offset >>> 0, size >>> 0, locked, flags >>> 0);
            if (hr === D3D_OK)
            {
                shadow?.noteLocked(buffer, true);
            }
            if (out !== 0)
            {
                // Cleared on a refusal: a program that reads the pointer
                // rather than the result writes through whatever was there.
                guest.setPtr(out, hr === D3D_OK ? locked.pBits ?? 0 : 0);
            }
            return hr;
        },
        /** @param {any} buffer */
        Unlock: (/** @type {any} */ buffer)=>{
            const shadow = shadowOf(owners.get(buffer));
            shadow?.settleBuffer(buffer);
            const hr = buffer.Unlock();
            if (hr === D3D_OK)
            {
                // Still locked while an outer lock is held: they nest.
                shadow?.noteLocked(buffer, buffer.lockCount > 0);
            }
            return hr;
        },
    };
    /** @type {Record<string, (builder: { trap: number }) => number>} */
    const bufferGuests = { ...describedGuests, ...guestsBut('locks', allocate
        ? {
            // `moves` kept as a trap: a DISCARD under draws comes to the host
            // instead of moving the buffer onto a spare storage in the guest.
            Lock: builtWide(({ trap })=>placeCode(at=>(traps.has('moves')
                ? lockCode(at, trap, undefined, undefined, routineWidth)
                : lockCode(at, trap, commandSlot('Buffer.Rename'), moveCopy(), routineWidth)))),
            Unlock: builtWide(({ trap })=>placeCode(at=>unlockCode(at, trap, routineWidth))),
        }
        : {}) };
    /** Its block, which its locks in the guest are kept in, with its description.
     * @param {any} buffer @param {ReturnType<typeof createShadow>} shadow */
        // cold: once a buffer.
    const bufferState = (buffer, shadow)=>shadow.attachBuffer(buffer, at=>{
        /** @type {{ desc?: any }} */
        const held = {};
        buffer.GetDesc(held);
        fields.writeStruct(at, D3DVERTEXBUFFER_DESC9, held.desc);
    });

    const vertexBufferInterfaces = [
        describeResource(IID_IDirect3DVertexBuffer9, IDIRECT3DVERTEXBUFFER9_SLOTS, {
            ...resourceMethods(D3DRTYPE.VERTEXBUFFER),
            ...bufferMethods,
            /** @param {any} buffer @param {number[]} args */
            GetDesc: (buffer, [out])=>{
                /** @type {{ desc?: any }} */
                const held = {};
                const hr = buffer.GetDesc(held);
                if (hr === D3D_OK && out !== 0 && held.desc)
                {
                    fields.writeStruct(out, D3DVERTEXBUFFER_DESC9, held.desc);
                }
                return hr;
            },
        }, { ...typeGuests(D3DRTYPE.VERTEXBUFFER), ...bufferGuests }, retire, bufferState),
    ];
    const indexBufferInterfaces = [
        describeResource(IID_IDirect3DIndexBuffer9, IDIRECT3DINDEXBUFFER9_SLOTS, {
            ...resourceMethods(D3DRTYPE.INDEXBUFFER),
            ...bufferMethods,
            /** @param {any} buffer @param {number[]} args */
            GetDesc: (buffer, [out])=>{
                /** @type {{ desc?: any }} */
                const held = {};
                const hr = buffer.GetDesc(held);
                if (hr === D3D_OK && out !== 0 && held.desc)
                {
                    fields.writeStruct(out, D3DINDEXBUFFER_DESC9, held.desc);
                }
                return hr;
            },
        }, { ...typeGuests(D3DRTYPE.INDEXBUFFER), ...bufferGuests }, retire, bufferState),
    ];

    const declarationInterfaces = [
        { ...describe(IID_IDirect3DVertexDeclaration9, IDIRECT3DVERTEXDECLARATION9_SLOTS, {
            GetDevice: getDevice,
            /**
             * The count pointer is required; the element pointer is optional,
             * and when given it takes every element, whatever count was there.
             *
             * @param {any} declaration @param {number[]} args
             */
            GetDeclaration: (declaration, [elements, count])=>{
                if (count === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                /** @type {{ elements?: any[], count?: number }} */
                const held = {};
                const hr = declaration.GetDeclaration(held, elements !== 0);
                fields.writeU32(count, held.count ?? 0);
                if (hr === D3D_OK && held.elements)
                {
                    writeElements(elements, held.elements);
                }
                return hr;
            },
        }, deviceGuest(), retire), settles, maker: deviceOf },
    ];

    const shaderMethods = {
        GetDevice: getDevice,
        /**
         * The size pointer is required; the buffer is optional and, when
         * given, its size is what the caller wrote there.
         *
         * @param {any} shader @param {number[]} args
         */
        GetFunction: (shader, [data, size])=>{
            if (size === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ bytes?: number, tokens?: Uint32Array }} */
            const held = {};
            const hr = shader.GetFunction(held,
                data === 0 ? null : fields.readU32(size));
            fields.writeU32(size, held.bytes ?? 0);
            if (hr === D3D_OK && held.tokens)
            {
                fields.writeDwords(data, held.tokens);
            }
            return hr;
        },
    };
    const guardedShaders = new WeakSet();
    const vertexShaderInterfaces = [
        { ...describe(IID_IDirect3DVertexShader9, IDIRECT3DSHADER9_SLOTS, shaderMethods,
            deviceGuest(), shader=>{
                if (guardedShaders.delete(shader))
                {
                    shadowOf(owners.get(shader))?.guardDraws(false);
                }
                retire(shader);
            }), settles, maker: deviceOf },
    ];
    const pixelShaderInterfaces = [
        { ...describe(IID_IDirect3DPixelShader9, IDIRECT3DSHADER9_SLOTS, shaderMethods,
            deviceGuest(), retire), settles, maker: deviceOf },
    ];

    /**
     * What a state block's apply changed of what the device's block mirrors:
     * what the state block holds, and nothing else.
     *
     * @param {any} record
     */
    const touchedBy = record=>({
        renderStates: record.renderStates.keys(),
        transforms: record.transforms.keys(),
        stageStates: record.stageStates.keys(),
        viewport: Boolean(record.viewport),
        scissor: Boolean(record.scissor),
        samplerStates: record.samplerStates.keys(),
    });
    /** The state blocks this seam handed out, which a run of records may name. */
    const stateBlocks = new WeakSet();
    /**
     * Whether a block holds what a draw's checks read (`FLAG_DRAW_STALE`):
     * which states a block holds is fixed when it is made.
     *
     * @param {any} record
     */
    const touchesDraws = record=>record.vertexDeclaration !== undefined
        || record.indices !== undefined || record.streams.size > 0;
    /** @param {string} name @param {boolean} [staleDraws] */
    const stateBlockGuest = (name, staleDraws = false)=>builtWide(
        (/** @type {{ trap: number }} */ { trap })=>placeCode(at=>commandCode(at, trap,
            { ...COMMANDS[`StateBlock.${name}`], slot: commandSlot(`StateBlock.${name}`),
                staleDraws }, routineWidth)));
    /** @param {boolean} staleDraws */
    const stateBlockDescriptors = staleDraws=>[
        describeResource(IID_IDirect3DStateBlock9, IDIRECT3DSTATEBLOCK9_SLOTS, {
            GetDevice: getDevice,
            // A block reads and writes the device's state, which the guest
            // may have set since the device last looked.
            /** @param {any} block */
            Capture: block=>{
                shadowOf(owners.get(block))?.sync('StateBlock.Capture');
                return block.Capture();
            },
            /** @param {any} block */
            Apply: block=>{
                const shadow = shadowOf(owners.get(block));
                shadow?.sync('StateBlock.Apply');
                const hr = block.Apply();
                // What the block holds is all it changed, and the getters in
                // the guest read only these of it; what it bound, they and the draws do.
                shadow?.remirror(touchedBy(block.record));
                shadow?.settled();
                return hr;
            },
        }, allocate
            ? { Capture: stateBlockGuest('Capture'), Apply: stateBlockGuest('Apply', staleDraws) }
            : {}, undefined, (_, shadow)=>shadow.address()),
    ];
    // Two tables, one for each kind of block: the Apply each runs in the guest
    // differs in whether the draws after it wait for the host.
    const stateBlockInterfaces = stateBlockDescriptors(false);
    const drawingStateBlockInterfaces = stateBlockDescriptors(true);

    /**
     * A state block, handed out as its interface.
     *
     * @param {any} block @param {any} device @param {number} out
     */
    const handBackStateBlock = (block, device, out)=>{
        stateBlocks.add(block);
        return handBack(block, touchesDraws(block.record) ? drawingStateBlockInterfaces
            : stateBlockInterfaces, IID_IDirect3DStateBlock9, out, E_OUTOFMEMORY, device);
    };

    /**
     * The blocks of the queries that have one (`QUERY`), by query.
     *
     * @type {WeakMap<object, number>}
     */
    const queryBlocks = new WeakMap();
    /**
     * An occlusion query's count as its block tells the guest's GetData
     * (`QUERY.STATE`): 0 the host's, 1 asked for -- so many polls answered
     * in the guest before one comes here again -- 2 back with `count`.
     *
     * @param {any} query @param {number} state @param {number} [count]
     */
    const countState = (query, state, count = 0)=>{
        const block = queryBlocks.get(query);
        if (block)
        {
            // The measurement's number stays; only what the guest answers moves.
            const measured = fields.readU32(block + QUERY.STATE) & ~COUNT_STATE.MASK;
            fields.writeU32(block + QUERY.COUNT, count >>> 0);
            fields.writeU32(block + QUERY.BUDGET, state === 1 ? POLLS_BETWEEN : 0);
            fields.writeU32(block + QUERY.STATE, (measured | state) >>> 0);
        }
    };

    /**
     * A new measurement whose count the played side writes into the query's
     * block itself (`countInto`), numbered so that a count it writes late for
     * an earlier one never lands on this. True when it is so.
     *
     * @param {any} query
     */
    const countWritten = query=>{
        const block = queryBlocks.get(query);
        if (!block || query.countsInGuest !== true || typeof query.countInto !== 'function')
        {
            return false;
        }
        const measurement = ((fields.readU32(block + QUERY.STATE) >>> COUNT_STATE.SHIFT) + 1)
            & 0x1fffffff;
        fields.writeU32(block + QUERY.BUDGET, 0);
        fields.writeU32(block + QUERY.STATE,
            ((measurement << COUNT_STATE.SHIFT) | COUNT_STATE.WRITTEN) >>> 0);
        query.countInto(block, measurement);
        return true;
    };

    const queryInterfaces = [describeResource(IID_IDirect3DQuery9, IDIRECT3DQUERY9_SLOTS, {
        GetDevice: getDevice,
        /** @param {any} query */
        GetType: query=>query.GetType(),
        /** @param {any} query */
        GetDataSize: query=>query.GetDataSize(),
        /** @param {any} query @param {number[]} args */
        Issue: (query, [flags])=>{
            // A new measurement: its count is written into the guest by the
            // side that draws, where it can be; the host's to ask for otherwise.
            if (query.type !== D3DQUERYTYPE_OCCLUSION || (flags & D3DISSUE_BEGIN) !== 0
                || !countWritten(query))
            {
                countState(query, 0);
            }
            return query.Issue(flags >>> 0);
        },
        // A count is written in as many of its four bytes as the caller has
        // room for, and the caller of a flush waits while it comes back.
        /** @param {any} query @param {number[]} args */
        GetData: (query, [data, size, flags])=>{
            /** @type {{ value?: number }} */
            const held = {};
            /** @param {number} hr */
            const write = hr=>{
                if (hr === D3D_OK && data !== 0 && held.value !== undefined)
                {
                    // An occlusion count is 64 bits where the caller has room
                    // for them, past four billion saturated in its low word
                    // (Wine's test_occlusion_query accepts either).
                    const wide = query.type === D3DQUERYTYPE_OCCLUSION ? 8 : 4;
                    const bytes = new Uint8Array(new Uint32Array([
                        Math.min(held.value, 0xffffffff) >>> 0, 0]).buffer);
                    memory.writeMemory(data, bytes.subarray(0, Math.min(wide,
                        size >>> 0)));
                }
                return hr;
            };
            const block = queryBlocks.get(query);
            const word = block ? fields.readU32(block + QUERY.STATE) : 0;
            const hr = query.GetData(data === 0 ? null : held, size >>> 0, flags >>> 0);
            // A count the played side writes into the block, its draws sent on
            // by this flush: the guest answers every poll until it lands. Moved
            // only from the state read, so a count that landed meanwhile stays.
            if (block && hr === S_FALSE && (word & COUNT_STATE.MASK) === COUNT_STATE.WRITTEN)
            {
                const flushed = ((word & ~COUNT_STATE.MASK) | COUNT_STATE.FLUSHED) >>> 0;
                if (typeof memory.compareExchangeU32 === 'function')
                {
                    memory.compareExchangeU32(block + QUERY.STATE, word, flushed);
                }
                else
                {
                    fields.writeU32(block + QUERY.STATE, flushed);
                }
                return write(hr);
            }
            // An occlusion count asked for, whose answer will be told as it
            // comes (`whenCounted`): the guest answers the polls till then.
            if (hr === S_FALSE && query.type === D3DQUERYTYPE_OCCLUSION && query.countsLater)
            {
                query.whenCounted ??= (/** @type {number | null} */ count)=>(count === null
                    ? countState(query, 0) : countState(query, 2, count));
                countState(query, 1);
            }
            return hr instanceof Promise ? hr.then(write) : write(hr);
        },
    }, guestsBut('queries', allocate
        ? Object.fromEntries(['GetType', 'GetDataSize', 'Issue', 'GetData'].map(name=>[name,
            builtWide((/** @type {{ trap: number }} */ { trap })=>placeCode(at=>compiledAt(
                IN_GUEST[/** @type {keyof typeof IN_GUEST} */ (`Query${name}`)].at(bits), at,
                trap)))]))
        : {}), query=>{
        // A count that comes for it later finds no block: that is another query's by then.
        queryBlocks.delete(query);
        retire(query);
    }, (query, shadow)=>{
        const block = shadow.attachQuery(query);
        queryBlocks.set(query, block);
        return block;
    })];

    /** @param {number} address @param {{ mode: (words: readonly number[] | null) => void } | null}
     *     [shadow]  the device's asked: it answers in the guest from then on */
    const writeDisplayMode = (address, shadow = null)=>{
        // The rate the enumerated modes carry: a program that lists the
        // rates of a size and picks the current one finds it among them.
        const mode = displayMode.read(shadow);
        for (let at = 0; at < 4; at++)
        {
            guest.set32(address + at * 4, mode[at]);
        }
    };

    /** @param {number} address */
    const writeRasterStatus = address=>{
        fields.writeStruct(address, D3DRASTER_STATUS, rasterStatus(raster));
    };

    /**
     * A target or depth-stencil asked for with samples is made with one, and
     * said (decision A85).
     *
     * @param {number} samples  D3DMULTISAMPLE_TYPE.
     * @returns {undefined}
     */
    const singleSampled = samples=>{
        if ((samples >>> 0) !== 0)
        {
            divergence?.('Direct3D 9', 'a multisampled target or depth-stencil is made with one'
                + ' sample a pixel');
        }
        return undefined;
    };

    /**
     * A present of part of the back buffer, or into part of the window, shows
     * the whole of it: said. The dirty region is a hint, and is not.
     *
     * @param {number} sourceRect @param {number} destinationRect
     */
    const presentRects = (sourceRect, destinationRect)=>{
        if (sourceRect !== 0 || destinationRect !== 0)
        {
            divergence?.('Direct3D 9', 'Present with a source or destination rectangle shows'
                + ' the whole back buffer in the whole window');
        }
    };

    const swapChainMethods = {
        // The window, the override or the chain's own, decides whether the
        // display shows the picture.
        /** @param {any} chain @param {number[]} args */
        Present: (chain, [sourceRect, destinationRect, window])=>{
            presentRects(sourceRect, destinationRect);
            const shown = shows(owners.get(chain),
                (window >>> 0) || chainWindows.get(chain) || deviceWindow, chain);
            if (shown)
            {
                showScreen(chainOwners.get(chain));
            }
            return pacedPresent(chain.Present(shown), chainOwners.get(chain));
        },
        // The caller waits while the picture comes back from the GPU.
        /** @param {any} chain @param {number[]} args */
        GetFrontBufferData: (chain, [destination])=>
            chain.GetFrontBufferData(publisher.objectAt(destination)),
        /** @param {any} chain @param {number[]} args */
        GetBackBuffer: (chain, [index, type, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = chain.GetBackBuffer(index >>> 0, type >>> 0, held);
            if (hr === D3D_OK && held.surface)
            {
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, owners.get(chain));
            }
            return hr;
        },
        /** @param {any} chain @param {number[]} args */
        GetRasterStatus: (chain, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeRasterStatus(out);
            return D3D_OK;
        },
        /** @param {any} chain @param {number[]} args */
        GetDisplayMode: (chain, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeDisplayMode(out);
            return D3D_OK;
        },
        GetDevice: getDevice,
        /** @param {any} chain @param {number[]} args */
        GetPresentParameters: (chain, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ parameters?: any }} */
            const held = {};
            const hr = chain.GetPresentParameters(held);
            if (hr === D3D_OK && held.parameters)
            {
                writeAllPresentParameters(out, held.parameters);
            }
            return hr;
        },
    };

    /** @type {import('./com.js').InterfaceDescriptor[]} */
    const swapChainInterfaces = [
        describeResource(IID_IDirect3DSwapChain9, IDIRECT3DSWAPCHAIN9_SLOTS, swapChainMethods),
    ];

    /**
     * D3DDISPLAYMODEEX, into a structure whose Size the caller set: anything
     * else is refused (Wine's d3d9ex.c test_get_adapter_displaymode_ex). The
     * display's scan lines are progressive and it is not rotated.
     *
     * @param {number} address @param {number} rotation  Where the rotation goes, or 0.
     */
    const writeDisplayModeEx = (address, rotation)=>{
        if (address === 0
            || fields.readU32(address) !== D3DDISPLAYMODEEX.SIZE)
        {
            return D3DERR_INVALIDCALL;
        }
        const display = screen();
        fields.writeStruct(address, D3DDISPLAYMODEEX, {
            Width: display.width,
            Height: display.height,
            RefreshRate: modeRefresh(),
            Format: D3DFMT.X8R8G8B8,
            ScanLineOrdering: D3DSCANLINEORDERING_PROGRESSIVE,
        });
        if (rotation !== 0)
        {
            fields.writeU32(rotation, D3DDISPLAYROTATION_IDENTITY);
        }
        return D3D_OK;
    };

    /**
     * A chain of a device made through IDirect3D9Ex, which answers
     * IDirect3DSwapChain9Ex as well (Wine's d3d9ex.c test_qi_ex_to_base).
     *
     * @type {import('./com.js').InterfaceDescriptor[]}
     */
    const exSwapChainInterfaces = [
        describeResource(IID_IDirect3DSwapChain9Ex,
            [...IDIRECT3DSWAPCHAIN9_SLOTS, ...IDIRECT3DSWAPCHAIN9EX_SLOTS], {
                ...swapChainMethods,
                /** @param {any} chain @param {number[]} args */
                GetLastPresentCount: (chain, [out])=>{
                    if (out === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    fields.writeU32(out, chain.presentCount ?? 0);
                    return D3D_OK;
                },
                // The statistics are the display's refreshes, which nothing
                // here sees: a FLIPEX chain is refused them as any other is.
                GetPresentStats: ()=>D3DERR_INVALIDCALL,
                /** @param {any} chain @param {number[]} args */
                GetDisplayModeEx: (chain, [mode, rotation])=>writeDisplayModeEx(mode, rotation),
            }),
        ...frontOf(swapChainInterfaces, IID_IDirect3DSwapChain9, IID_IDirect3DSwapChain9Ex),
    ];

    /**
     * The interfaces a device's chain answers.
     *
     * @param {any} device
     */
    const chainInterfacesOf = device=>(device?.extended
        ? exSwapChainInterfaces
        : swapChainInterfaces);

    /**
     * A shared handle asked of a device made through the plain interface,
     * which has no sharing at all: E_NOTIMPL, before anything else is looked
     * at (Wine's test_shared_handle; Windows 7 answers D3DERR_INVALIDCALL).
     *
     * @param {any} device @param {number} shared
     */
    const plainShareRefused = (device, shared)=>shared !== 0 && device?.extended !== true;

    /** A create's shared-handle pointer null, and the resource its device's alone. */
    const ALONE = { refused: false, memory: 0, key: 0, share: false };
    const REFUSED = { ...ALONE, refused: true };

    /**
     * What a create's shared-handle pointer asks of an extended device. In the system-memory
     * pool it holds the address of memory of the program's own to keep the resource in; in the
     * default pool zero, for a resource made shared whose handle is written there, or the handle
     * of one there is, to be opened.
     *
     * @param {number} shared @param {number} pool
     * @param {{ memory?: boolean, opens?: boolean }} [takes]  a kind kept in the program's
     *     memory, and one another device's is opened as
     */
    const askedOf = (shared, pool, { memory: kept = false, opens = false } = {})=>{
        if (shared === 0)
        {
            return ALONE;
        }
        const held = fields.readU32(shared) >>> 0;
        if ((pool >>> 0) === D3DPOOL.SYSTEMMEM)
        {
            return kept ? { ...ALONE, memory: held } : REFUSED;
        }
        if ((pool >>> 0) !== D3DPOOL.DEFAULT)
        {
            return REFUSED;
        }
        if (held !== 0 && !opens)
        {
            divergence?.('Direct3D 9', 'a shared handle is opened as a texture of two dimensions'
                + ' or a render target alone: refused');
            return REFUSED;
        }
        return { ...ALONE, key: held, share: held === 0 };
    };

    /**
     * The handle of a resource its create asked to be shared, written where it asked.
     *
     * @param {any} device @param {ReturnType<typeof askedOf>} asked @param {number} shared
     * @param {any} resource @param {number[]} described  its size and format, of one that opens
     */
    const handleGiven = (device, asked, shared, resource, ...described)=>{
        if (asked.share)
        {
            guest.setPtr(shared, device.ShareResource(resource, ...described));
        }
    };

    /** How wide each index a draw reads is. */
    const indexWidth = (/** @type {number} */ format)=>(format >>> 0) === D3DFMT_INDEX.INDEX32
        ? 4
        : 2;

    /**
     * The six constant setters and their readers, which differ only in the
     * method they reach and how the values are read or written: floats and
     * integers four to a register, booleans one.
     *
     * @param {string} method
     * @param {(pointer: number, count: number) => ArrayLike<number>} read
     * @param {number} width
     */
    const constantSetter = (method, read, width)=>
        (/** @type {any} */ device, /** @type {number[]} */ [start, data, count])=>(
            data === 0
                ? D3DERR_INVALIDCALL
                : device[method](start >>> 0, read(data, (count >>> 0) * width), count >>> 0));

    /**
     * @param {string} method
     * @param {(address: number, values: ArrayLike<number>) => void} write
     */
    const constantGetter = (method, write)=>
        (/** @type {any} */ device, /** @type {number[]} */ [start, data, count])=>{
            if (data === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ values?: ArrayLike<number> }} */
            const held = {};
            const hr = device[method](start >>> 0, count >>> 0, held);
            if (hr === D3D_OK && held.values)
            {
                write(data, held.values);
            }
            return hr;
        };

    /**
     * The device's slots. Written out rather than generated because each one
     * differs in which arguments are pointers.
     */
    const deviceMethods = {
        /** @param {any} device */
        TestCooperativeLevel: (/** @type {any} */ device)=>device.TestCooperativeLevel(),
        /** @param {any} device */
        GetAvailableTextureMem: (/** @type {any} */ device)=>device.GetAvailableTextureMem(),
        /** @param {any} device */
        EvictManagedResources: (/** @type {any} */ device)=>device.EvictManagedResources(),

        /** @param {any} device @param {number[]} args */
        GetDirect3D: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ direct3D?: any }} */
            const held = {};
            const hr = device.GetDirect3D(held);
            if (hr === D3D_OK && held.direct3D)
            {
                // The object that made the device, as it was made: one made by
                // Direct3DCreate9Ex is handed back as its IDirect3D9Ex, whose
                // table begins with IDirect3D9's, as Windows hands it back.
                const pointer = exRoots.has(held.direct3D)
                    ? publisher.publish(held.direct3D, rootExInterfaces, IID_IDirect3D9Ex)
                    : publisher.publish(held.direct3D, rootInterfaces, IID_IDirect3D9);
                publisher.hands(held.direct3D, pointer);
                guest.setPtr(out, pointer);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetDeviceCaps: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ parameters?: any }} */
            const held = {};
            device.GetCreationParameters(held);
            writeCaps(out, device.caps, {
                deviceType: held.parameters?.DeviceType,
                adapterOrdinal: held.parameters?.AdapterOrdinal,
            });
            return D3D_OK;
        },

        /** @param {any} device @param {number[]} args */
        GetDisplayMode: (device, [chain, out])=>{
            if ((chain >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeDisplayMode(out, shadowOf(device));
            return D3D_OK;
        },

        /** @param {any} device @param {number[]} args */
        GetCreationParameters: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ parameters?: any }} */
            const held = {};
            const hr = device.GetCreationParameters(held);
            if (hr === D3D_OK && held.parameters)
            {
                fields.writeStruct(out, CREATION_PARAMETERS, held.parameters);
            }
            return hr;
        },

        // Nothing composites a bitmap over the presented frame; the cursor is
        // handed to whoever shows the frame. Without such a taker the call is
        // refused, which is the one answer that says so.
        /** @param {any} device @param {number[]} args */
        SetCursorProperties: (device, [x, y, surface])=>{
            if (!cursor)
            {
                return D3DERR_INVALIDCALL;
            }
            const bitmap = publisher.objectAt(surface);
            // No larger than the display it is shown on (Wine's test_cursor).
            /** @type {{ desc?: any }} */
            const shape = {};
            if (bitmap?.GetDesc?.(shape) === D3D_OK && shape.desc
                && (shape.desc.Width > screen().width || shape.desc.Height > screen().height))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = device.SetCursorProperties(x >>> 0, y >>> 0, bitmap);
            if (hr === D3D_OK)
            {
                tellCursor(device);
            }
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetCursorPosition: (device, [x, y])=>cursorMoved(device, x | 0, y | 0, cursorAt,
            placeCursor),
        /** @param {any} device @param {number[]} args */
        ShowCursor: (device, [show])=>{
            const was = device.ShowCursor((show >>> 0) !== 0);
            if (cursor)
            {
                tellCursor(device);
            }
            return was ? 1 : 0;
        },

        /** @param {any} device @param {number[]} args */
        CreateAdditionalSwapChain: (device, [parameters, out])=>{
            if (parameters === 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            // A chain naming no window presents into the device's, measured
            // for a size asked for as zero, and says so when asked for its
            // parameters; what is written back leaves the window as it was.
            const wanted = readPresentParameters(parameters, deviceWindow);
            const window = (wanted.hDeviceWindow >>> 0) || deviceWindow;
            /** @type {{ swapChain?: any }} */
            const held = {};
            const hr = device.CreateAdditionalSwapChain({ ...wanted, hDeviceWindow: window },
                held);
            if (hr !== D3D_OK || !held.swapChain)
            {
                guest.setPtr(out, 0);
                return hr;
            }
            writePresentParameters(parameters, wanted);
            chainWindows.set(held.swapChain, window);
            return handBack(held.swapChain, chainInterfacesOf(device), IID_IDirect3DSwapChain9,
                out, D3DERR_OUTOFVIDEOMEMORY, device);
        },

        /** @param {any} device @param {number[]} args */
        GetSwapChain: (device, [index, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ swapChain?: any }} */
            const held = {};
            const hr = device.GetSwapChain(index >>> 0, held);
            if (hr === D3D_OK && held.swapChain)
            {
                chainOwners.set(held.swapChain, device);
                return handBack(held.swapChain, chainInterfacesOf(device), IID_IDirect3DSwapChain9,
                    out, E_OUTOFMEMORY, device);
            }
            guest.setPtr(out, 0);
            return hr;
        },
        /** @param {any} device */
        GetNumberOfSwapChains: (/** @type {any} */ device)=>device.GetNumberOfSwapChains(),

        /** @param {any} device @param {number[]} args */
        Reset: (device, [parameters])=>{
            if (parameters === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            if (fullScreenUnlikeAnyMode(parameters))
            {
                return device.RefuseReset();
            }
            const next = readPresentParameters(parameters, deviceWindow);
            const hr = device.Reset(next);
            if (hr === D3D_OK)
            {
                writePresentParameters(parameters, next);
                parametersOf.set(device, next);
                // The window is this resolution now, and a fullscreen reset has
                // to take it with it the way a created one does; a window left
                // at the old size has the program clipping its cursor to a
                // rectangle the picture no longer fills.
                const taken = takeScreen(device, next, (next.hDeviceWindow >>> 0) || deviceWindow);
                // A reset puts the state back to its defaults, which the block
                // has to say before the guest reads or writes it again.
                shadowOf(device)?.remirror();
                return andThen(taken, ()=>hr);
            }
            shadowOf(device)?.remirror();
            return hr;
        },

        // The rectangles are said; the window, the override or the device's,
        // decides whether the display shows the picture.
        /** @param {any} device @param {number[]} args */
        Present: (/** @type {any} */ device, /** @type {number[]} */ args = [])=>{
            presentRects(args[0], args[1]);
            const shown = shows(device, (args[2] >>> 0) || deviceWindow);
            if (shown)
            {
                showScreen(device);
            }
            // A mode switch resizes the window a fullscreen device presents
            // into, and the program hears WM_SIZE for it after its device
            // exists, since the switch is the device's creation. A program
            // of this era configures itself on that message: its viewport,
            // and whether it may run at full speed or is in the background.
            // A window already at the mode's size hears nothing from the
            // placement at creation, so it is told once, at the device's
            // first frame, when both it and the device are there to hear it.
            const own = parametersOf.get(device);
            if (!announced.has(device) && own && !own.windowed)
            {
                announced.add(device);
                resolution?.(own.backBufferWidth >>> 0, own.backBufferHeight >>> 0, {
                    window: windowsOf.get(device)?.noWindowChanges ? 0 : deviceWindow,
                    fullscreen: true, announce: true,
                });
            }
            return pacedPresent(device.Present(shown), device);
        },

        /** @param {any} device @param {number[]} args */
        GetBackBuffer: (device, [chain, index, type, out])=>{
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = device.GetBackBuffer(chain >>> 0, index >>> 0, type >>> 0, held);
            if (hr === D3D_OK && held.surface && out !== 0)
            {
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, device);
            }
            // A refusal clears the pointer (Wine's d3d9 test_swapchain).
            if (hr !== D3D_OK && out !== 0)
            {
                guest.setPtr(out, 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetRasterStatus: (device, [chain, out])=>{
            if ((chain >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeRasterStatus(out);
            return D3D_OK;
        },

        /** @param {any} device @param {number[]} args */
        SetDialogBoxMode: (device, [enable])=>device.SetDialogBoxMode((enable >>> 0) !== 0),

        // Both gamma calls are declared void. The swap chain and the
        // calibration flag are not read: a device's one ramp is its implicit
        // chain's, and nothing here calibrates.
        /** @param {any} device @param {number[]} args */
        SetGammaRamp: (device, [, , ramp])=>{
            if (ramp !== 0)
            {
                device.SetGammaRamp(new GuestSpan(memory.guest, ramp,
                    D3DGAMMARAMP.SIZE));
            }
            return 0;
        },
        /** @param {any} device @param {number[]} args */
        GetGammaRamp: (device, [, out])=>{
            if (out !== 0)
            {
                /** @type {{ ramp?: any }} */
                const held = {};
                device.GetGammaRamp(held);
                writeGammaRamp(out, held.ramp);
            }
            return 0;
        },

        // --- resources ---

        /** @param {any} device @param {number[]} args */
        CreateTexture: (device, [width, height, levels, usage, format, pool, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, pool, { memory: true, opens: true });
            if (asked.refused || out === 0)
            {
                return clearAndRefuse(out, D3DERR_INVALIDCALL);
            }
            /** @type {{ texture?: any }} */
            const held = {};
            const hr = asked.key !== 0
                ? device.OpenSharedResource(asked.key, width >>> 0, height >>> 0, levels >>> 0,
                    usage >>> 0, format >>> 0, held)
                : device.CreateTexture(
                    width >>> 0, height >>> 0, levels >>> 0, usage >>> 0,
                    format >>> 0, pool >>> 0, held, asked.memory);
            if (hr === D3D_OK && held.texture)
            {
                handleGiven(device, asked, shared, held.texture, width >>> 0, height >>> 0,
                    format >>> 0);
                return handBack(held.texture, textureInterfaces, IID_IDirect3DTexture9,
                    out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        /** @param {any} device @param {number[]} args */
        CreateVolumeTexture: (device, args)=>{
            const [width, height, depth, levels, usage, format, pool, out, shared] = args;
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, pool);
            if (asked.refused || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ texture?: any }} */
            const held = {};
            const hr = device.CreateVolumeTexture(width >>> 0, height >>> 0, depth >>> 0,
                levels >>> 0, usage >>> 0, format >>> 0, pool >>> 0, held);
            if (hr === D3D_OK && held.texture)
            {
                handleGiven(device, asked, shared, held.texture);
                return handBack(held.texture, volumeTextureInterfaces,
                    IID_IDirect3DVolumeTexture9, out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },
        /** @param {any} device @param {number[]} args */
        CreateCubeTexture: (device, [edgeLength, levels, usage, format, pool, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, pool);
            if (asked.refused || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ texture?: any }} */
            const held = {};
            const hr = device.CreateCubeTexture(edgeLength >>> 0, levels >>> 0, usage >>> 0,
                format >>> 0, pool >>> 0, held);
            if (hr === D3D_OK && held.texture)
            {
                handleGiven(device, asked, shared, held.texture);
                return handBack(held.texture, cubeTextureInterfaces, IID_IDirect3DCubeTexture9,
                    out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        /** @param {any} device @param {number[]} args */
        CreateVertexBuffer: (device, [length, usage, fvf, pool, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, pool);
            if (asked.refused || out === 0)
            {
                // A buffer is never kept in the program's own memory.
                return clearAndRefuse(out, (pool >>> 0) !== D3DPOOL.SYSTEMMEM
                    || out === 0 ? D3DERR_INVALIDCALL : D3DERR_NOTAVAILABLE);
            }
            /** @type {{ buffer?: any }} */
            const held = {};
            const hr = device.CreateVertexBuffer(
                length >>> 0, usage >>> 0, fvf >>> 0, pool >>> 0, held);
            if (hr === D3D_OK && held.buffer)
            {
                handleGiven(device, asked, shared, held.buffer);
                return handBack(held.buffer, vertexBufferInterfaces,
                    IID_IDirect3DVertexBuffer9, out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        /** @param {any} device @param {number[]} args */
        CreateIndexBuffer: (device, [length, usage, format, pool, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            if (shared !== 0 || out === 0)
            {
                // An index buffer is neither shared nor kept in the program's own memory.
                return clearAndRefuse(out, (pool >>> 0) !== D3DPOOL.SYSTEMMEM
                    || out === 0 ? D3DERR_INVALIDCALL : D3DERR_NOTAVAILABLE);
            }
            /** @type {{ buffer?: any }} */
            const held = {};
            const hr = device.CreateIndexBuffer(
                length >>> 0, usage >>> 0, format >>> 0, pool >>> 0, held);
            if (hr === D3D_OK && held.buffer)
            {
                return handBack(held.buffer, indexBufferInterfaces,
                    IID_IDirect3DIndexBuffer9, out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        // The multisample type and quality are dropped: this device renders
        // one sample per pixel whatever it is asked for (decision A85).
        /** @param {any} device @param {number[]} args */
        CreateRenderTarget: (device, [width, height, format, samples, , lockable, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, D3DPOOL.DEFAULT, { opens: true });
            if (asked.refused || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            singleSampled(samples);
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = asked.key !== 0
                ? device.OpenSharedResource(asked.key, width >>> 0, height >>> 0, 1, 0,
                    format >>> 0, held, true)
                : device.CreateRenderTarget(
                    width >>> 0, height >>> 0, format >>> 0, lockable !== 0, held);
            if (hr === D3D_OK && held.surface)
            {
                handleGiven(device, asked, shared, held.surface, width >>> 0, height >>> 0,
                    format >>> 0);
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        /** @param {any} device @param {number[]} args */
        CreateDepthStencilSurface: (device, [width, height, format, samples, , , out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, D3DPOOL.DEFAULT);
            if (asked.refused || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            singleSampled(samples);
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = device.CreateDepthStencilSurface(
                width >>> 0, height >>> 0, format >>> 0, held);
            if (hr === D3D_OK && held.surface)
            {
                handleGiven(device, asked, shared, held.surface);
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, D3DERR_OUTOFVIDEOMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        /** @param {any} device @param {number[]} args */
        CreateOffscreenPlainSurface: (device, [width, height, format, pool, out, shared])=>{
            if (plainShareRefused(device, shared))
            {
                return E_NOTIMPL;
            }
            const asked = askedOf(shared, pool, { memory: true });
            if (asked.refused || out === 0)
            {
                return clearAndRefuse(out, D3DERR_INVALIDCALL);
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = device.CreateOffscreenPlainSurface(
                width >>> 0, height >>> 0, format >>> 0, pool >>> 0, held, 0, asked.memory);
            if (hr === D3D_OK && held.surface)
            {
                handleGiven(device, asked, shared, held.surface);
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, device);
            }
            return clearAndRefuse(out, hr);
        },

        // --- copies between surfaces: the device describes the moves and,
        // given a way to write guest memory, makes them ---

        /** @param {any} device @param {number[]} args */
        UpdateSurface: (device, [source, rect, destination, point])=>device.UpdateSurface(
            publisher.objectAt(source), readRect(rect), publisher.objectAt(destination),
            point === 0 ? null : fields.readStruct(point, POINT)),

        /** @param {any} device @param {number[]} args */
        UpdateTexture: (device, [source, destination])=>{
            shadowOf(device)?.noteHostUpdate();
            return device.UpdateTexture(publisher.objectAt(source),
                publisher.objectAt(destination));
        },

        /** @param {any} device @param {number[]} args */
        GetRenderTargetData: (device, [target, destination])=>{
            const into = publisher.objectAt(destination);
            const hr = device.GetRenderTargetData(publisher.objectAt(target), into);
            levelLocks.filling(device, into);
            return hr;
        },

        /** @param {any} device */
        /** @param {any} device @param {number[]} args */
        GetFrontBufferData: (device, [chain, destination])=>
            device.GetFrontBufferData(chain >>> 0, publisher.objectAt(destination)),

        /** @param {any} device @param {number[]} args */
        StretchRect: (device, [source, sourceRect, destination, destinationRect, filter])=>
            device.StretchRect(publisher.objectAt(source), readRect(sourceRect),
                publisher.objectAt(destination), readRect(destinationRect), filter >>> 0),

        /** @param {any} device @param {number[]} args */
        ColorFill: (device, [surface, rect, colour])=>device.ColorFill(
            publisher.objectAt(surface), readRect(rect), colour >>> 0),

        // --- targets ---

        /** @param {any} device @param {number[]} args */
        SetRenderTarget: (device, [index, surface])=>{
            const target = publisher.objectAt(surface);
            if (madeElsewhere(device, target))
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = device.SetRenderTarget(index >>> 0, target);
            // A new target is a new viewport and scissor rectangle, which the
            // guest's getters read.
            shadowOf(device)?.remirror({ viewport: true, scissor: true });
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetRenderTarget: (device, [index, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = device.GetRenderTarget(index >>> 0, held);
            if (hr === D3D_OK && held.surface)
            {
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, device);
            }
            // An index with no target clears the pointer (Wine's d3d9
            // test_get_rt); one past the indices leaves it as it was.
            if ((hr >>> 0) === D3DERR_NOTFOUND)
            {
                guest.setPtr(out, 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetDepthStencilSurface: (device, [surface])=>{
            const target = publisher.objectAt(surface);
            return madeElsewhere(device, target) ? D3DERR_INVALIDCALL
                : device.SetDepthStencilSurface(target);
        },

        /** @param {any} device @param {number[]} args */
        GetDepthStencilSurface: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = device.GetDepthStencilSurface(held);
            if (hr === D3D_OK && held.surface)
            {
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, E_OUTOFMEMORY, device);
            }
            // Cleared when there is nothing to hand back: this call is how a
            // program asks whether the device has a depth buffer, and it
            // tests the pointer rather than the HRESULT.
            guest.setPtr(out, 0);
            return hr;
        },

        // --- the scene ---

        /** @param {any} device */
        BeginScene: (/** @type {any} */ device)=>device.BeginScene(),
        /** @param {any} device */
        EndScene: (/** @type {any} */ device)=>device.EndScene(),

        // Z arrives as a float in a slot this seam otherwise reads as a dword.
        /** @param {any} device @param {number[]} args */
        Clear: (device, [count, rects, flags, colour, z, stencil])=>device.Clear(
            count >>> 0,
            rects === 0 ? null : clearRects(fields, rects, count >>> 0),
            flags >>> 0, colour >>> 0, fields.asFloat(z), stencil >>> 0),

        /** @param {any} device @param {number[]} args */
        SetTransform: (device, [type, matrix])=>{
            if (matrix === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = device.SetTransform(type >>> 0, floatsAt(guest, matrix, 16));
            // A set the host makes -- the routine kept as a trap, or the slow
            // path up -- is one the guest's GetTransform reads too.
            shadowOf(device)?.refreshTransform(type >>> 0);
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetTransform: (device, [type, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            return transformInto(memory.guest, out, device, type >>> 0);
        },

        /** @param {any} device @param {number[]} args */
        MultiplyTransform: (device, [type, matrix])=>{
            if (matrix === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = device.MultiplyTransform(type >>> 0, floatsAt(guest, matrix, 16));
            shadowOf(device)?.refreshTransform(type >>> 0);
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetViewport: (device, [pointer])=>{
            if (pointer === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const hr = device.SetViewport({
                ...fields.readStruct(pointer, D3DVIEWPORT9, ['MinZ', 'MaxZ']),
                MinZWord: fields.readU32(pointer + 16),
                MaxZWord: fields.readU32(pointer + 20),
            });
            shadowOf(device)?.remirror({ viewport: true });
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetViewport: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ viewport?: any, depthWords?: [number, number] }} */
            const held = {};
            const hr = device.GetViewport(held);
            if (hr === D3D_OK && held.viewport)
            {
                // The depth range as the words the program set: a float
                // written from a number would quiet a signalling NaN.
                fields.writeStruct(out, D3DVIEWPORT9, held.depthWords
                    ? { ...held.viewport, MinZ: held.depthWords[0], MaxZ: held.depthWords[1] }
                    : held.viewport, held.depthWords ? [] : ['MinZ', 'MaxZ']);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetMaterial: (device, [pointer])=>(pointer === 0
            ? D3DERR_INVALIDCALL
            : device.SetMaterial(readMaterial(pointer))),

        /** @param {any} device @param {number[]} args */
        GetMaterial: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ material?: any }} */
            const held = {};
            const hr = device.GetMaterial(held);
            if (hr === D3D_OK && held.material)
            {
                writeMaterial(out, held.material);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetLight: (device, [index, pointer])=>(pointer === 0
            ? D3DERR_INVALIDCALL
            : device.SetLight(index >>> 0, readLight(device, index >>> 0, pointer))),

        /** @param {any} device @param {number[]} args */
        GetLight: (device, [index, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ light?: any }} */
            const held = {};
            const hr = device.GetLight(index >>> 0, held);
            if (hr === D3D_OK && held.light)
            {
                writeLight(out, held.light);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        LightEnable: (device, [index, enable])=>device.LightEnable(index >>> 0, enable !== 0),

        /** @param {any} device @param {number[]} args */
        GetLightEnable: (device, [index, out])=>{
            /** @type {{ enabled?: number }} */
            const held = {};
            const hr = device.GetLightEnable(index >>> 0, held);
            if (hr === D3D_OK && out !== 0)
            {
                fields.writeU32(out, held.enabled ?? 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetClipPlane: (device, [index, pointer])=>(pointer === 0
            ? D3DERR_INVALIDCALL
            : device.SetClipPlane(index >>> 0, floatsAt(guest, pointer, 4))),

        /** @param {any} device @param {number[]} args */
        GetClipPlane: (device, [index, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ plane?: Float32Array }} */
            const held = {};
            const hr = device.GetClipPlane(index >>> 0, held);
            if (hr === D3D_OK && held.plane)
            {
                fields.writeFloats(out, held.plane);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetRenderState: (device, [state, value])=>{
            const hr = device.SetRenderState(state >>> 0, value >>> 0);
            shadowOf(device)?.remirror({ renderStates: [state >>> 0] });
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetRenderState: (device, [state, out])=>{
            /** @type {{ value?: number }} */
            const held = {};
            const hr = device.GetRenderState(state >>> 0, held);
            if (hr === D3D_OK && out !== 0)
            {
                fields.writeU32(out, held.value ?? 0);
            }
            return hr;
        },

        // --- state blocks ---

        /** @param {any} device @param {number[]} args */
        CreateStateBlock: (device, [type, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ block?: any }} */
            const held = {};
            const hr = device.CreateStateBlock(type >>> 0, held);
            if (hr === D3D_OK && held.block)
            {
                return handBackStateBlock(held.block, device, out);
            }
            return hr;
        },
        /** @param {any} device */
        BeginStateBlock: (/** @type {any} */ device)=>{
            const hr = device.BeginStateBlock();
            if (hr === D3D_OK)
            {
                // Recording captures what is set, not what changed: the
                // guest's setters give way to the host until it ends.
                shadowOf(device)?.slowPath(true);
            }
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        EndStateBlock: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ block?: any }} */
            const held = {};
            const hr = device.EndStateBlock(held);
            shadowOf(device)?.slowPath(false);
            if (hr === D3D_OK && held.block)
            {
                return handBackStateBlock(held.block, device, out);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetClipStatus: (device, [pointer])=>(pointer === 0
            ? D3DERR_INVALIDCALL
            : device.SetClipStatus(fields.readStruct(pointer, D3DCLIPSTATUS9))),

        /** @param {any} device @param {number[]} args */
        GetClipStatus: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ status?: any }} */
            const held = {};
            const hr = device.GetClipStatus(held);
            if (hr === D3D_OK && held.status)
            {
                fields.writeStruct(out, D3DCLIPSTATUS9, held.status);
            }
            return hr;
        },

        // --- textures, stages and samplers ---

        /** @param {any} device @param {number[]} args */
        GetTexture: (device, [stage, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ texture?: any }} */
            const held = {};
            const hr = device.GetTexture(stage >>> 0, held);
            if (hr === D3D_OK)
            {
                // Written whichever way it went: a stage with nothing bound
                // answers a null pointer rather than leaving the caller's
                // variable holding the texture it last read.
                guest.setPtr(out, held.texture
                    ? publisher.publish(held.texture, textureInterfacesFor(held.texture),
                        textureInterfacesFor(held.texture)[0].id)
                    : 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetTexture: (device, [stage, texture])=>
            device.SetTexture(stage >>> 0, publisher.objectAt(texture)),

        /** @param {any} device @param {number[]} args */
        GetTextureStageState: (device, [stage, type, out])=>{
            /** @type {{ value?: number }} */
            const held = {};
            const hr = device.GetTextureStageState(stage >>> 0, type >>> 0, held);
            if (hr === D3D_OK && out !== 0 && held.value !== undefined)
            {
                fields.writeU32(out, held.value);
            }
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetTextureStageState: (device, [stage, type, value])=>{
            const hr = device.SetTextureStageState(stage >>> 0, type >>> 0, value >>> 0);
            shadowOf(device)?.remirror({ stageStates: [(stage & 0xffffff) << 8 | type & 0xff] });
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        GetSamplerState: (device, [sampler, type, out])=>{
            /** @type {{ value?: number }} */
            const held = {};
            const hr = device.GetSamplerState(sampler >>> 0, type >>> 0, held);
            if (hr === D3D_OK && out !== 0)
            {
                fields.writeU32(out, held.value ?? 0);
            }
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetSamplerState: (device, [sampler, type, value])=>{
            const hr = device.SetSamplerState(sampler >>> 0, type >>> 0, value >>> 0);
            shadowOf(device)?.remirror({
                samplerStates: [(sampler & 0xffffff) << 8 | type & 0xff],
            });
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        ValidateDevice: (device, [out])=>{
            /** @type {{ passes?: number }} */
            const held = {};
            const hr = device.ValidateDevice(held);
            if (hr === D3D_OK && out !== 0)
            {
                fields.writeU32(out, held.passes ?? 1);
            }
            return hr;
        },

        // A palette is state a program sets and reads back; no texel here is
        // ever looked up through one.
        /** @param {any} device @param {number[]} args */
        SetPaletteEntries: (device, [number, entries])=>(entries === 0
            ? D3DERR_INVALIDCALL
            : device.SetPaletteEntries(number >>> 0,
                new GuestSpan(memory.guest, entries, PALETTE_BYTES))),
        /** @param {any} device @param {number[]} args */
        GetPaletteEntries: (device, [number, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ entries?: Uint8Array }} */
            const held = {};
            const hr = device.GetPaletteEntries(number >>> 0, held);
            if (hr === D3D_OK && held.entries)
            {
                memory.writeMemory(out, held.entries);
            }
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetCurrentTexturePalette: (device, [number])=>
            device.SetCurrentTexturePalette(number >>> 0),
        /** @param {any} device @param {number[]} args */
        GetCurrentTexturePalette: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ number?: number }} */
            const held = {};
            const hr = device.GetCurrentTexturePalette(held);
            if (hr === D3D_OK)
            {
                fields.writeU32(out, held.number ?? 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetScissorRect: (device, [pointer])=>(pointer === 0
            ? D3DERR_INVALIDCALL
            : device.SetScissorRect(fields.readStruct(pointer, RECT))),

        /** @param {any} device @param {number[]} args */
        GetScissorRect: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ rect?: any }} */
            const held = {};
            const hr = device.GetScissorRect(held);
            if (hr === D3D_OK && held.rect)
            {
                fields.writeStruct(out, RECT, held.rect);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetSoftwareVertexProcessing: (device, [software])=>
            device.SetSoftwareVertexProcessing((software >>> 0) !== 0),
        /** @param {any} device */
        GetSoftwareVertexProcessing: (/** @type {any} */ device)=>(
            device.GetSoftwareVertexProcessing() ? 1 : 0),

        /** @param {any} device @param {number[]} args */
        SetNPatchMode: (device, [segments])=>device.SetNPatchMode(fields.asFloat(segments)),
        // Declared to return a float, which x86 hands back in the FPU's top
        // register and not in EAX; the bridge returns EAX. The value a program
        // reads is therefore not the one kept, and the call is reported so a
        // run knows -- a program that reads this is rare, and one that acts on
        // it rarer, since the capability block claims no patches. A 64-bit
        // caller reads XMM0, which is set.
        /** @param {any} device */
        GetNPatchMode: (/** @type {any} */ device)=>{
            if (floatResult)
            {
                floatResult(device.GetNPatchMode());
                return 0;
            }
            divergence?.('Direct3D 9', 'GetNPatchMode returns a float in ST(0), which this'
                + ' seam cannot set; the caller reads an unrelated value');
            return device.GetNPatchMode() | 0;
        },

        // --- draws ---

        /** @param {any} device @param {number[]} args */
        DrawPrimitive: (device, [type, startVertex, primitiveCount])=>
            device.DrawPrimitive(type >>> 0, startVertex >>> 0, primitiveCount >>> 0),

        // The base vertex index is a signed integer: a program draws from
        // before the start of its stream by passing a negative one.
        /** @param {any} device @param {number[]} args */
        DrawIndexedPrimitive: (device, [type, base, minIndex, numVertices, startIndex, count])=>
            device.DrawIndexedPrimitive(type >>> 0, base | 0, minIndex >>> 0, numVertices >>> 0,
                startIndex >>> 0, count >>> 0),

        /** @param {any} device @param {number[]} args */
        DrawPrimitiveUP: (device, [type, primitiveCount, vertices, stride])=>
            device.DrawPrimitiveUP(type >>> 0, primitiveCount >>> 0,
                readArray(vertices,
                    vertexCountOf(type >>> 0, primitiveCount >>> 0) * (stride >>> 0)),
                stride >>> 0),

        /** @param {any} device @param {number[]} args */
        DrawIndexedPrimitiveUP: (device,
            [type, minIndex, numVertices, count, indices, format, vertices, stride])=>
            device.DrawIndexedPrimitiveUP(type >>> 0, minIndex >>> 0,
                numVertices >>> 0, count >>> 0,
                readArray(indices,
                    vertexCountOf(type >>> 0, count >>> 0) * indexWidth(format)),
                format >>> 0,
                // An index counts from the start of the vertices, so the
                // range reaches past its lowest by the count.
                readArray(vertices, ((minIndex >>> 0) + (numVertices >>> 0)) * (stride >>> 0)),
                stride >>> 0),

        /** @param {any} device @param {number[]} args */
        ProcessVertices: (device, [start, index, count, destination, declaration, flags])=>
            device.ProcessVertices(start >>> 0, index >>> 0, count >>> 0,
                publisher.objectAt(destination), publisher.objectAt(declaration), flags >>> 0),

        // --- declarations ---

        /** @param {any} device @param {number[]} args */
        CreateVertexDeclaration: (device, [elements, out])=>{
            if (elements === 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ declaration?: any }} */
            const held = {};
            const hr = device.CreateVertexDeclaration(readElements(elements), held);
            if (hr === D3D_OK && held.declaration)
            {
                return handBack(held.declaration, declarationInterfaces,
                    IID_IDirect3DVertexDeclaration9, out, E_OUTOFMEMORY, device);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetVertexDeclaration: (device, [declaration])=>
            device.SetVertexDeclaration(publisher.objectAt(declaration)),

        /** @param {any} device @param {number[]} args */
        GetVertexDeclaration: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ declaration?: any }} */
            const held = {};
            const hr = device.GetVertexDeclaration(held);
            if (hr === D3D_OK)
            {
                // A declaration made by SetFVF is the device's own and has
                // never been handed out; it gets its owner as it goes.
                if (held.declaration && !owners.has(held.declaration))
                {
                    owners.set(held.declaration, device);
                }
                guest.setPtr(out, held.declaration
                    ? publisher.publish(held.declaration, declarationInterfaces,
                        IID_IDirect3DVertexDeclaration9)
                    : 0);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetFVF: (device, [fvf])=>device.SetFVF(fvf >>> 0),
        /** @param {any} device @param {number[]} args */
        GetFVF: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ fvf?: number }} */
            const held = {};
            const hr = device.GetFVF(held);
            if (hr === D3D_OK)
            {
                fields.writeU32(out, held.fvf ?? 0);
            }
            return hr;
        },

        // --- shaders ---

        /** @param {any} device @param {number[]} args */
        CreateVertexShader: (device, [tokens, out])=>{
            if (tokens === 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ shader?: any }} */
            const held = {};
            const hr = device.CreateVertexShader(readTokens(tokens), held);
            if (hr === D3D_OK && held.shader)
            {
                const result =
                    handBack(held.shader, vertexShaderInterfaces, IID_IDirect3DVertexShader9,
                        out, E_OUTOFMEMORY, device);
                // Only mixed devices with a live software-only shader can
                // fail a first hardware draw despite valid vertex streams.
                if (result === D3D_OK && held.shader.mixedSoftware)
                {
                    guardedShaders.add(held.shader);
                    shadowOf(device)?.guardDraws(true);
                }
                return result;
            }
            guest.setPtr(out, 0);
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetVertexShader: (device, [shader])=>device.SetVertexShader(publisher.objectAt(shader)),
        /** @param {any} device @param {number[]} args */
        GetVertexShader: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ shader?: any }} */
            const held = {};
            const hr = device.GetVertexShader(held);
            if (hr === D3D_OK)
            {
                guest.setPtr(out, held.shader
                    ? publisher.publish(held.shader, vertexShaderInterfaces,
                        IID_IDirect3DVertexShader9)
                    : 0);
            }
            return hr;
        },
        SetVertexShaderConstantF: constantSetter('SetVertexShaderConstantF',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                floatsAt(guest, pointer, count), 4),
        GetVertexShaderConstantF: constantGetter('GetVertexShaderConstantF', fields.writeFloats),
        SetVertexShaderConstantI: constantSetter('SetVertexShaderConstantI',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                intsAt(guest, pointer, count), 4),
        GetVertexShaderConstantI: constantGetter('GetVertexShaderConstantI', fields.writeDwords),
        SetVertexShaderConstantB: constantSetter('SetVertexShaderConstantB',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                dwordsAt(guest, pointer, count), 1),
        GetVertexShaderConstantB: constantGetter('GetVertexShaderConstantB', fields.writeDwords),

        /** @param {any} device @param {number[]} args */
        CreatePixelShader: (device, [tokens, out])=>{
            if (tokens === 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ shader?: any }} */
            const held = {};
            const hr = device.CreatePixelShader(readTokens(tokens), held);
            if (hr === D3D_OK && held.shader)
            {
                return handBack(held.shader, pixelShaderInterfaces, IID_IDirect3DPixelShader9,
                    out, E_OUTOFMEMORY, device);
            }
            guest.setPtr(out, 0);
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetPixelShader: (device, [shader])=>device.SetPixelShader(publisher.objectAt(shader)),
        /** @param {any} device @param {number[]} args */
        GetPixelShader: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ shader?: any }} */
            const held = {};
            const hr = device.GetPixelShader(held);
            if (hr === D3D_OK)
            {
                guest.setPtr(out, held.shader
                    ? publisher.publish(held.shader, pixelShaderInterfaces,
                        IID_IDirect3DPixelShader9)
                    : 0);
            }
            return hr;
        },
        SetPixelShaderConstantF: constantSetter('SetPixelShaderConstantF',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                floatsAt(guest, pointer, count), 4),
        GetPixelShaderConstantF: constantGetter('GetPixelShaderConstantF', fields.writeFloats),
        SetPixelShaderConstantI: constantSetter('SetPixelShaderConstantI',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                intsAt(guest, pointer, count), 4),
        GetPixelShaderConstantI: constantGetter('GetPixelShaderConstantI', fields.writeDwords),
        SetPixelShaderConstantB: constantSetter('SetPixelShaderConstantB',
            (/** @type {number} */ pointer, /** @type {number} */ count)=>
                dwordsAt(guest, pointer, count), 1),
        GetPixelShaderConstantB: constantGetter('GetPixelShaderConstantB', fields.writeDwords),

        // --- streams ---

        /** @param {any} device @param {number[]} args */
        SetStreamSource: (device, [index, buffer, offset, stride])=>device.SetStreamSource(
            index >>> 0, publisher.objectAt(buffer), offset >>> 0, stride >>> 0),

        /** @param {any} device @param {number[]} args */
        GetStreamSource: (device, [index, out, offset, stride])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ buffer?: any, offset?: number, stride?: number }} */
            const held = {};
            const hr = device.GetStreamSource(index >>> 0, held);
            if (hr === D3D_OK)
            {
                guest.setPtr(out, held.buffer
                    ? publisher.publish(held.buffer, vertexBufferInterfaces,
                        IID_IDirect3DVertexBuffer9)
                    : 0);
                if (offset !== 0)
                {
                    fields.writeU32(offset, held.offset ?? 0);
                }
                if (stride !== 0)
                {
                    fields.writeU32(stride, held.stride ?? 0);
                }
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetStreamSourceFreq: (device, [index, setting])=>
            device.SetStreamSourceFreq(index >>> 0, setting >>> 0),
        /** @param {any} device @param {number[]} args */
        GetStreamSourceFreq: (device, [index, out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ frequency?: number }} */
            const held = {};
            const hr = device.GetStreamSourceFreq(index >>> 0, held);
            if (hr === D3D_OK)
            {
                fields.writeU32(out, held.frequency ?? 1);
            }
            return hr;
        },

        /** @param {any} device @param {number[]} args */
        SetIndices: (device, [buffer])=>device.SetIndices(publisher.objectAt(buffer)),
        /** @param {any} device @param {number[]} args */
        GetIndices: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ buffer?: any }} */
            const held = {};
            const hr = device.GetIndices(held);
            if (hr === D3D_OK)
            {
                guest.setPtr(out, held.buffer
                    ? publisher.publish(held.buffer, indexBufferInterfaces,
                        IID_IDirect3DIndexBuffer9)
                    : 0);
            }
            return hr;
        },

        // --- patches and queries ---

        /** @param {any} device */
        DrawRectPatch: (/** @type {any} */ device)=>device.DrawRectPatch(),
        /** @param {any} device */
        DrawTriPatch: (/** @type {any} */ device)=>device.DrawTriPatch(),
        /** @param {any} device */
        DeletePatch: (/** @type {any} */ device)=>device.DeletePatch(),

        /** @param {any} device @param {number[]} args */
        CreateQuery: (device, [type, out])=>{
            /** @type {{ query?: any }} */
            const held = {};
            const hr = device.CreateQuery(type >>> 0, out === 0 ? null : held);
            if (hr === D3D_OK && out !== 0 && held.query)
            {
                return handBack(held.query, queryInterfaces, IID_IDirect3DQuery9, out,
                    E_OUTOFMEMORY, device);
            }
            return hr;
        },
    };

    /** @param {any} texture */
    const textureInterfacesFor = texture=>{
        if (texture.cube)
        {
            return cubeTextureInterfaces;
        }
        return texture.volume ? volumeTextureInterfaces : textureInterfaces;
    };

    /** What an object bound at a place is handed out as (`BOUND`). @param {number} place
     * @param {any} object */
    const boundInterfaces = (place, object)=>(place < BOUND.STREAMS ? textureInterfacesFor(object)
        : place < BOUND.INDICES ? vertexBufferInterfaces
            : place === BOUND.INDICES ? indexBufferInterfaces
                : place === BOUND.DECLARATION ? declarationInterfaces
                    : place === BOUND.VERTEX_SHADER ? vertexShaderInterfaces
                        : pixelShaderInterfaces);
    /**
     * The pointer a program holds an object by, zero for one it was never handed.
     * @param {any} object @param {any} interfaces
     */
    const handedPointer = (object, interfaces)=>(publisher.adapterFor(object)?.pointers.size
        ? publisher.publish(object, interfaces, interfaces[0].id) : 0);

    /** A device method's failure, said once as a divergence (refusals.js). */
    const refusedLoudly = loudRefusals('Direct3D 9', divergence);
    /** @param {Record<string, any>} methods */
    const synced = methods=>syncedMethods(methods, shadowOf, refusedLoudly);
    /** @type {Record<string, (builder: { trap: number }) => number>} */
    const deviceGuests = guestsBut(deviceGroup, allocate
        ? {
            GetRenderState: builtWide(({ trap })=>placeCode(at=>getRenderStateCode(at, trap,
                routineWidth))),
            GetTransform: builtWide(({ trap })=>placeCode(at=>getTransformCode(at, trap, false,
                routineWidth))),
            GetTextureStageState: builtWide(({ trap })=>placeCode(at=>getTextureStageStateCode(
                at, trap, STAGE_STATE_TYPES_9, routineWidth))),
            GetViewport: builtWide(({ trap })=>placeCode(at=>getViewportCode(at, trap,
                routineWidth))),
            GetScissorRect: builtWide(({ trap })=>placeCode(at=>getScissorCode(at, trap,
                routineWidth))),
            GetSamplerState: builtWide(({ trap })=>placeCode(at=>getSamplerStateCode(at, trap,
                routineWidth))),
            GetRenderTarget: builtWide(({ trap })=>placeCode(at=>getTargetCode(at, trap,
                { depth: false, indexed: true }, routineWidth))),
            GetDepthStencilSurface: builtWide(({ trap })=>placeCode(at=>getTargetCode(at, trap,
                { depth: true, indexed: false }, routineWidth))),
            // cold: as the method tables are made.
            ...Object.fromEntries(Object.entries(BOUND_GETTERS_9).map(([name, getter])=>[name,
                // cold: with them.
                builtWide((/** @type {{ trap: number }} */ { trap })=>placeCode(at=>
                    boundGetterCode(at, trap, getter, routineWidth)))])), // cold: with them
            // cold: with them.
            GetFVF: builtWide(({ trap })=>placeCode(at=>getFormatCode(at, trap, routineWidth))),
            TestCooperativeLevel: builtWide(({ trap })=>placeCode(at=>compiledAt(
                IN_GUEST.TestCooperativeLevel.at(bits), at, trap))),
            GetCreationParameters: builtWide(({ trap })=>placeCode(at=>compiledAt(
                IN_GUEST.GetCreationParameters.at(bits), at, trap))),
            // cold: as the method tables are made.
            GetSoftwareVertexProcessing: builtWide(({ trap })=>placeCode(at=>compiledAt(
                IN_GUEST.GetSoftwareVertexProcessing.at(bits), at, trap))),
            // cold: as the method tables are made.
            GetDisplayMode: builtWide(({ trap })=>placeCode(at=>compiledAt(
                IN_GUEST.GetDisplayMode.at(bits), at, trap))),
            // The Direct3D object that made it, as a resource hands out its device.
            // cold: as the method tables are made.
            GetDirect3D: builtWide(({ trap })=>placeCode(at=>getDeviceCode(at, trap,
                routineWidth))),
            ...Object.fromEntries(Object.entries({ ...COMMANDS, ...APART_COMMANDS }).map((
                [name, shape])=>[name,
                builtWide((/** @type {{ trap: number }} */ { trap })=>placeCode(at=>commandCode(
                    at, trap, { ...shape, slot: commandSlot(name), mirror: COMMAND_MIRRORS[name] },
                    routineWidth)))])),
        }
        : {});
    /**
     * The device's setters its command ring carries: what the guest's call
     * would only have written into the ring, a host's call from driven steps
     * makes in place (`answerInPlace`). Not the draws, which may wait.
     */
    const words = memory.guest;
    /** @type {Record<string, (call: number[]) => number | undefined>} */
    const IN_PLACE = Object.fromEntries(Object.entries(COMMANDS).filter(([name, shape])=>
        !shape.draws && !shape.self && (!(name in COMMAND_MIRRORS) || name in HOST_COMMAND_MIRRORS))
        .map(([name, shape])=>{
            const placed = { ...shape, slot: commandSlot(name) };
            const mirror = /** @type {Record<string, any>} */ (HOST_COMMAND_MIRRORS)[name];
            return [name, (/** @type {number[]} */ call)=>appendCommand(words, placed, mirror,
                call)];
        }));
    /** The object each device was made through. @type {WeakMap<any, any>} */
    const madeBy = new WeakMap();
    const deviceInterfaces = [
        { ...describe(IID_IDirect3DDevice9, IDIRECT3DDEVICE9_SLOTS, synced(deviceMethods),
            deviceGuests,
            (/** @type {any} */ device)=>privateData.sweep(holder=>(owners.get(holder)
                ?? (holder.container ? owners.get(holder.container) : null)) === device),
            // cold: once, as the tables are.
            IN_PLACE), maker: (/** @type {any} */ device)=>madeBy.get(device) },
    ];

    /**
     * An Ex create: the plain one's surface with a usage beside.
     *
     * @param {string} method
     * @param {(args: number[]) => { out: number, shared: number, usage?: number, pool?: number,
     *     memory?: boolean, opens?: boolean, call: (device: any, held: { surface?: any },
     *     asked: ReturnType<typeof askedOf>) => number }} read
     *     `memory` and `opens`: what its shared handle may ask (`askedOf`).
     *     `usage` given: a usage the create takes no part of is refused before the
     *     pointer is touched (Wine's d3d9ex test_create_depth_stencil_surface_ex)
     */
    const exSurfaceCreate = (method, read)=>
        (/** @type {any} */ device, /** @type {number[]} */ args)=>{
            const { out, shared, usage, pool = D3DPOOL.DEFAULT, call, ...takes } = read(args);
            const asked = askedOf(shared, pool, takes);
            if (asked.refused || out === 0
                || ((usage ?? 0) & ~EX_SURFACE_USAGE) !== 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ surface?: any }} */
            const held = {};
            const hr = call(device, held, asked);
            if (hr === D3D_OK && held.surface)
            {
                handleGiven(device, asked, shared, held.surface, ...takes.opens
                    ? args.slice(0, 3).map(one=>one >>> 0) : []);
                return handBack(held.surface, surfaceInterfaces, IID_IDirect3DSurface9,
                    out, method === 'CreateOffscreenPlainSurfaceEx'
                        ? E_OUTOFMEMORY
                        : D3DERR_OUTOFVIDEOMEMORY, device);
            }
            // A refused one clears the pointer, as the plain creates do
            // (Wine's d3d9ex test_format_unknown).
            return clearAndRefuse(out, hr);
        };

    /**
     * IDirect3DDevice9Ex's own slots. SetConvolutionMonoKernel and
     * ComposeRects, which build a one-bit surface out of another's
     * rectangles, are absent.
     */
    const exDeviceMethods = {
        // The flags ask not to wait for the display, which nothing here
        // does, or not to show the frame, which is not honoured.
        /** @param {any} device */
        PresentEx: (/** @type {any} */ device, /** @type {number[]} */ args)=>
            deviceMethods.Present(device, args),
        /** @param {any} device @param {number[]} args */
        GetGPUThreadPriority: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ priority?: number }} */
            const held = {};
            const hr = device.GetGPUThreadPriority(held);
            fields.writeU32(out, (held.priority ?? 0) >>> 0);
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        SetGPUThreadPriority: (device, [priority])=>device.SetGPUThreadPriority(priority | 0),
        /** @param {any} device @param {number[]} args */
        WaitForVBlank: (device, [chain])=>device.WaitForVBlank(chain >>> 0),
        /** @param {any} device @param {number[]} args */
        CheckResourceResidency: (device, [, count])=>device.CheckResourceResidency(count >>> 0),
        /** @param {any} device @param {number[]} args */
        SetMaximumFrameLatency: (device, [latency])=>device.SetMaximumFrameLatency(latency >>> 0),
        /** @param {any} device @param {number[]} args */
        GetMaximumFrameLatency: (device, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ latency?: number }} */
            const held = {};
            const hr = device.GetMaximumFrameLatency(held);
            fields.writeU32(out, held.latency ?? 0);
            return hr;
        },
        /** @param {any} device @param {number[]} args */
        CheckDeviceState: (device, [window])=>device.CheckDeviceState(window >>> 0),
        CreateRenderTargetEx: exSurfaceCreate('CreateRenderTargetEx',
            ([width, height, format, samples, , lockable, out, shared, usage])=>({
                out, shared, usage, opens: true,
                call: (device, held, { key })=>singleSampled(samples)
                    ?? (key !== 0 ? device.OpenSharedResource(key, width >>> 0, height >>> 0, 1, 0,
                        format >>> 0, held, true)
                        : device.CreateRenderTargetEx(width >>> 0, height >>> 0,
                            format >>> 0, lockable !== 0, usage >>> 0, held)),
            })),
        // A system-memory surface may live in the program's own memory, its
        // address in the shared handle, as the plain create's may (Wine's
        // d3d9ex test_user_memory).
        CreateOffscreenPlainSurfaceEx: exSurfaceCreate('CreateOffscreenPlainSurfaceEx',
            ([width, height, format, pool, out, shared, usage])=>({
                out, shared, pool, memory: true,
                call: (device, held, asked)=>device.CreateOffscreenPlainSurfaceEx(width >>> 0,
                    height >>> 0, format >>> 0, pool >>> 0, usage >>> 0, held, asked.memory),
            })),
        CreateDepthStencilSurfaceEx: exSurfaceCreate('CreateDepthStencilSurfaceEx',
            ([width, height, format, samples, , , out, shared, usage])=>({
                out, shared, usage,
                call: (device, held)=>singleSampled(samples)
                    ?? device.CreateDepthStencilSurfaceEx(width >>> 0,
                        height >>> 0, format >>> 0, usage >>> 0, held),
            })),
        /** @param {any} device @param {number[]} args */
        ResetEx: (device, [parameters, mode])=>(parameters === 0
            || !modeFits(parameters, mode)
            ? D3DERR_INVALIDCALL
            : deviceMethods.Reset(device, [parameters])),
        /** @param {any} device @param {number[]} args */
        GetDisplayModeEx: (device, [chain, mode, rotation])=>((chain >>> 0) !== 0
            ? D3DERR_INVALIDCALL
            : writeDisplayModeEx(mode, rotation)),
    };

    /**
     * A device made through IDirect3D9Ex, which answers IDirect3DDevice9Ex as
     * well; one made through the plain interface does not (Wine's d3d9ex.c
     * test_qi_base_to_ex and test_qi_ex_to_base).
     *
     * @type {import('./com.js').InterfaceDescriptor[]}
     */
    const exDeviceInterfaces = [
        describe(IID_IDirect3DDevice9Ex, [...IDIRECT3DDEVICE9_SLOTS, ...IDIRECT3DDEVICE9EX_SLOTS],
            synced({ ...deviceMethods, ...exDeviceMethods }), deviceGuests, undefined, IN_PLACE),
        ...frontOf(deviceInterfaces, IID_IDirect3DDevice9, IID_IDirect3DDevice9Ex),
    ];

    /** @param {any} device */
    const deviceInterfacesOf = device=>(device?.extended ? exDeviceInterfaces : deviceInterfaces);

    /**
     * Whether the display mode an Ex create or reset names fits its
     * parameters: none for a window, and for fullscreen one of the back
     * buffer's own size, which may not be zero (Wine's d3d9ex.c test_reset_ex).
     *
     * @param {number} parameters @param {number} mode
     */
    const modeFits = (parameters, mode)=>{
        const raw = fields.readStruct(parameters, PRESENT_PARAMETERS);
        if (raw.Windowed !== 0)
        {
            return mode === 0;
        }
        if (mode === 0)
        {
            return false;
        }
        const asked = fields.readStruct(mode, D3DDISPLAYMODEEX);
        return asked.Width !== 0 && asked.Height !== 0
            && asked.Width === (raw.BackBufferWidth >>> 0)
            && asked.Height === (raw.BackBufferHeight >>> 0);
    };

    /**
     * @param {number} address
     * @param {number} [window]
     *        The window the device presents into when the parameters name
     *        none: the focus window a creation was given, or the window a
     *        previous device was made into.
     */
    const readPresentParameters = (address, window = 0)=>{
        const raw = fields.readStruct(address, PRESENT_PARAMETERS);
        const display = screen();
        // A size asked for as zero by zero means the device window's client
        // area, which is what the real device answers and what the program's
        // own layout is measured against. Fullscreen has no window to measure
        // -- its window is about to become the mode -- so the display stands
        // for the mode there, and a windowed window this layer cannot measure
        // falls back to the display. Zero is not a size any device can be made
        // at: one made at zero leaves the program computing its layout against
        // a screen that is not there.
        const windowed = raw.Windowed !== 0;
        const named = windowed ? ((raw.hDeviceWindow >>> 0) || (window >>> 0)) : 0;
        const measured = named === 0 ? null : windowClientSize?.(named) ?? null;
        if (windowed && measured === null
            && ((raw.BackBufferWidth >>> 0) === 0 || (raw.BackBufferHeight >>> 0) === 0))
        {
            divergence?.('Direct3D 9',
                'a back buffer asked for as zero by zero is the size of the device window,'
                + ' and that window could not be measured: the configured display is'
                + ' used instead');
        }
        const taken = measured ?? display;
        return {
            backBufferWidth: (raw.BackBufferWidth >>> 0) || taken.width,
            backBufferHeight: (raw.BackBufferHeight >>> 0) || taken.height,
            backBufferFormat: raw.BackBufferFormat || D3DFMT.X8R8G8B8,
            backBufferCount: raw.BackBufferCount,
            multiSampleType: singleSampled(raw.MultiSampleType) ?? raw.MultiSampleType,
            swapEffect: raw.SwapEffect,
            // None named is the window the device was made for, and what
            // GetPresentParameters then answers (test_swapchain_parameters).
            hDeviceWindow: (raw.hDeviceWindow >>> 0) || (window >>> 0),
            windowed,
            enableAutoDepthStencil: raw.EnableAutoDepthStencil !== 0,
            autoDepthStencilFormat: raw.AutoDepthStencilFormat,
            flags: raw.Flags,
            lockableBackBuffer: (raw.Flags & LOCKABLE_BACKBUFFER) !== 0,
            fullScreenRefreshRateInHz: raw.FullScreen_RefreshRateInHz,
            presentationInterval: raw.PresentationInterval,
        };
    };

    /**
     * Whether a full-screen back buffer is a size the display can be set to.
     * Windows refuses one that is not -- zero by zero among them, which only a
     * window can stand for -- and a program that asks for one goes another
     * way on the refusal (Wine's test_reset: 0x0, 32x32 and 801x600 are
     * D3DERR_INVALIDCALL). A windowed one is any size.
     *
     * @param {number} address
     */
    const fullScreenUnlikeAnyMode = address=>{
        const raw = fields.readStruct(address, PRESENT_PARAMETERS);
        if (raw.Windowed !== 0)
        {
            return false;
        }
        const width = raw.BackBufferWidth >>> 0;
        const height = raw.BackBufferHeight >>> 0;
        return !displayModes(screen()).some(mode=>mode.width === width && mode.height === height);
    };

    /**
     * What this version fills in on the way out: the size and format a zero
     * or unknown stood for, and the count a zero stood for.
     *
     * @param {number} address @param {any} parameters
     */
    const writePresentParameters = (address, parameters)=>{
        fields.writeStruct(address, PRESENT_PARAMETERS, {
            BackBufferWidth: parameters.backBufferWidth,
            BackBufferHeight: parameters.backBufferHeight,
            BackBufferFormat: parameters.backBufferFormat,
            BackBufferCount: parameters.backBufferCount || 1,
        });
    };

    /** @param {number} address @param {any} parameters */
    const writeAllPresentParameters = (address, parameters)=>{
        fields.writeStruct(address, PRESENT_PARAMETERS, {
            BackBufferWidth: parameters.backBufferWidth ?? 0,
            BackBufferHeight: parameters.backBufferHeight ?? 0,
            BackBufferFormat: parameters.backBufferFormat ?? 0,
            BackBufferCount: parameters.backBufferCount ?? 1,
            MultiSampleType: 0,
            MultiSampleQuality: 0,
            SwapEffect: parameters.swapEffect ?? 0,
            hDeviceWindow: parameters.hDeviceWindow ?? 0,
            Windowed: parameters.windowed === false ? 0 : 1,
            EnableAutoDepthStencil: parameters.enableAutoDepthStencil ? 1 : 0,
            AutoDepthStencilFormat: parameters.autoDepthStencilFormat ?? 0,
            Flags: parameters.flags ?? 0,
            FullScreen_RefreshRateInHz: 0,
            PresentationInterval: parameters.presentationInterval ?? 0,
        });
    };

    /**
     * D3DADAPTER_IDENTIFIER9, from what the assembling caller knows of the
     * hardware: the vendor, name and GUID every generation reports.
     *
     * @param {number} address @param {number} flags D3DENUM_*
     */
    const writeAdapterIdentifier = (address, flags)=>{
        const block = new Uint8Array(D3DADAPTER_IDENTIFIER9_FIELDS);
        /** @param {string} text @param {number} at @param {number} room */
        const ascii = (text, at, room)=>{
            for (let index = 0; index < Math.min(text.length, room - 1); index++)
            {
                block[at + index] = text.charCodeAt(index) & 0x7f;
            }
        };
        ascii(DISPLAY_DRIVER.file, D3DADAPTER_IDENTIFIER9.Driver, ADAPTER_STRING_LENGTH);
        ascii(VIDEO_ADAPTER_NAME, D3DADAPTER_IDENTIFIER9.Description, ADAPTER_STRING_LENGTH);
        ascii('\\\\.\\DISPLAY1', D3DADAPTER_IDENTIFIER9.DeviceName, 32);
        const view = new DataView(block.buffer);
        writeCard(block, D3DADAPTER_IDENTIFIER9.DriverVersion, card);
        view.setUint32(D3DADAPTER_IDENTIFIER9.WHQLLevel,
            (flags & D3DENUM_NO_WHQL_LEVEL) !== 0 ? 0 : 1, true);
        memory.writeMemory(address, block);
    };

    /**
     * The capability block. Zeroed first: the structure is long, a caller
     * allocates all of it, and every field has to read as something.
     *
     * @param {number} address @param {import('../d3d9/device.js').DeviceCaps} caps
     * @param {{ deviceType?: number, adapterOrdinal?: number }} [who]
     */
    const writeCaps = (address, caps, who = {})=>{
        memory.writeMemory(address, new Uint8Array(D3DCAPS9.SIZE));
        fields.writeStruct(address, D3DCAPS9, capabilityWords(caps, who), [...D3DCAPS9_FLOATS]);
    };

    /**
     * The modes the adapter offers in one format, in the order a program
     * walks them. This version enumerates per format, so the list is the
     * display's sizes and nothing else; a format the adapter does not show
     * has no modes.
     *
     * @param {number} format
     */
    const adapterModes = format=>(DISPLAY_MODE_FORMATS.has(format) ? displayModes(screen()) : []);

    /** @type {ReadonlySet<number>} the device types this version names */
    const DEVICE_TYPES = new Set(Object.values(D3DDEVTYPE));
    const VERTEX_PROCESSING = D3DCREATE.SOFTWARE_VERTEXPROCESSING
        | D3DCREATE.HARDWARE_VERTEXPROCESSING | D3DCREATE.MIXED_VERTEXPROCESSING;

    const rootMethods = {
        // Accepted and ignored: no software rasteriser is ever plugged in.
        RegisterSoftwareDevice: ()=>D3D_OK,
        GetAdapterCount: ()=>1,

        /** @param {any} root @param {number[]} args */
        GetAdapterIdentifier: (root, [adapter, flags, out])=>{
            if ((adapter >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeAdapterIdentifier(out, flags >>> 0);
            return D3D_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetAdapterModeCount: (root, [adapter, format])=>((adapter >>> 0) !== 0
            ? 0
            : adapterModes(format >>> 0).length),

        /** @param {any} root @param {number[]} args */
        EnumAdapterModes: (root, [adapter, format, mode, out])=>{
            const listed = adapterModes(format >>> 0)[mode >>> 0];
            if ((adapter >>> 0) !== 0 || out === 0 || !listed)
            {
                return D3DERR_INVALIDCALL;
            }
            fields.writeStruct(out, D3DDISPLAYMODE, {
                Width: listed.width,
                Height: listed.height,
                RefreshRate: listed.refresh,
                Format: format >>> 0,
            });
            return D3D_OK;
        },

        /** @param {any} root @param {number[]} args */
        GetAdapterDisplayMode: (root, [adapter, out])=>{
            if ((adapter >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeDisplayMode(out);
            return D3D_OK;
        },

        /** @param {any} root @param {number[]} args */
        CheckDeviceType: (root, [adapter, , adapterFormat, backBufferFormat, windowed])=>(
            (adapter >>> 0) !== 0
                ? D3DERR_INVALIDCALL
                : root.CheckDeviceType(adapterFormat >>> 0, backBufferFormat >>> 0,
                    (windowed >>> 0) !== 0)),

        /** @param {any} root @param {number[]} args */
        CheckDeviceFormat: (root, [adapter, , adapterFormat, usage, resourceType, format])=>(
            (adapter >>> 0) !== 0
                ? D3DERR_INVALIDCALL
                : root.CheckDeviceFormat(usage >>> 0, resourceType >>> 0, format >>> 0,
                    adapterFormat >>> 0)),

        /** @param {any} root @param {number[]} args */
        CheckDeviceMultiSampleType: (root, [adapter, , , , type, out])=>{
            if ((adapter >>> 0) !== 0)
            {
                return D3DERR_INVALIDCALL;
            }
            /** @type {{ qualityLevels?: number }} */
            const held = {};
            const hr = root.CheckDeviceMultiSampleType(type >>> 0, held);
            if (hr === D3D_OK && out !== 0)
            {
                fields.writeU32(out, held.qualityLevels ?? 1);
            }
            return hr;
        },

        /** @param {any} root @param {number[]} args */
        CheckDepthStencilMatch: (root, [adapter, , , targetFormat, depthFormat])=>(
            (adapter >>> 0) !== 0
                ? D3DERR_INVALIDCALL
                : root.CheckDepthStencilMatch(targetFormat >>> 0, depthFormat >>> 0)),

        /** @param {any} root @param {number[]} args */
        CheckDeviceFormatConversion: (root, [adapter, , source, target])=>(
            (adapter >>> 0) !== 0
                ? D3DERR_INVALIDCALL
                : root.CheckDeviceFormatConversion(source >>> 0, target >>> 0)),

        /** @param {any} root @param {number[]} args */
        GetDeviceCaps: (root, [adapter, deviceType, out])=>{
            if ((adapter >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            writeCaps(out, root.caps, { deviceType: deviceType >>> 0, adapterOrdinal: 0 });
            return D3D_OK;
        },

        // The display user32 names for every window; no second adapter has one.
        /** @param {any} root @param {number[]} args */
        GetAdapterMonitor: (root, [adapter])=>((adapter >>> 0) === 0 ? PRIMARY_MONITOR : 0),

        /** @param {any} root @param {number[]} args */
        CreateDevice: (root, args)=>createDevice(root, args, IID_IDirect3DDevice9),
    };

    /**
     * The device, made the way a program makes one. The adapter must be the
     * one there is, the type one this version names, and the behaviour must
     * name exactly one kind of vertex processing. A device made through
     * IDirect3D9Ex is Direct3D 9Ex's, whichever create made it.
     *
     * @param {any} root @param {number[]} args
     * @param {string} id  The interface the pointer handed back is.
     */
    const createDevice = (root, args, id)=>{
        const [adapter, deviceType, focus, behaviourFlags, parameters, out] = args;
        if (out === 0)
        {
            return D3DERR_INVALIDCALL;
        }
        const processing = (behaviourFlags >>> 0) & VERTEX_PROCESSING;
        if ((adapter >>> 0) !== 0 || !DEVICE_TYPES.has(deviceType >>> 0)
            || parameters === 0
            || processing === 0 || (processing & (processing - 1)) !== 0)
        {
            guest.setPtr(out, 0);
            return D3DERR_INVALIDCALL;
        }
        if (fullScreenUnlikeAnyMode(parameters))
        {
            guest.setPtr(out, 0);
            return D3DERR_INVALIDCALL;
        }
        const wanted = readPresentParameters(parameters, focus >>> 0);
        /** @type {{ device?: any }} */
        const held = {};
        const hr = root.CreateDevice(wanted, held, behaviourFlags >>> 0, {
            AdapterOrdinal: adapter >>> 0,
            DeviceType: deviceType >>> 0,
            hFocusWindow: focus >>> 0,
        }, exRoots.has(root));
        if (hr !== D3D_OK || !held.device)
        {
            guest.setPtr(out, 0);
            return hr;
        }
        writePresentParameters(parameters, wanted);
        parametersOf.set(held.device, wanted);
        madeBy.set(held.device, root);
        if (allocate)
        {
            /**
             * The lists the objects each run names go into, the device's own (`ring-names.js`).
             */
            const runObjects = /** @type {any[][]} */ ([]);
            /** A run of records but updates, made. @param {any} records */
            const taken = records=>{
                ringTally.finding();
                const objects = ringNames.of(D3D9_COMMANDS, records, runObjects);
                ringTally.making();
                let made;
                try
                {
                    made = held.device.commands(records, objects);
                }
                finally
                {
                    ringTally.handed();
                }
                if (shadow.stale())
                {
                    // A state block applied or a target set in the ring:
                    // the block is brought to what the blocks the run
                    // names hold and to the viewport, and the getters may
                    // read it again.
                    for (const object of objects)
                    {
                        if (stateBlocks.has(object))
                        {
                            shadow.remirror(touchedBy(object.record));
                        }
                    }
                    shadow.remirror({ viewport: true, scissor: true });
                    // And what a draw is checked against: the bindings
                    // the block set are the device's now.
                    shadow.settled();
                    shadow.fresh();
                }
                return made;
            };
            // Made before the interface is published, because publishing is
            // when the block's address is written one word past `this`.
            /** @type {ReturnType<typeof createShadow>} */
            const shadow = createShadow({
                ringBytes,
                allocate,
                free,
                guest: memory.guest,
                shared: memory.sharedMemory, placedRun: memory.placedRun,
                unpinRun: memory.unpinRun, ringMemory: memory.ringMemory,
                pumpMemory: memory.pumpMemory,
                outsideFrames: memory.outsideFrames,
                device: held.device,
                divergence,
                phases,
                // What the guest's GetRenderTarget and GetDepthStencilSurface
                // hand out: a surface the program was handed already, whose
                // pointer and count word are there to give.
                surfacePointer: surface=>(publisher.adapterFor(surface)?.pointers.size
                    ? publisher.publish(surface, surfaceInterfaces, IID_IDirect3DSurface9)
                    : 0),
                boundPointer: (place, object)=>handedPointer(object,
                    boundInterfaces(place, object)),
                countCell: surface=>publisher.countCell(surface),
                name: 'IDirect3DDevice9',
                commands: { take: records=>{
                    let left = shadow.updatesHeld();
                    let made = 0;
                    let rest = records;
                    for (; left > 0; left--)
                    {
                        const at = updateIn(rest);
                        if (at < 0)
                        {
                            break;
                        }
                        // cold: some tens in a frame of thousands of records.
                        made += at > 0 ? taken(rest.subarray(0, at)) : 0;
                        const all = walkWords(rest, NEAR);
                        const named = wordBase(rest) + (at + COMMAND.ARGS) / 4;
                        const from = publisher.objectAt(commandWord(all, named));
                        const into = publisher.objectAt(commandWord(all, named + 1));
                        const answer = held.device.UpdateTexture(from, into);
                        answer === D3D_OK || divergence?.('IDirect3DDevice9::UpdateTexture',
                            `answered in the guest, refused by the device (0x${
                                (answer >>> 0).toString(16)})`);
                        shadow.updatesMade(1);
                        made++;
                        rest = rest.subarray(at + UPDATE_BYTES); // cold: the same
                    }
                    return rest.byteLength > 0 ? made + taken(rest) : made;
                } },
            });
            shadows.set(held.device, shadow);
            // The last reference can be a resource's: the device's pointers end with it.
            held.device.whenGone = ()=>{
                shadow.close();
                publisher.unpublish(held.device);
            };
            held.device.guestState = ()=>shadow.address();
            // The device's count holds what is bound at a count of zero
            // until it is unbound, which may be a record in the ring.
            held.device.settleGuestRefs = ()=>shadow.sync('the device\'s count');
        }
        // The window is now this resolution; the reported screen is too.
        // Fullscreen, the device's window follows the mode, as the real
        // device moves it; windowed, the window is the program's own. The
        // window is kept for a later Reset, whose present parameters need
        // not repeat it.
        deviceWindow = (wanted.hDeviceWindow >>> 0) || (focus >>> 0);
        // A loss the focus window's hook makes is the guest's to see at once:
        // TestCooperativeLevel answers from the block while it says D3D_OK.
        const made = held.device;
        const lose = made.injectDeviceLoss?.bind(made);
        if (lose)
        {
            made.injectDeviceLoss = (/** @type {boolean | undefined} */ restorable)=>{
                lose(restorable);
                shadowOf(made)?.remirror();
            };
        }
        windowsOf.set(held.device, { focus: focus >>> 0,
            noWindowChanges: ((behaviourFlags >>> 0) & D3DCREATE_NOWINDOWCHANGES) !== 0,
            extended: held.device.extended === true });
        const taken = takeScreen(held.device, wanted, deviceWindow);
        const result = handBack(held.device, deviceInterfacesOf(held.device), id,
            out, D3DERR_OUTOFVIDEOMEMORY);
        if (result === D3D_OK)
        {
            lastDevice = held.device;
            devicePublished?.(fields.readU32(out));
        }
        return andThen(taken, ()=>result);
    };

    /** The roots Direct3DCreate9Ex made. @type {WeakSet<object>} */
    const exRoots = new WeakSet();

    /**
     * The modes an Ex enumeration lists: the display's sizes in the format
     * the filter names, the adapter's own format without one. Every mode is
     * progressive, so a filter asking for interlaced lines lists none.
     *
     * @param {number} filter
     */
    const filteredModes = filter=>{
        if (filter === 0)
        {
            return adapterModes(D3DFMT.X8R8G8B8);
        }
        const asked = fields.readStruct(filter, D3DDISPLAYMODEFILTER);
        return asked.ScanLineOrdering === D3DSCANLINEORDERING_INTERLACED
            ? []
            : adapterModes(asked.Format >>> 0);
    };

    /** IDirect3D9Ex's own slots. */
    const rootExMethods = {
        /** @param {any} root @param {number[]} args */
        GetAdapterModeCountEx: (root, [adapter, filter])=>((adapter >>> 0) !== 0
            ? 0
            : filteredModes(filter).length),
        /** @param {any} root @param {number[]} args */
        EnumAdapterModesEx: (root, [adapter, filter, mode, out])=>{
            const listed = (adapter >>> 0) === 0 ? filteredModes(filter)[mode >>> 0] : undefined;
            if (!listed || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            fields.writeStruct(out, D3DDISPLAYMODEEX, {
                Size: D3DDISPLAYMODEEX.SIZE,
                Width: listed.width,
                Height: listed.height,
                RefreshRate: listed.refresh,
                Format: filter === 0
                    ? D3DFMT.X8R8G8B8
                    : fields.readU32(filter + D3DDISPLAYMODEFILTER.Format),
                ScanLineOrdering: D3DSCANLINEORDERING_PROGRESSIVE,
            });
            return D3D_OK;
        },
        /** @param {any} root @param {number[]} args */
        GetAdapterDisplayModeEx: (root, [adapter, mode, rotation])=>((adapter >>> 0) !== 0
            ? D3DERR_INVALIDCALL
            : writeDisplayModeEx(mode, rotation)),
        /** @param {any} root @param {number[]} args */
        CreateDeviceEx: (root, args)=>{
            const [adapter, deviceType, focus, behaviourFlags, parameters, mode, out] = args;
            if (parameters !== 0 && !modeFits(parameters, mode))
            {
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return D3DERR_INVALIDCALL;
            }
            return createDevice(root,
                [adapter, deviceType, focus, behaviourFlags, parameters, out],
                IID_IDirect3DDevice9Ex);
        },
        // The one adapter's locally unique identifier: any value that is its
        // own, and stays so.
        /** @param {any} root @param {number[]} args */
        GetAdapterLUID: (root, [adapter, out])=>{
            if ((adapter >>> 0) !== 0 || out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            fields.writeU32(out, ADAPTER_LUID);
            fields.writeU32(out + 4, 0);
            return D3D_OK;
        },
    };

    /** Tells the taker the cursor the device holds, when it changed. */
    const tellCursor = cursor ? createCursorTeller(cursor, memory.guest) : ()=>{};

    // A device made without FPU_PRESERVE sets the calling thread's x87 as
    // Direct3D does, in the guest, before the method's trap (`fpu.js`).
    /** @type {Record<string, (builder: { trap: number }) => number>} */
    const fpuGuests = allocate ? Object.fromEntries(['CreateDevice', 'CreateDeviceEx'].map(name=>
        [name, (/** @type {{ trap: number }} */ { trap })=>placeCode(at=>fpuSetupCode(at, trap))]))
        : {};
    const rootInterfaces = [describe(IID_IDirect3D9, IDIRECT3D9_SLOTS, rootMethods, fpuGuests)];

    /**
     * The object Direct3DCreate9Ex hands back, which answers IDirect3D9 as
     * well; the plain one does not answer IDirect3D9Ex.
     *
     * @type {import('./com.js').InterfaceDescriptor[]}
     */
    const rootExInterfaces = [
        describe(IID_IDirect3D9Ex, [...IDIRECT3D9_SLOTS, ...IDIRECT3D9EX_SLOTS],
            { ...rootMethods, ...rootExMethods }, fpuGuests),
        ...frontOf(rootInterfaces, IID_IDirect3D9, IID_IDirect3D9Ex),
    ];

    /** @type {any} */
    let lastDevice = null;
    /**
     * Each device's present parameters, as it was created or last reset. @type {WeakMap<any, any>}
     */
    const parametersOf = new WeakMap();
    /** The present parameters of the device that presented last. @type {any} */
    let presenting = null;
    /** @type {WeakSet<any>} devices whose window has been told the mode at a first frame */
    const announced = new WeakSet();
    // The window the last device was created into. A Reset's present
    // parameters name it too, but not always -- a program may leave it zero --
    // and the window a reset leaves at the wrong size is one the program then
    // clips its cursor to.
    let deviceWindow = 0;

    const { fullScreen, windowsOf, takeScreen, showScreen } = createScreenState(
        { screen, resolution, focusWindows });

    /**
     * The device an implicit swap chain GetSwapChain handed out belongs to. @type {WeakMap<any,
     * any>}
     */
    const chainOwners = new WeakMap();

    return {
        drainRings: rings.drain,

        /**
         * Publishes the object Direct3DCreate9 hands back.
         *
         * @param {any} root  What graphics.create('d3d9') returned.
         */
        publishRoot: (/** @type {any} */ root)=>
            publisher.publish(root, rootInterfaces, IID_IDirect3D9),

        /**
         * What Direct3DCreate9Ex does with the object graphics.create('d3d9')
         * returned: an IDirect3D9Ex, through the pointer it was handed.
         *
         * @param {any} root  Null when this build has no Direct3D 9.
         * @param {number} out
         * @returns {number} HRESULT
         */
        publishRootEx: (/** @type {any} */ root, /** @type {number} */ out)=>{
            const at = wholeAddress(out);
            if (at === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!root)
            {
                guest.setPtr(at, 0);
                return D3DERR_NOTAVAILABLE;
            }
            exRoots.add(root);
            return handBack(root, rootExInterfaces, IID_IDirect3D9Ex, at);
        },

        /** What the device this program is drawing through has counted. */
        diagnostics: ()=>lastDevice?.diagnostics?.() ?? null,

        /**
         * What a live view reads of the device this program draws through
         * (`figures.js`), where it draws on this thread; null otherwise.
         *
         * @returns {import('../figures.js').FrameFigures | null}
         */
        figures: ()=>lastDevice?.figures?.() ?? null,

        /**
         * How Presents were paced (`createPresentQueue`): the interval and the
         * rate they were held to, and the mode the device asked for.
         */
        presentPacing: ()=>({ ...presents.diagnostics(),
            windowed: presenting ? Boolean(presenting.windowed) : null,
            askedHz: presenting ? presenting.fullScreenRefreshRateInHz >>> 0 : null }),

        /** What that device's program set in the guest, and the calls that never crossed. */
        shadow: ()=>{
            const figures = lastDevice ? shadowOf(lastDevice)?.diagnostics() : null;
            // cold: for a report.
            return figures ? { ...figures, levelLockTimes: lockTimes.lines(),
                lockTouches: touches?.lines() ?? null } : null;
        },

        /** The window the last picture shown went into, and whether full screen; or null. */
        presentedWindow: ()=>presentWindows.last(),

        /** For tests, which have no guest to call through. */
        interfaces: {
            root: rootInterfaces, device: deviceInterfaces, surface: surfaceInterfaces,
            texture: textureInterfaces, vertexBuffer: vertexBufferInterfaces,
            indexBuffer: indexBufferInterfaces, declaration: declarationInterfaces,
            vertexShader: vertexShaderInterfaces, pixelShader: pixelShaderInterfaces,
            stateBlock: stateBlockInterfaces, query: queryInterfaces,
            swapChain: swapChainInterfaces, rootEx: rootExInterfaces,
            deviceEx: exDeviceInterfaces, swapChainEx: exSwapChainInterfaces,
        },
    };
}
