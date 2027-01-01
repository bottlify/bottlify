/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two halves of a Direct3D 7 object whose devices draw somewhere else:
 * the recorded object the program's DirectDraw object hands out, and the
 * played object that draws, over stand-ins of that DirectDraw object's
 * surfaces.
 *
 * A Direct3D 7 device draws into and samples DirectDraw surfaces, which are
 * another model's objects: the program locks, blits and flips them through
 * DirectDraw, and the device learns of it by asking them -- their address,
 * their uniqueness value, their colour key, the depth buffer attached. So a
 * surface crosses by number, described when a device first meets it and
 * again before a call that reads it once anything it is asked changed, and
 * its bytes go ahead of the draw that samples it once its uniqueness value
 * says the program wrote them; a vertex buffer's go with its unlock, as any
 * buffer's do, and an index array's with the draw that names it. What DirectDraw tells a device
 * -- a depth fill, a target written, a target about to be read -- reaches the
 * played one as calls, and a frame is shown from the address a flip puts on
 * the screen by a present the played side paces.
 */

import { createDirect3D7 } from '../d3d7/device.js';
import { D3D_OK, DDERR_NOTFOUND } from '../d3d7/constants.js';
import { DDCKEY_SRCBLT, DDSCAPS_TEXTURE, DDSCAPS_ZBUFFER } from '../ddraw/constants.js';
import { createRecording, playedInPlace } from './replay.js';
import { spentOnceSent } from '../internal/recorded.js';

/** The calls whose answer only the renderer has. */
const ANSWERED = new Set(['diagnostics', 'idle', 'ReadBack']);

/** The device calls before which the surfaces it reads are brought up to date. */
const READS_SURFACES = new Set(['Clear', 'DrawPrimitive', 'DrawIndexedPrimitive',
    'DrawPrimitiveVB', 'DrawIndexedPrimitiveVB']);

/**
 * What both sides make: the Direct3D 7 object over a DirectDraw object, and
 * the calls that describe that object's surfaces to the side that has only
 * stand-ins of them.
 *
 * @param {any} ddraw
 * @param {import('../d3d7/device.js').RenderServices} services
 * @param {ReturnType<typeof createStandIns> | null} [surfaces]  the played side's
 */
export function direct3D7Root(ddraw, services, surfaces = null){
    return {
        ...createDirect3D7(ddraw, services),
        /** @param {SurfaceDescription} description */
        DescribeSurface: description=>surfaces?.describe(description),
        /** @param {any} surface @param {SurfaceDescription} description */
        UpdateSurface: (surface, description)=>{
            surfaces?.update(surface, description);
        },
    };
}

/**
 * @typedef {Object} SurfaceDescription
 * @property {number} width
 * @property {number} height
 * @property {number} caps
 * @property {any} pixelFormat
 * @property {boolean} palette
 * @property {number} mipMapCount
 * @property {{ buffer: number, width: number, height: number, pitch: number,
 *     bytesPerPixel: number, uniqueness: number }[]} levels  the surface and each of its
 *     mip levels
 * @property {number | null} colorKey  the source blit key's low colour
 * @property {any} depth  the depth buffer attached, a surface already described
 * @property {{ top: any, level: number } | null} within  the texture it is a level of,
 *     already described
 */

/**
 * The depth buffer attached to a surface, without the reference the walk takes.
 *
 * @param {any} surface
 */
function depthOf(surface){
    const found = surface.getAttachedSurface?.(DDSCAPS_ZBUFFER);
    if (!found || found.hr !== D3D_OK || !found.surface)
    {
        return null;
    }
    found.surface.release();
    return found.surface;
}

/** @param {any} surface @returns {any[]} the surface and its mip levels */
function levelsOf(surface){
    const levels = [];
    for (let level = surface; level && levels.length < Math.max(1, surface.mipMapCount);
        level = level.mipNext)
    {
        levels.push(level);
    }
    return levels;
}

