/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectDraw's objects: a root, and what it makes in the crate's table (`table.js`, `surface.js`),
 * which keeps all that a program can observe of them.
 *
 * What is left here is what the crate knows nothing of: the cooperative window and the
 * application's activation, which Direct3D interface shares whose count, where the memory of a
 * surface comes from, and who is told of what happens to one.
 */

import { createRoom } from '../internal/room.js';
import {
    CLASS_E_NOAGGREGATION, DDERR_EXCLUSIVEMODEALREADYSET, DDERR_HWNDALREADYSET,
    DDERR_INVALIDMODE, DDERR_INVALIDPARAMS, DDERR_NOCOOPERATIVELEVELSET, DDERR_NOEXCLUSIVEMODE,
    DDERR_NOFOCUSWINDOW, DDERR_OUTOFMEMORY, DDERR_WRONGMODE, DDPF_PALETTEINDEXED8, DDPF_RGB,
    DDPF_STENCILBUFFER, DDPF_ZBUFFER, DDSCAPS_PRIMARYSURFACE, DDSCAPS_TEXTURE, DDSCL_ALLOWMODEX,
    DDSCL_ALLOWREBOOT, DDSCL_CREATEDEVICEWINDOW, DDSCL_EXCLUSIVE, DDSCL_FPUPRESERVE,
    DDSCL_FPUSETUP, DDSCL_FULLSCREEN, DDSCL_MULTITHREADED, DDSCL_NORMAL, DDSCL_SETDEVICEWINDOW,
    DDSCL_SETFOCUSWINDOW, DDSD_PIXELFORMAT, DD_OK, E_NOINTERFACE,
} from './constants.js';
import { Surface } from './surface.js';
import {
    AT, CLIP, DESK, HIGH, PALETTE, REF, paletteSize, Palette, Clipper,
} from './table.js';

/** A call's op, by the crate's numbers. */
const ROOT = Object.freeze({ CREATE: 0, LEVEL: 1, MODE: 2, INACTIVE: 4, RESTORE: 5, TOTALS: 6,
    NEXT: 7 });
const ROOT_GROUPS = Object.freeze(/** @type {Record<string, 1 | 2 | 4 | 7>} */ (
    { IDirectDraw: 1, IDirectDraw2: 2, IDirectDraw4: 4, IDirectDraw7: 7 }));
/** By the version an object was made through. @type {Record<number, string>} */
const GENERATION_OF = Object.freeze({ 1: 'IDirectDraw', 2: 'IDirectDraw2', 4: 'IDirectDraw4',
    7: 'IDirectDraw7' });
/** The interfaces of a DirectDraw object itself. */
const DDRAW_INTERFACES = Object.freeze(Object.values(GENERATION_OF));
/** The three Direct3D interfaces that predate IDirect3D7 and behave alike. */
const LEGACY_D3D = Object.freeze(new Set(['IDirect3D', 'IDirect3D2', 'IDirect3D3']));

/**
 * The pixel format of a depth buffer asked for by bit depth alone: sixteen is depth only,
 * thirty-two twenty-four bits of depth and eight of stencil, as the hardware of the era laid them
 * out.
 *
 * @param {number} bitDepth @returns {import('./structs.js').PixelFormatFields}
 */