const NO_KEY = Object.freeze({ hr: DDERR_NOTFOUND, key: null });
const NO_DEPTH = Object.freeze({ hr: DDERR_NOTFOUND, surface: null });

/** A stand-in, of a surface or of a level of one, as its last description says. */
class StandIn {
    #watchers;
    buffer = 0;
    width = 0;
    height = 0;
    pitch = 0;
    bytesPerPixel = 0;
    uniqueness = 0;
    /** @type {StandIn | null} */
    mipNext = null;
    caps = 0;
    /** @type {any} */
    pixelFormat = {};
    /** @type {object | null} */
    palette = null;
    mipMapCount = 1;
    /** What it answers of its key and its depth buffer, made as it is described: every draw
     * asks. @type {{ hr: number, key: { low: number, high: number } | null }} */
    keyed = NO_KEY;
    /** @type {{ hr: number, surface: any }} */
    attached = NO_DEPTH;
    destroyed = false;

    /**
     * @param {ReadonlySet<{ freed?: (buffer: number, surface: object) => void }>} watchers
     * @param {StandIn | null} mipAbove
     */
    constructor(watchers, mipAbove){
        this.#watchers = watchers;
        this.mipAbove = mipAbove;
    }

    uniquenessValue(){
        return this.uniqueness;
    }

    // The program's references are the surface's own, on the other side: `gone` ends this one.
    addRef(){
        return 1;
    }

    release(){
        return 1;
    }

    /** The surface is gone. What the recording tells it (`tell`). */
    gone(){
        this.destroyed = true;
        for (const watcher of this.#watchers)
        {
            watcher.freed?.(this.buffer, this);
        }
    }

    /** @param {number} which */
    getColorKey(which){
        return which === DDCKEY_SRCBLT ? this.keyed : NO_KEY;
    }

    getAttachedSurface(){
        return this.attached;
    }
}

/**
 * The played side's surfaces: a stand-in for each one described, with what a
 * Direct3D 7 device asks of a surface, kept as the description last said. Its
 * pixels the device reads in the program's memory, where they lie.
 */
export function createStandIns(){
    /** @param {any} level @param {SurfaceDescription['levels'][number]} described */
    const setLevel = (level, described)=>{
        level.buffer = described.buffer;
        level.width = described.width;
        level.height = described.height;
        level.pitch = described.pitch;
        level.bytesPerPixel = described.bytesPerPixel;
        level.uniqueness = described.uniqueness;
    };
    /**
     * Who hears of a surface gone, as DirectDraw tells a device (`PixelWatcher`).
     *
     * @type {Set<{ freed?: (buffer: number, surface: object) => void }>}
     */
    const watchers = new Set();
    /** @param {any} surface @param {SurfaceDescription} description */
    const apply = (surface, description)=>{
        surface.width = description.width;
        surface.height = description.height;
        surface.caps = description.caps;
        surface.pixelFormat = description.pixelFormat;
        surface.palette = description.palette ? {} : null;
        surface.mipMapCount = description.mipMapCount;
        const { colorKey, depth } = description;
        surface.keyed = colorKey === null ? NO_KEY
            : { hr: D3D_OK, key: { low: colorKey, high: colorKey } };
        surface.attached = depth ? { hr: D3D_OK, surface: depth } : NO_DEPTH;
        /** @type {any} */
        let at = surface;
        description.levels.forEach((described, index)=>{
            if (index > 0)
            {
                at.mipNext ??= new StandIn(watchers, at);
                at = at.mipNext;
                // As its texture's are, until it is described for itself.
                at.caps = surface.caps;
                at.pixelFormat = surface.pixelFormat;
            }
            setLevel(at, described);
        });
    };
    return {
        /** @param {SurfaceDescription} description */
        describe(description){
            const { within } = description;
            let surface = within ? within.top : new StandIn(watchers, null);
            for (let above = within?.level ?? 0; above > 0; above--)
            {
                surface = surface.mipNext;
            }
            apply(surface, description);
            return surface;
        },
        update: apply,
        /** @param {{ freed?: (buffer: number, surface: object) => void }} watcher */
        watchPixels(watcher){
            watchers.add(watcher);
            return ()=>{
                watchers.delete(watcher);
            };
        },
    };
}

/**
 * The Direct3D 7 object the program's DirectDraw object hands out: every
 * call on it and on the devices and buffers it makes made on objects with no
 * renderer behind them, and sent.
 *
 * @param {any} ddraw  the DirectDraw model root
 * @param {import('../d3d7/device.js').RenderServices & { guest:
 *     import('../../../system/port.js').Port,
 *     holdPages?: import('./fence.js').PageHold['hold'], gone?: () => void }} services  what
 *     the device would be given; its backend is not used, and its presenter is told the
 *     addresses the played side draws into. `holdPages`, where the transport lends
 *     (`createRecording`); `gone`, told as the DirectDraw object goes
 * @param {import('./replay.js').Transport} transport
 * @returns {any}
 */
export function recordedDirect3D7(ddraw, services, transport){
    const { guest, presenter } = services;
    /** @type {ReturnType<typeof createRecording> | null} */
    let recording = null;
    // The device's own allocations, a vertex buffer's, are made through the
    // DirectDraw object; the played side is handed the same addresses.
    const seen = Object.create(ddraw);
    seen.allocateStorage = (/** @type {number} */ bytes)=>{
        const address = ddraw.allocateStorage(bytes);
        recording?.allocated(address, bytes);
        return address;
    };
    seen.freeStorage = (/** @type {number} */ address)=>{
        /** @type {NonNullable<typeof recording>} */ (recording).freed(address,
            ()=>ddraw.freeStorage(address));
    };
    const root = direct3D7Root(seen, services.rust
        ? { guest, rust: true, divergence: services.divergence } : { guest });
    recording = createRecording({
        root,
        guest,
        holdPages: services.holdPages,
        transport,
        answered: (_, name)=>ANSWERED.has(name),
        answers: ANSWERED,
    });
    const live = recording;
    const recorded = live.root;
    if (services.gone)
    {
        ddraw.whenGone(services.gone);
    }

    /** @param {number} address @param {number} length */
    const ship = (address, length)=>{
        if (length > 0)
        {
            live.read(address, length);
        }
    };

    /**
     * What a surface was last described as (`tells`), and the levels whose bytes went as a
     * texture's: each one's address and the count of its changes then.
     *
     * @type {WeakMap<any, { format: any, said: number[], sent: number[] }>}
     */
    const known = new WeakMap();
    /**
     * The surfaces described that are gone, the played side to be told: one may go within a
     * recorded call, as a target let go of by the next, whose record is not whole then.
     *
     * @type {any[]}
     */
    const gone = [];
    const tellGone = ()=>{
        for (let at = 0; at < gone.length; at++)
        {
            live.tell(gone[at], 'gone');
        }
        gone.length = 0;
    };

    /** Each depth buffer met, by the order it was met. @type {WeakMap<any, number>} */
    const depths = new WeakMap();
    let depthsMet = 0;
    /** @param {any} depth  a depth buffer or null @returns {number} */
    const numberOf = depth=>{
        if (!depth)
        {
            return -1;
        }
        let number = depths.get(depth);
        if (number === undefined)
        {
            number = depthsMet++;
            depths.set(depth, number);
        }
        return number;
    };
    /** @param {number[]} list @param {number} at @param {number} value @returns {boolean} */
    const put = (list, at, value)=>{
        const other = list[at] !== value;
        list[at] = value;
        return other;
    };
    /**
     * Whether a description says other than `said`, which then says it: everything in it but
     * the format, compared in place, since every draw asks it of what it reads.
     *
     * @param {number[]} said @param {any} surface @param {any} depth @returns {boolean}
     */
    const tells = (said, surface, depth)=>{
        let other = put(said, 0, surface.width);
        other = put(said, 1, surface.height) || other;
        other = put(said, 2, surface.caps) || other;
        other = put(said, 3, surface.palette === null ? 0 : 1) || other;
        other = put(said, 4, surface.mipMapCount) || other;
        other = put(said, 5, surface.getColorKey(DDCKEY_SRCBLT).key?.low ?? -1) || other;
        other = put(said, 6, numberOf(depth)) || other;
        let at = 7;
        const levels = Math.max(1, surface.mipMapCount);
        for (let level = surface, k = 0; level && k < levels; level = level.mipNext, k++)
        {
            other = put(said, at++, level.buffer) || other;
            other = put(said, at++, level.uniquenessValue()) || other;
            other = put(said, at++, level.pitch) || other;
        }
        other ||= said.length !== at;
        said.length = at;
        return other;
    };

    /** The texture a surface is a level of. @param {any} surface */
    const withinOf = surface=>{
        let top = surface;
        let level = 0;
        while (top.mipAbove)
        {
            top = top.mipAbove;
            level++;
        }
        return level > 0 ? { top, level } : null;
    };

    /** @param {any} surface @param {any} depth @returns {SurfaceDescription} */
    const describe = (surface, depth)=>({
        width: surface.width,
        height: surface.height,
        caps: surface.caps,
        pixelFormat: { ...surface.pixelFormat },
        palette: surface.palette !== null,
        mipMapCount: surface.mipMapCount,
        levels: levelsOf(surface).map(level=>({ buffer: level.buffer, width: level.width,
            height: level.height, pitch: level.pitch, bytesPerPixel: level.bytesPerPixel,
            uniqueness: level.uniquenessValue() })),
        colorKey: surface.getColorKey(DDCKEY_SRCBLT).key?.low ?? null,
        depth,
        within: withinOf(surface),
    });

    /**
     * Brings the played side's stand-in of a surface up to date with it, and
     * its depth buffer's first.
     *
     * @param {any} surface
     */
    const ensure = surface=>{
        tellGone();
        const depth = (surface.caps & DDSCAPS_ZBUFFER) === 0 ? depthOf(surface) : null;
        if (depth)
        {
            ensure(depth);
        }
        const within = withinOf(surface);
        if (within)
        {
            ensure(within.top);
        }
        const last = known.get(surface);
        if (!last)
        {
            recorded.DescribeSurface(describe(surface, depth));
            live.adopt(surface);
            /** @type {number[]} */
            const said = [];
            tells(said, surface, depth);
            known.set(surface, { format: surface.pixelFormat, said, sent: [] });
            return;
        }
        if (tells(last.said, surface, depth) || last.format !== surface.pixelFormat)
        {
            recorded.UpdateSurface(surface, describe(surface, depth));
            last.format = surface.pixelFormat;
        }
    };

    /**
     * A texture's levels the program wrote since they last went, sent: a
     * renderer takes a texture's bytes at the first draw that samples it.
     *
     * @param {any} surface
     */
    const shipTexture = surface=>{
        ensure(surface);
        const { sent } = /** @type {{ sent: number[] }} */ (known.get(surface));
        const levels = Math.max(1, surface.mipMapCount);
        for (let level = surface, k = 0; level && k < levels; level = level.mipNext, k++)
        {
            const moved = put(sent, 2 * k, level.buffer);
            if (put(sent, 2 * k + 1, level.uniquenessValue()) || moved)
            {
                ship(level.buffer, level.pitch * level.height);
            }
        }
    };

    /**
     * The devices made, each with the target it was last given, and the
     * addresses it was found to draw into.
     *
     * @type {Set<{ proxy: any, target: any, claimed: Set<number> }>}
     */
    const devices = new Set();

    /**
     * @param {any} proxy
     * @param {{ target: any, claimed: Set<number> }} state
     */
    const syncTarget = (proxy, state)=>{
        const { target } = state;
        ensure(target);
        // A texture drawn into is one the played side has the program's bytes of first.
        if ((target.caps & DDSCAPS_TEXTURE) !== 0)
        {
            shipTexture(withinOf(target)?.top ?? target);
        }
        const buffer = state.target.buffer;
        if (presenter && !state.claimed.has(buffer))
        {
            state.claimed.add(buffer);
            presenter.claim(buffer, showing(proxy, state, buffer));
        }
    };
    /** Made apart: a function made where every draw comes has each make its context.
     * @param {any} proxy @param {{ target: any, claimed: Set<number> }} state
     * @param {number} buffer */
    const showing = (proxy, state, buffer)=>()=>{
        syncTarget(proxy, state);
        return proxy.Present(buffer);
    };

    /** @param {any} surface */
    const drawingInto = surface=>{
        for (const device of devices)
        {
            if (device.claimed.has(surface.buffer))
            {
                return device;
            }
        }
        return null;
    };

    /**
     * The device that draws into a surface, or tests against it: a depth
     * buffer is read back and written as a target is.
     *
     * @param {any} surface
     */
    const userOf = surface=>((surface.caps & DDSCAPS_ZBUFFER) === 0
        ? drawingInto(surface)
        : [...devices].find(device=>depthOf(device.target) === surface) ?? null);

    // What DirectDraw tells a device of its surfaces, told the played one.
    const stopWatchingPixels = ddraw.watchPixels?.({
        readBack: (/** @type {any} */ surface)=>{
            const device = userOf(surface);
            if (!device)
            {
                return null;
            }
            ensure(surface);
            const answer = device.proxy.ReadBack(surface);
            return answer instanceof Promise ? answer.then(()=>undefined) : null;
        },
        written: (/** @type {any} */ surface)=>{
            const device = userOf(surface);
            if (device)
            {
                ship(surface.buffer, surface.pitch * surface.height);
                ensure(surface);
                device.proxy.PixelsWritten(surface);
            }
        },
        freed: (/** @type {number} */ _buffer, /** @type {any} */ surface)=>{
            if (known.delete(surface))
            {
                gone.push(surface);
            }
        },
    }) ?? (()=>{});
    const stopWatchingDepth = ddraw.watchDepthFills?.(
        (/** @type {any} */ surface, /** @type {any} */ rect, /** @type {number} */ value)=>{
            for (const device of devices)
            {
                if (known.has(surface) && depthOf(device.target) === surface)
                {
                    ensure(surface);
                    device.proxy.DepthFilled(surface, rect ? { ...rect } : null, value);
                }
            }
        }) ?? (()=>{});

    /**
     * A device as the program is given it: its calls recorded, and before
     * one that reads surfaces, what it reads brought up to date.
     *
     * @param {any} proxy @param {any} target
     */
    const deviceOf = (proxy, target)=>{
        const state = { proxy, target, claimed: new Set() };
        devices.add(state);
        syncTarget(proxy, state);
        // The textures the device holds, however they were bound: by a call
        // of its own, or by a record of the command ring.
        const sync = ()=>{
            syncTarget(proxy, state);
            proxy.boundTextures.forEach(shipTexture);
        };
        /** @type {Record<string, Function>} */
        const own = {
            /** @param {number} stage @param {any} surface @param {{ unheld?: boolean }} [how] */
            SetTexture(stage, surface, how){
                if (surface)
                {
                    ensure(surface);
                }
                return proxy.SetTexture(stage, surface, how);
            },
            /**
             * A run of the command ring: what a draw reads brought up to
             * date first, as before a draw of the device's own, and the
             * textures the run binds described and their bytes sent.
             *
             * @param {import('../internal/guest-span.js').ByteSource} records
             * @param {any[]} objects @param {number} [from] @param {number} [to]
             */
            commands(records, objects, from, to){
                sync();
                for (const object of objects)
                {
                    if (object && typeof object.getColorKey === 'function')
                    {
                        shipTexture(object);
                    }
                }
                return proxy.commands(records, objects, from, to);
            },
            /** @param {any} surface @param {{ unheldDepth?: boolean }} [how] */
            SetRenderTarget(surface, how){
                if (surface)
                {
                    ensure(surface);
                }
                const hr = proxy.SetRenderTarget(surface, how);
                if (hr === D3D_OK)
                {
                    state.target = surface;
                    syncTarget(proxy, state);
                }
                return hr;
            },
            /** @param {any[]} args */
            DrawIndexedPrimitiveVB(...args){
                sync();
                ship(args[4], args[5] * 2);
                return proxy.DrawIndexedPrimitiveVB(...args);
            },
            release(){
                const count = proxy.release();
                if (count === 0)
                {
                    devices.delete(state);
                    for (const buffer of state.claimed)
                    {
                        presenter?.release(buffer);
                    }
                }
                return count;
            },
        };
        /**
         * One that reads surfaces, kept: a draw asks for its method each time. Its arguments
         * by name, since a rest of them is a list a call; no such method takes more.
         * @param {any} inner @param {string} key
         */
        const synced = (inner, key)=>(/** @type {any} */ a, /** @type {any} */ b,
            /** @type {any} */ c, /** @type {any} */ d, /** @type {any} */ e,
            /** @type {any} */ f)=>
        {
            sync();
            return inner[key](a, b, c, d, e, f);
        };
        /** The device's own methods, each run on the recording's proxy. */
        const bound = new Map();
        return new Proxy(proxy, {
            get(inner, key){
                if (typeof key === 'string')
                {
                    const mine = own[key];
                    if (mine)
                    {
                        return mine;
                    }
                    if (READS_SURFACES.has(key))
                    {
                        return own[key] = synced(inner, key);
                    }
                }
                const value = Reflect.get(inner, key);
                if (typeof value !== 'function')
                {
                    return value;
                }
                const here = bound.get(value) ?? value.bind(inner);
                bound.set(value, here);
                return here;
            },
        });
    };

    return {
        enumDevices: ()=>recorded.enumDevices(),
        /** @param {string} deviceId @param {any} surface @param {{ legacy?: boolean }} [how] */
        createDevice(deviceId, surface, how = {}){
            if (surface)
            {
                ensure(surface);
            }
            const made = recorded.createDevice(deviceId, surface, how);
            return made.device ? { hr: made.hr, device: deviceOf(made.device, surface) } : made;
        },
        /**
         * A vertex buffer's bytes go with its unlock, as any buffer's whose
         * block the recording was told of.
         *
         * @param {any} desc
         */
        createVertexBuffer: desc=>recorded.createVertexBuffer(desc),
        /** Stops telling the played side of DirectDraw's surfaces. */
        dispose(){
            stopWatchingPixels();
            stopWatchingDepth();
        },
    };
}

/**
 * The Direct3D 7 object that draws, over stand-ins of the program's surfaces
 * and the program's memory read where it lies.
 *
 * @param {import('../d3d7/device.js').RenderServices & { pointerSize?: 4 | 8,
 *     writeBack: (address: number, bytes: Uint8Array) => void,
 *     borrower?: import('./lending.js').Borrower }} services
 *     what the device is given but for memory: `writeBack` is where pixels read back go;
 *     `borrower`, the lending's reading side; `pointerSize`, the process's (`connect.js`)
 * @returns {{ root: any, play: (call: import('./wire.js').ReadCall) => any,
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void }}
 */
export function playedDirect3D7(services){
    const surfaces = createStandIns();
    const played = playedInPlace(memory=>direct3D7Root({
        addRef: ()=>1,
        release: ()=>1,
        allocateStorage: memory.allocate,
        freeStorage: memory.free,
        watchDepthFills: ()=>()=>{},
        watchPixels: surfaces.watchPixels,
    }, {
        ...services,
        guest: memory.guest,
        watchWrites: memory.watch,
        tookIn: memory.tookIn,
        presenter: undefined,
    }, surfaces), { write: services.writeBack, pointerSize: services.pointerSize,
        borrower: services.borrower, takesIn: true, lose: services.divergence
            && (detail=>services.divergence?.('Direct3D 7', detail, 'loss')) });
    return { ...played, spent: spentOnceSent(played, ()=>played.root.filled()) };
}