export function depthFormatForDepth(bitDepth){
    const stencil = bitDepth === 32 ? 8 : 0;
    return {
        size: 0x20,
        // A format with stencil says so: a program picks its depth buffer by the flag.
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
 * The pixel format a display depth means, which is what a primary surface - and a surface whose
 * description carried none - is made with. Null for a depth that is no mode here.
 *
 * @param {number} bitCount @returns {import('./structs.js').PixelFormatFields | null}
 */
export function pixelFormatForDepth(bitCount){
    const format = { size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount, redMask: 0, greenMask: 0,
        blueMask: 0, alphaMask: 0 };
    switch (bitCount)
    {
        case 8:
            return { ...format, flags: DDPF_RGB | DDPF_PALETTEINDEXED8 };
        case 16:
            return { ...format, redMask: 0xf800, greenMask: 0x07e0, blueMask: 0x001f };
        case 32:
            return { ...format, redMask: 0xff0000, greenMask: 0x00ff00, blueMask: 0x0000ff };
        default:
            return null;
    }
}

/** @typedef {import('./surface.js').Rect} Rect */
/** @typedef {import('./surface.js').SurfaceRequest} SurfaceRequest */
/** @typedef {import('./surface.js').PixelWatcher} PixelWatcher */
/** @typedef {import('./surface.js').DcAttributes} DcAttributes */
/** @typedef {import('./surface.js').Owner} Owner */
/** @typedef {import('./table.js').DirectDrawTable} DirectDrawTable */

/**
 * @typedef {Object} DirectDrawOptions
 * @property {DirectDrawTable} table  The process's, which every root of it shares.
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
 * A DirectDraw object.
 *
 * @param {DirectDrawOptions} options
 */
export function createDirectDraw(options){
    const { table } = options;
    const { native, head } = table;
    const storage = createRoom({ allocate: options.allocate, free: options.free,
        lost: detail=>options.divergence?.('DirectDraw', detail, 'loss') });
    const { allocate, free } = storage;
    const nativeMode = { width: options.screenWidth ?? 640, height: options.screenHeight ?? 480 };
    const seed = GENERATION_OF[options.version ?? 7];

    /**
     * Who draws against a depth buffer somewhere else - a Direct3D device, on the GPU - and so must
     * hear of a fill of its memory.
     *
     * @type {Set<(surface: Surface, rect: Rect | null, value: number) => void>}
     */
    const depthFillWatchers = new Set();
    /**
     * Who draws into a surface on the GPU and fills it there itself: a colour fill handed to one is
     * no read-back, fill and upload again.
     *
     * @type {Set<(surface: Surface, rect: Rect | null, value: number) => boolean>}
     */
    const colorFillWatchers = new Set();
    /**
     * Who keeps a surface's pixels somewhere other than its guest bytes, and so is asked for them
     * before they are read and told when the program wrote them.
     *
     * @type {Set<PixelWatcher>}
     */
    const pixelWatchers = new Set();

    /** The interfaces handed out, by name. @type {Map<string, { id: string, generation: string }>} */
    const published = new Map([[seed, { id: seed, generation: seed }]]);
    /**
     * Which generation the older Direct3D interfaces are bound to. Chosen by the first query for
     * one and never revisited.
     *
     * @type {string | null}
     */
    let legacyD3dGeneration = null;

    // The window side of the cooperative level: the crate knows that the screen is held.
    let cooperativeLevel = 0;
    let cooperativeWindow = 0;
    /** The window DDSCL_SETFOCUSWINDOW named, until normal mode. */
    let focusWindow = 0;
    /** The window DirectDraw made for the device (DDSCL_CREATEDEVICEWINDOW). */
    let deviceWindow = 0;
    /**
     * Whether the first generation's SetCooperativeLevel has succeeded on this object: from then on
     * no generation's normal level puts the mode back (Wine's test_coop_level_versions).
     */
    let levelOfFirst = false;
    /**
     * Whether the window the screen is held through has lost the activation to another thread's
     * window: the application is still the active one, and the screen is not this object's all the
     * same (Wine's test_lost_device).
     */
    let windowInactive = false;
    /** Whether this object set a mode it has not put back since (`modeSet`), and its rate. */
    let modeSet = false;
    let refreshRate = 0;
    /**
     * The mode of an object gone, whose row is another's: one it left set is put back after.
     *
     * @type {{ width: number, height: number, bitCount: number } | null}
     */
    let last = null;
    let destroyed = false;
    /** Told as the last reference goes. @type {(() => void) | null} */
    let tellGone = null;

    const made = table.making(()=>native.dd_root(head, 0, ROOT.CREATE, options.version ?? 7,
        nativeMode.width, nativeMode.height, options.emulated ? 1 : 0, table.out, table.hi, -1));
    if (made !== DD_OK)
    {
        throw new Error(`no DirectDraw object: 0x${made.toString(16)}`);
    }
    const root = table.answered();
    const row = table.rowsOf(root);
    const offset = table.offsetOf(root);
    /** @param {number} op */
    const call = (op, a = 0, b = 0, c = 0)=>native.dd_root(head, root, op, a, b, c, 0, table.out,
        table.hi, -1) >>> 0;
    const mode = ()=>({ ...last ?? { width: row[offset + AT.W], height: row[offset + AT.H],
        bitCount: row[offset + AT.MODE] }, refreshRate });
    /** What the crate totals of its surfaces, at the desk: its count, the primary, the bytes. */
    const totals = (/** @type {number} */ index)=>{
        call(ROOT.TOTALS);
        return table.words[DESK.OUT / 4 + index] >>> 0;
    };

    /** @returns {boolean} */
    const exclusive = ()=>(cooperativeLevel & DDSCL_EXCLUSIVE) !== 0;
    /** Whether the screen is out of this object's hands: exclusive, and in the background. */
    const screenWithheld = ()=>exclusive()
        && (options.application?.deactivated() === true || windowInactive);

    /** The deactivations counted when this object last looked. */
    let deactivationsSeen = options.application?.deactivations() ?? 0;
    /**
     * The display's size as this object last knew it: a mode it sets is the display's from then on,
     * before the display has been told.
     */
    let screenSeen = { ...nativeMode };
    /**
     * Takes up a size the display was set to by someone else: the mode is the display's, and its
     * memory is taken back from this object's surfaces as from those of the one that set it (Wine's
     * test_coop_level_mode_set).
     */
    const noticeScreen = ()=>{
        const screen = options.screenMode?.();
        if (screen && (screen.width !== screenSeen.width || screen.height !== screenSeen.height))
        {
            setMode(screen.width, screen.height, 32, 0);
        }
    };
    /**
     * A change of size or depth takes the display's memory back from every surface; the mode
     * already in effect takes nothing.
     *
     * @param {number} width @param {number} height @param {number} bitCount @param {number} rate
     */
    const setMode = (width, height, bitCount, rate)=>{
        screenSeen = { width, height };
        refreshRate = rate;
        if (destroyed)
        {
            last = { width, height, bitCount };
            return DD_OK;
        }
        return call(ROOT.MODE, width, height, bitCount);
    };
    /**
     * Brings the surfaces up to what the application's activation has done since they were last
     * looked at: every deactivation while this object held the screen took its video memory. Asked
     * on every call that can find a surface lost, because nothing tells this layer when it happens.
     */
    const notice = ()=>{
        noticeScreen();
        const count = options.application?.deactivations() ?? 0;
        const took = count !== deactivationsSeen && exclusive();
        deactivationsSeen = count;
        const withheld = screenWithheld() ? 1 : 0;
        if (took)
        {
            call(ROOT.INACTIVE, 1);
        }
        if (row[offset + AT.INACTIVE] !== withheld)
        {
            call(ROOT.INACTIVE, withheld, 1);
        }
    };

    /** @param {string} generation */
    const countOf = generation=>(destroyed ? 0
        : native.dd_ref(head, root, REF.COUNT, ROOT_GROUPS[generation] ?? 0));
    /** @param {string} generation */
    const addRef = generation=>(destroyed ? 0
        : native.dd_ref(head, root, REF.ADD, ROOT_GROUPS[generation] ?? 0));
    /** @param {string} generation */
    const release = generation=>{
        if (destroyed)
        {
            return 0;
        }
        const left = native.dd_ref(head, root, REF.RELEASE, ROOT_GROUPS[generation] ?? 0);
        table.settle();
        return left;
    };
    /** Whether the last of its references has gone, a surface's included. */
    const look = ()=>{
        if (!destroyed && native.dd_ref(head, root, REF.ALL, 0) <= 0)
        {
            keepMode();
            destroyed = true;
            table.roots.splice(table.roots.indexOf(look), 1);
            tellGone?.();
        }
    };
    table.roots.push(look);
    const keepMode = ()=>{
        const { width, height, bitCount } = mode();
        last ??= { width, height, bitCount };
    };
    table.objects.set(root, { end: keepMode });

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
                .find(generation=>countOf(generation) > 0) ?? seed;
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

    /** @type {Owner} */
    const owner = {
        get directDraw(){
            return directDraw;
        },
        countOf: options.surfaceCountOf,
        refusal: options.surfaceRefusal,
        supports: options.surfaceSupports,
        gamma: options.gamma,
        ended(surface){
            if (surface.buffer === 0)
            {
                // Never given its memory: the creation it was of was refused.
                return;
            }
            if ((surface.caps & DDSCAPS_PRIMARYSURFACE) !== 0)
            {
                if (surface.word(AT.GAMMA_SET) !== 0)
                {
                    options.gamma?.set(surface, null);
                }
                noticeScreen();
                options.onPrimaryGone?.({ window: cooperativeWindow, mode: mode() });
            }
            for (const watcher of pixelWatchers)
            {
                watcher.freed?.(surface.buffer, surface);
            }
            if (!surface.programMemory)
            {
                free(surface.buffer);
            }
        },
        written(surface){
            for (const watcher of pixelWatchers)
            {
                watcher.written(surface);
            }
        },
        current(surface){
            /** @type {Promise<void>[] | null} */
            let pending = null;
            for (const watcher of pixelWatchers)
            {
                const answer = watcher.readBack(surface);
                if (answer !== null)
                {
                    (pending ??= []).push(answer);
                }
            }
            return pending && Promise.all(pending).then(()=>undefined);
        },
        shown: surface=>options.onPresent?.(surface, cooperativeWindow, exclusive()),
        depthFilled(surface, rect, value){
            for (const watcher of depthFillWatchers)
            {
                watcher(surface, rect, value);
            }
        },
        colorFilled(surface, rect, value){
            for (const watcher of colorFillWatchers)
            {
                if (watcher(surface, rect, value))
                {
                    return true;
                }
            }
            return false;
        },
        notice,
        createDc: options.createDc ?? noDcs(),
        releaseDc: options.releaseDc ?? (()=>{}),
        free,
    };

    /** Each surface of a creation its memory, or none of them. @param {number} front */
    const placed = front=>{
        const all = [new Surface(table, front, owner)];
        while (call(ROOT.NEXT, all[all.length - 1].id) === DD_OK)
        {
            all.push(new Surface(table, table.answered(), owner));
        }
        const given = storage.whole(()=>{
            for (const one of all)
            {
                if (one.buffer === 0)
                {
                    const at = allocate(one.word(AT.LENGTH));
                    native.dd_place(head, one.id, 0, at | 0, Math.floor(at / HIGH) | 0);
                }
            }
            return true;
        }, false, 'a surface');
        if (!given)
        {
            // What was given back is no surface's to give again.
            all.forEach(one=>native.dd_place(head, one.id, 0, 0, 0));
            all[0].release();
        }
        return given ? all[0] : null;
    };

    /**
     * @param {SurfaceRequest | null} request
     * @param {{ version?: 1 | 2 | 4 | 7, outer?: number }} [callOptions]
     * @returns {{ hr: number, surface: Surface | null }}
     */
    const createSurface = (request, { version = 7, outer = 0 } = {})=>{
        notice();
        // Aggregation is refused before the cooperative level is looked at, and that before the
        // descriptor.
        if (outer || !request)
        {
            return { hr: outer ? CLASS_E_NOAGGREGATION
                : row[offset + AT.LEVEL] === 0 ? DDERR_NOCOOPERATIVELEVELSET
                    : DDERR_INVALIDPARAMS, surface: null };
        }
        // A texture in a format the device does not offer is the emulation's (Wine's
        // test_unsupported_formats).
        const unsupported = (request.caps & DDSCAPS_TEXTURE) !== 0
            && (request.flags & DDSD_PIXELFORMAT) !== 0 && request.pixelFormat
            && options.textureFormat && !options.textureFormat(request.pixelFormat) ? 1 : 0;
        table.putDescriptor(request, version);
        const hr = table.making(()=>native.dd_create(head, root, version, 0, unsupported,
            table.main, table.hi, -1, 0, 0, 0, table.out, table.hi, -1));
        const surface = hr === DD_OK ? placed(table.answered()) : null;
        return { hr: hr === DD_OK && !surface ? DDERR_OUTOFMEMORY : hr, surface };
    };

    const directDraw = {
        get destroyed(){
            return destroyed;
        },
        /**
         * Has `told` called as the last reference goes, a device's or a buffer's included.
         *
         * @param {() => void} told
         */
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
         * The window the screen is held through lost the activation, or regained it. Losing it
         * takes the screen's memory, as the application's deactivation does.
         *
         * @param {boolean} inactive
         */
        setWindowInactive(inactive){
            notice();
            windowInactive = inactive;
            call(ROOT.INACTIVE, screenWithheld() ? 1 : 0, inactive ? 0 : 1);
        },
        /** Whether the object was made without hardware (DDCREATE_EMULATIONONLY). */
        get emulated(){
            return options.emulated === true;
        },
        /** Whether the object was made with the hardware alone (DDCREATE_HARDWAREONLY). */
        get hardwareOnly(){
            return options.hardwareOnly === true;
        },
        /**
         * The bytes its surfaces in video memory take, which the memory a program is told is free
         * goes down by (Wine's test_create_surface_pitch).
         */
        get videoBytes(){
            const low = totals(2);
            return low + (table.words[DESK.OUT / 4 + 3] >>> 0) * HIGH;
        },
        get surfaceCount(){
            return totals(0);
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
            return countOf(generation);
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
            // A deactivation while the screen was held is settled before the level changes, and one
            // before it was taken is not this level's.
            notice();
            if ((flags & DDSCL_EXCLUSIVE) !== 0 && !exclusive())
            {
                windowInactive = false;
            }
            cooperativeLevel = flags >>> 0;
            cooperativeWindow = window;
            if ((flags & DDSCL_EXCLUSIVE) === 0)
            {
                focusWindow = 0;
                deviceWindow = 0;
            }
            return call(ROOT.LEVEL, flags, putsModeBack ? 1 : 0);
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
            notice();
            if (exclusive())
            {
                return screenWithheld() ? DDERR_NOEXCLUSIVEMODE : DD_OK;
            }
            return heldElsewhere ? DDERR_EXCLUSIVEMODEALREADYSET : DD_OK;
        },

        createSurface,

        get displayMode(){
            noticeScreen();
            return mode();
        },
        /** The mode as this object set it, before the display has been told. */
        get ownMode(){
            return mode();
        },
        /** Whether this object set a mode it has not put back (RestoreDisplayMode). */
        get modeSet(){
            return modeSet;
        },
        /**
         * @param {number} width @param {number} height @param {number} bitCount
         * @param {number} [rate]
         */
        setDisplayMode(width, height, bitCount, rate = 0){
            // A zero extent is accepted and changes nothing. No cooperative level is needed.
            if (!(width > 0) || !(height > 0))
            {
                return DD_OK;
            }
            if (pixelFormatForDepth(bitCount) === null)
            {
                return DDERR_INVALIDMODE;
            }
            noticeScreen();
            const hr = setMode(width, height, bitCount, rate);
            modeSet ||= hr === DD_OK;
            return hr;
        },
        /** The registry's mode back, read now: what the display was last told to keep. */
        restoreDisplayMode(){
            noticeScreen();
            const registry = options.registryMode?.() ?? nativeMode;
            modeSet = false;
            return setMode(registry.width, registry.height, 32, 0);
        },

        /**
         * @param {number} paletteCaps
         * @param {ArrayLike<number>} entries
         * @param {{ version?: 1 | 2 | 4 | 7, outer?: number }} [callOptions]
         * @returns {{ hr: number, palette: Palette | null }}
         */
        createPalette(paletteCaps, entries, { version = 7, outer = 0 } = {}){
            const count = Math.min(entries.length, paletteSize(paletteCaps));
            const hr = table.making(()=>{
                for (let index = 0; index < count; index++)
                {
                    table.words[index] = entries[index];
                }
                return native.dd_palette(head, root, PALETTE.CREATE, paletteCaps, count, version,
                    outer ? 1 : 0, table.main, table.hi, -1, table.out, table.hi, -1);
            });
            return { hr, palette: hr === DD_OK ? new Palette(table, table.answered()) : null };
        },

        /**
         * A clipper is the one child that does not tie itself to the object that made it:
         * DirectDraw hands one out with no DirectDraw object at all.
         *
         * @param {number} flags @param {{ outer?: number }} [callOptions]
         * @returns {{ hr: number, clipper: Clipper | null }}
         */
        createClipper(flags, { outer = 0 } = {}){
            const hr = table.making(()=>native.dd_clip(head, 0, CLIP.CREATE, outer ? 1 : 0,
                table.out, table.hi, -1));
            return { hr, clipper: hr === DD_OK ? new Clipper(table, table.answered()) : null };
        },

        /** Every surface that can come back does; the first that cannot is what is answered. */
        restoreAllSurfaces(){
            notice();
            return screenWithheld() ? DDERR_WRONGMODE : call(ROOT.RESTORE);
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
            /** @type {Surface[]} */
            const all = [];
            for (const one of table.objects.values())
            {
                if (one instanceof Surface && one.owner === owner)
                {
                    all.push(one);
                }
            }
            return all;
        },

        /** @returns {Surface | null} the primary surface, if a program has made one */
        primarySurface(){
            return /** @type {Surface | null} */ (table.at(totals(1)));
        },

        /** @param {number} handle @returns {Surface | null} the surface a DC was taken on */
        surfaceWithDc(handle){
            return directDraw.allSurfaces().find(one=>one.dc === handle >>> 0) ?? null;
        },
    };
    return directDraw;
}

/** Handles for a build with no GDI, each another. */
function noDcs(){
    let last = 0x1000;
    return ()=>(last += 4);
}
