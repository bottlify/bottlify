/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device for D3DX's tests: guest memory, a heap, and Direct3D 9 objects
 * reached only through the vtables their pointers lead to, as a program
 * reaches them. Each slot of every vtable holds the entry 0xE0000 + slot, and
 * the fake bridge dispatches on the object and the slot; every call is
 * recorded by name. An object the layer publishes is one of them too, its
 * vtable leading back to its own methods, so code that reaches an object
 * only through its vtable reaches the layer's own the same way.
 *
 * Like the bridge, it refuses a call into the guest made before the handler
 * that makes it has returned.
 */

import { layoutOf } from './formats.js';
import { formatGuid } from '../../../system/guid.js';
import { guestOver } from '../common/guest.fixture.js';

const D3DUSAGE_RENDERTARGET = 0x1;
const D3DUSAGE_DEPTHSTENCIL = 0x2;
const D3DPOOL_DEFAULT = 0;

/** What each slot is called, by kind, for the record. */
const NAMES = {
    device: { 1: 'AddRef', 2: 'Release', 6: 'GetDirect3D', 7: 'GetDeviceCaps',
        8: 'GetDisplayMode', 9: 'GetCreationParameters', 23: 'CreateTexture',
        24: 'CreateVolumeTexture', 25: 'CreateCubeTexture', 26: 'CreateVertexBuffer',
        27: 'CreateIndexBuffer',
        28: 'CreateRenderTarget', 29: 'CreateDepthStencilSurface', 32: 'GetRenderTargetData',
        34: 'StretchRect', 36: 'CreateOffscreenPlainSurface',
        37: 'SetRenderTarget', 38: 'GetRenderTarget', 39: 'SetDepthStencilSurface',
        40: 'GetDepthStencilSurface', 41: 'BeginScene', 42: 'EndScene', 47: 'SetViewport',
        48: 'GetViewport', 57: 'SetRenderState', 59: 'CreateStateBlock', 65: 'SetTexture',
        67: 'SetTextureStageState', 69: 'SetSamplerState', 83: 'DrawPrimitiveUP',
        82: 'DrawIndexedPrimitive', 86: 'CreateVertexDeclaration', 87: 'SetVertexDeclaration',
        89: 'SetFVF', 92: 'SetVertexShader', 100: 'SetStreamSource', 104: 'SetIndices',
        107: 'SetPixelShader' },
    texture: { 1: 'AddRef', 2: 'Release', 3: 'GetDevice', 10: 'GetType', 13: 'GetLevelCount',
        17: 'GetLevelDesc', 18: 'GetSurfaceLevel', 19: 'LockRect', 20: 'UnlockRect' },
    cube: { 1: 'AddRef', 2: 'Release', 3: 'GetDevice', 10: 'GetType', 13: 'GetLevelCount',
        17: 'GetLevelDesc', 18: 'GetCubeMapSurface', 19: 'LockRect', 20: 'UnlockRect' },
    volume: { 1: 'AddRef', 2: 'Release', 10: 'GetType', 13: 'GetLevelCount',
        17: 'GetLevelDesc', 18: 'GetVolumeLevel', 19: 'LockBox', 20: 'UnlockBox' },
    slices: { 1: 'AddRef', 2: 'Release', 3: 'GetDevice', 8: 'GetDesc', 9: 'LockBox',
        10: 'UnlockBox' },
    surface: { 1: 'AddRef', 2: 'Release', 3: 'GetDevice', 10: 'GetType', 12: 'GetDesc',
        13: 'LockRect', 14: 'UnlockRect' },
    indices: { 1: 'AddRef', 2: 'Release', 11: 'Lock', 12: 'Unlock', 13: 'GetDesc' },
    vertices: { 1: 'AddRef', 2: 'Release', 11: 'Lock', 12: 'Unlock', 13: 'GetDesc' },
    block: { 1: 'AddRef', 2: 'Release', 5: 'Apply' },
    d3d: { 1: 'AddRef', 2: 'Release', 10: 'CheckDeviceFormat' },
    mesh: { 1: 'AddRef', 2: 'Release', 4: 'GetNumFaces', 5: 'GetNumVertices', 6: 'GetFVF',
        7: 'GetDeclaration', 8: 'GetNumBytesPerVertex', 9: 'GetOptions', 10: 'GetDevice',
        15: 'LockVertexBuffer', 16: 'UnlockVertexBuffer', 17: 'LockIndexBuffer',
        18: 'UnlockIndexBuffer', 19: 'GetAttributeTable', 21: 'ConvertAdjacencyToPointReps' },
};

/** Texel bytes of the uncompressed formats a test makes, for the pitch. */
const BYTES = new Map([[20, 3], [21, 4], [22, 4], [23, 2], [24, 2], [25, 2], [26, 2], [28, 1],
    [32, 4], [41, 1], [50, 1], [51, 2], [111, 2], [112, 4], [113, 8], [114, 4], [115, 8],
    [116, 16]]);

/**
 * @param {{ caps?: Partial<Record<'textureCaps' | 'maxWidth' | 'maxHeight' | 'maxVolume'
 *     | 'vertexShader' | 'pixelShader',
 *     number>>,
 *     viewport?: number[], refused?: number[], pointerSize?: 4 | 8,
 *     memory?: Uint8Array<ArrayBuffer> }} [options]
 *     `memory`: the guest's, one of its own by default;
 *     `refused`: the formats CheckDeviceFormat refuses, R8G8B8 by default, as
 *     a card without 24-bit textures does; `pointerSize` 8: a 64-bit process's device,
 *     its tables' slots, the pointers it writes out and its locked rectangle's quadwords
 */
export function deviceRig(options = {}){
    const memory = options.memory ?? new Uint8Array(1 << 22);
    const view = new DataView(memory.buffer);
    const pointer = options.pointerSize ?? 4;
    let next = 0x1000;
    /** @type {Set<number>} */
    const live = new Set();
    const heap = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += (Math.max(bytes, 1) + 15) & ~15;
            if (next > memory.length)
            {
                throw new Error('the test heap is full');
            }
            live.add(at);
            return at;
        },
        free: (/** @type {number} */ at)=>{
            live.delete(at);
        },
    };
    /** @type {any[][]} */
    const calls = [];
    /** @type {Map<number, any>} */
    const objects = new Map();
    /** @param {any} state */
    const object = state=>{
        const at = heap.allocate(pointer);
        const vtable = heap.allocate(128 * pointer);
        view.setUint32(at, vtable, true);
        for (let slot = 0; slot < 128; slot++)
        {
            view.setUint32(vtable + slot * pointer, 0xe0000 + slot, true);
        }
        objects.set(at, { refs: 1, ...state });
        return at;
    };
    const pitchOf = (/** @type {number} */ format, /** @type {number} */ width)=>
        (BYTES.has(format) ? width * /** @type {number} */ (BYTES.get(format))
            : layoutOf(format, width, 1).rowBytes);
    const rowsOf = (/** @type {number} */ format, /** @type {number} */ height)=>
        (BYTES.has(format) ? height : layoutOf(format, 4, height).rows);
    /** @param {any} state */
    const surface = state=>object({ kind: 'surface', locked: false, ...state,
        pitch: pitchOf(state.format, state.width),
        data: heap.allocate(pitchOf(state.format, state.width)
            * rowsOf(state.format, state.height)) });

    /**
     * A texture whose levels are surfaces of their own.
     *
     * @param {number} width @param {number} height @param {number} levels
     * @param {number} usage @param {number} format @param {number} pool
     */
    const texture = (width, height, levels, usage, format, pool)=>{
        const count = levels === 0
            ? Math.floor(Math.log2(Math.max(width, height))) + 1 : levels;
        const surfaces = Array.from({ length: count }, (_, level)=>surface({
            width: Math.max(1, width >> level), height: Math.max(1, height >> level), format,
            usage, pool }));
        return object({ kind: 'texture', width, height, usage, format, pool, surfaces });
    };

    /**
     * A cube texture: six faces, +X to -Z, each a chain of surfaces.
     *
     * @param {number} edge @param {number} levels @param {number} usage
     * @param {number} format @param {number} pool
     */
    const cubeTexture = (edge, levels, usage, format, pool)=>{
        const count = levels === 0 ? Math.floor(Math.log2(Math.max(edge, 1))) + 1 : levels;
        const faces = Array.from({ length: 6 }, ()=>Array.from({ length: count }, (_, level)=>
            surface({ width: Math.max(1, edge >> level), height: Math.max(1, edge >> level),
                format, usage, pool })));
        return object({ kind: 'cube', width: edge, height: edge, usage, format, pool, faces });
    };

    /**
     * A volume texture: each level its slices, packed, in memory of its own.
     *
     * @param {number} width @param {number} height @param {number} depth @param {number} levels
     * @param {number} usage @param {number} format @param {number} pool
     */
    const volumeTexture = (width, height, depth, levels, usage, format, pool)=>{
        const count = levels === 0
            ? Math.floor(Math.log2(Math.max(width, height, depth))) + 1 : levels;
        const chain = Array.from({ length: count }, (_, level)=>{
            const w = Math.max(1, width >> level);
            const h = Math.max(1, height >> level);
            const d = Math.max(1, depth >> level);
            const rowPitch = pitchOf(format, w);
            const slicePitch = rowPitch * rowsOf(format, h);
            return object({ kind: 'slices', width: w, height: h, depth: d, format, usage, pool,
                rowPitch, slicePitch, locked: false, data: heap.allocate(slicePitch * d) });
        });
        return object({ kind: 'volume', usage, format, pool, levels: chain });
    };

    const caps = { textureCaps: 0, maxWidth: 4096, maxHeight: 4096, maxVolume: 256,
        vertexShader: 0, pixelShader: 0, ...options.caps };
    let viewport = options.viewport ?? [0, 0, 640, 480, 0, 1];
    const backBuffer = surface({ width: viewport[2], height: viewport[3], format: 22,
        usage: D3DUSAGE_RENDERTARGET, pool: D3DPOOL_DEFAULT });
    const depth = surface({ width: viewport[2], height: viewport[3], format: 75,
        usage: D3DUSAGE_DEPTHSTENCIL, pool: D3DPOOL_DEFAULT });
    const device = object({ kind: 'device', target: backBuffer, depth });
    const d3d = object({ kind: 'd3d' });
    const refused = new Set(options.refused ?? [20]);

    /** @param {number} at @param {number} value */
    const put = (at, value)=>view.setUint32(at, value >>> 0, true);
    /** A pointer written out, whole. @param {number} at @param {number} value */
    const putPointer = (at, value)=>{
        put(at, value);
        if (pointer === 8)
        {
            put(at + 4, 0);
        }
    };
    /** @param {number} at @param {number[]} values */
    const putAll = (at, values)=>values.forEach((v, i)=>put(at + i * 4, v));
    /** @param {number} at */
    const addRef = at=>{
        objects.get(at).refs++;
        return at;
    };
    /** @param {number} at @param {any} self */
    const lock = (at, self)=>{
        if (self.unlockable)
        {
            return 0x8876086c;
        }
        self.locked = true;
        put(at, self.pitch);
        putPointer(at + pointer, self.data);
        return 0;
    };
    /** D3DVOLUME_DESC. @param {number} at @param {any} level */
    const volumeDesc = (at, level)=>{
        putAll(at, [level.format, 2, level.usage, level.pool, level.width, level.height,
            level.depth]);
        return 0;
    };
    /**
     * D3DLOCKED_BOX, at the box's own first texel.
     *
     * @param {number} at @param {any} level @param {number} box
     */
    const lockBox = (at, level, box)=>{
        const [left, top, , , front] = box === 0 ? [0, 0, 0, 0, 0]
            : [0, 4, 8, 12, 16].map(o=>view.getUint32(box + o, true));
        level.locked = true;
        putAll(at, [level.rowPitch, level.slicePitch]);
        putPointer(at + 8, level.data + front * level.slicePitch + top * level.rowPitch
            + left * (pitchOf(level.format, 4) / 4));
        return 0;
    };
    /** @param {number} at @param {any} self */
    const surfaceDesc = (at, self)=>{
        putAll(at, [self.format, 1, self.usage, self.pool, 0, 0, self.width, self.height]);
        return 0;
    };

    /** The program's own functions, by the entry a test gave them. @type {Map<number, any>} */
    const functions = new Map();
    /**
     * A function of the program's, called with its arguments; its entry.
     *
     * @param {(args: number[]) => number} fn
     */
    const guestFunction = fn=>{
        const entry = 0xf0000 + functions.size * 16;
        functions.set(entry, fn);
        return entry;
    };

    let inHandler = false;
    // As the bridge has it: whose call it is can be asked only until the handler returns.
    const caller = { name: 'caller' };
    const callGuest = async(/** @type {{ entry: number, args: number[], thread?: any }} */
        { entry, args, thread })=>{
        if (inHandler)
        {
            throw new Error('a call into the guest before the handler returned');
        }
        if (thread !== caller)
        {
            throw new Error('a guest callback made after an await must name the thread whose'
                + ' call it answers');
        }
        const own = functions.get(entry);
        if (own)
        {
            return own(args);
        }
        const slot = entry - 0xe0000;
        const self = objects.get(args[0] >>> 0);
        if (!self)
        {
            throw new Error(`a call through ${args[0]}, which is no object`);
        }
        if (self.kind === 'com')
        {
            return comCall(self, slot, args);
        }
        const name = /** @type {any} */ (NAMES)[self.kind]?.[slot] ?? `${self.kind} ${slot}`;
        calls.push([name, ...args.slice(1)]);
        if (slot === 1)
        {
            return ++self.refs;
        }
        if (slot === 2)
        {
            return --self.refs;
        }
        if (self.kind === 'device')
        {
            switch (slot)
            {
                case 6:
                    putPointer(args[1], addRef(d3d));
                    return 0;
                case 32: {
                    const [from, to] = [args[1], args[2]].map(at=>objects.get(at));
                    memory.copyWithin(to.data, from.data, from.data + from.pitch * from.height);
                    return 0;
                }
                case 36:
                    putPointer(args[5], surface({ width: args[1], height: args[2],
                        format: args[3], usage: 0, pool: args[4] }));
                    return 0;
                case 8:
                    putAll(args[2], [640, 480, 60, 22]);
                    return 0;
                case 9:
                    putAll(args[1], [0, 1, 0, 0x40]);
                    return 0;
                case 7: {
                    const at = args[1];
                    memory.fill(0, at, at + 304);
                    put(at + 60, caps.textureCaps);
                    put(at + 88, caps.maxWidth);
                    put(at + 92, caps.maxHeight);
                    put(at + 96, caps.maxVolume);
                    put(at + 196, caps.vertexShader);
                    put(at + 204, caps.pixelShader);
                    return 0;
                }
                case 24: {
                    const [, width, height, slices, levels, usage, format, pool, out] = args;
                    putPointer(out,
                        volumeTexture(width, height, slices, levels, usage, format, pool));
                    return 0;
                }
                case 23: {
                    const [, width, height, levels, usage, format, pool, out] = args;
                    putPointer(out, texture(width, height, levels, usage, format, pool));
                    return 0;
                }
                case 25: {
                    const [, edge, levels, usage, format, pool, out] = args;
                    putPointer(out, cubeTexture(edge, levels, usage, format, pool));
                    return 0;
                }
                case 26: {
                    const [, length, usage, fvf, pool, out] = args;
                    putPointer(out, object({ kind: 'vertices', length, usage, fvf, pool,
                        data: heap.allocate(length), pitch: 0 }));
                    return 0;
                }
                case 27: {
                    const [, length, usage, format, pool, out] = args;
                    putPointer(out, object({ kind: 'indices', length, usage, format, pool,
                        data: heap.allocate(length), pitch: 0 }));
                    return 0;
                }
                case 28: {
                    const [, width, height, format, , , lockable, out] = args;
                    putPointer(out, surface({ width, height, format, usage: D3DUSAGE_RENDERTARGET,
                        pool: D3DPOOL_DEFAULT, lockable }));
                    return 0;
                }
                case 29: {
                    const [, width, height, format, , , , out] = args;
                    putPointer(out, surface({ width, height, format, usage: D3DUSAGE_DEPTHSTENCIL,
                        pool: D3DPOOL_DEFAULT }));
                    return 0;
                }
                case 37:
                    self.target = args[2];
                    viewport = [0, 0, objects.get(args[2]).width, objects.get(args[2]).height,
                        0, 1];
                    return 0;
                case 38:
                    putPointer(args[2], addRef(self.target));
                    return 0;
                case 39:
                    self.depth = args[1];
                    return 0;
                case 40:
                    putPointer(args[1], self.depth === 0 ? 0 : addRef(self.depth));
                    return self.depth === 0 ? 0x8876086c : 0;
                case 47: {
                    const words = new DataView(memory.buffer, args[1], 24);
                    viewport = [0, 1, 2, 3].map(i=>words.getUint32(i * 4, true))
                        .concat([words.getFloat32(16, true), words.getFloat32(20, true)]);
                    return 0;
                }
                case 48: {
                    putAll(args[1], viewport.slice(0, 4));
                    view.setFloat32(args[1] + 16, viewport[4], true);
                    view.setFloat32(args[1] + 20, viewport[5], true);
                    return 0;
                }
                case 59:
                    putPointer(args[2], object({ kind: 'block' }));
                    return 0;
                case 86:
                    putPointer(args[2], object({ kind: 'declaration', at: args[1] }));
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'd3d')
        {
            // CheckDeviceFormat(Adapter, DeviceType, AdapterFormat, Usage, RType, CheckFormat)
            return slot === 10 && refused.has(args[6]) ? 0x8876086a : 0;
        }
        if (self.kind === 'volume')
        {
            const slices = self.levels[args[1]];
            if (slot === 10 || slot === 13)
            {
                return slot === 10 ? 4 : self.levels.length;
            }
            if (!slices)
            {
                return 0x8876086c;
            }
            const level = objects.get(slices);
            switch (slot)
            {
                case 17:
                    return volumeDesc(args[2], level);
                case 18:
                    putPointer(args[2], addRef(slices));
                    return 0;
                case 19:
                    return lockBox(args[2], level, args[3]);
                case 20:
                    level.locked = false;
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'slices')
        {
            switch (slot)
            {
                case 3:
                    putPointer(args[1], addRef(device));
                    return 0;
                case 8:
                    return volumeDesc(args[1], self);
                case 9:
                    return lockBox(args[1], self, args[2]);
                case 10:
                    self.locked = false;
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'texture')
        {
            switch (slot)
            {
                case 3:
                    putPointer(args[1], addRef(device));
                    return 0;
                case 10:
                    return 3;
                case 13:
                    return self.surfaces.length;
                case 17:
                    return args[1] >= self.surfaces.length ? 0x8876086c
                        : surfaceDesc(args[2], objects.get(self.surfaces[args[1]]));
                case 18:
                    putPointer(args[2], addRef(self.surfaces[args[1]]));
                    return 0;
                case 19:
                    return args[1] >= self.surfaces.length ? 0x8876086c
                        : lock(args[2], objects.get(self.surfaces[args[1]]));
                case 20:
                    objects.get(self.surfaces[args[1]]).locked = false;
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'cube')
        {
            const [, face, level] = args;
            const at = (/** @type {number} */ f, /** @type {number} */ l)=>
                self.faces[f]?.[l] ?? 0;
            switch (slot)
            {
                case 3:
                    putPointer(args[1], addRef(device));
                    return 0;
                case 10:
                    return 5;
                case 13:
                    return self.faces[0].length;
                case 17:
                    return args[1] >= self.faces[0].length ? 0x8876086c
                        : surfaceDesc(args[2], objects.get(self.faces[0][args[1]]));
                case 18:
                    if (at(face, level) === 0)
                    {
                        return 0x8876086c;
                    }
                    putPointer(args[3], addRef(at(face, level)));
                    return 0;
                case 19:
                    return at(face, level) === 0 ? 0x8876086c
                        : lock(args[3], objects.get(at(face, level)));
                case 20:
                    objects.get(at(face, level)).locked = false;
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'surface')
        {
            switch (slot)
            {
                case 3:
                    putPointer(args[1], addRef(device));
                    return 0;
                case 12:
                    return surfaceDesc(args[1], self);
                case 13:
                    return lock(args[1], self);
                case 14:
                    self.locked = false;
                    return 0;
                default:
                    return 0;
            }
        }
        if (self.kind === 'indices' || self.kind === 'vertices')
        {
            if (slot === 11)
            {
                putPointer(args[3], self.data + args[1]);
            }
            if (slot === 13)
            {
                // D3DINDEXBUFFER_DESC: Format, Type, Usage, Pool, Size; a vertex
                // buffer's: Format, Type, Usage, Pool, Size, FVF.
                putAll(args[1], self.kind === 'indices'
                    ? [self.format, 7, self.usage, self.pool, self.length]
                    : [100, 6, self.usage, self.pool, self.length, self.fvf]);
            }
            return 0;
        }
        if (self.kind === 'mesh')
        {
            return self.call(slot, args);
        }
        return 0;
    };

    /**
     * A method of an object the layer published, as the bridge runs it:
     * IUnknown's three here, the rest the descriptor's own, called as a
     * handler is -- its return before any call it makes into the guest.
     *
     * @param {any} self @param {number} slot @param {number[]} args
     * @returns {any}
     */
    const comCall = (self, slot, args)=>{
        const { object: com, id } = self;
        if (com.destroyed)
        {
            throw new Error(`a call through ${args[0]}, whose object was released`);
        }
        const method = com.interfaceFor(id).methods[slot];
        if (method.builtin === 'addRef')
        {
            return com.addRef();
        }
        if (method.builtin === 'release')
        {
            inHandler = true;
            let owed;
            try
            {
                owed = com.refCount === 1 ? com.lastRelease?.() : undefined;
            }
            finally
            {
                inHandler = false;
            }
            return owed ? owed.then(()=>com.release()) : com.release();
        }
        if (method.builtin === 'queryInterface')
        {
            const record = com.queryInterface(formatGuid(memory.subarray(args[1],
                args[1] + 16)));
            put(args[2], record ? publishAs(record.object, record.id) : 0);
            return record ? 0 : 0x80004002;
        }
        inHandler = true;
        try
        {
            return method.invoke(com, args.slice(1));
        }
        finally
        {
            inHandler = false;
        }
    };

    /** The pointer of each object and interface published. @type {Map<any, Map<string, number>>} */
    const pointers = new Map();
    /**
     * An object of the layer's, published for an interface: an object in guest
     * memory whose vtable leads back to its methods, one pointer an interface.
     *
     * @param {any} com @param {string} id
     */
    const publishAs = (com, id)=>{
        const known = pointers.get(com) ?? new Map();
        pointers.set(com, known);
        const key = id.toUpperCase();
        if (!known.has(key))
        {
            known.set(key, object({ kind: 'com', object: com, id }));
        }
        return /** @type {number} */ (known.get(key));
    };
    /** The object the layer published at a pointer. @param {number} at */
    const published = at=>{
        const self = objects.get(at >>> 0);
        return self?.kind === 'com' ? self.object : null;
    };

    /**
     * A mesh as a program might hold one: its vertices and 16- or 32-bit
     * indices in guest memory, its declaration, its attribute table, and the
     * point representatives it answers for an adjacency.
     *
     * @param {{ declaration: number[][], stride: number, vertices: number,
     *     indices: number[], options?: number, ranges?: number[][],
     *     pointReps?: (adjacency: number) => number[] }} spec
     */
    const mesh = spec=>{
        const wide = ((spec.options ?? 0) & 1) !== 0;
        const vertexData = heap.allocate(spec.vertices * spec.stride);
        const indexData = heap.allocate(spec.indices.length * (wide ? 4 : 2));
        spec.indices.forEach((index, i)=>(wide ? view.setUint32(indexData + i * 4, index, true)
            : view.setUint16(indexData + i * 2, index, true)));
        const state = { kind: 'mesh', vertexData, indexData, locks: 0,
            /** @param {number} slot @param {number[]} args */
            call: (slot, args)=>{
                switch (slot)
                {
                    case 4: return spec.indices.length / 3;
                    case 5: return spec.vertices;
                    case 7: {
                        const rows = [...spec.declaration, [0xff, 0, 17, 0, 0, 0]];
                        rows.forEach(([stream, offset, type, method, usage, index], i)=>{
                            const at = args[1] + i * 8;
                            view.setUint16(at, stream, true);
                            view.setUint16(at + 2, offset, true);
                            memory.set([type, method, usage, index], at + 4);
                        });
                        return 0;
                    }
                    case 8: return spec.stride;
                    case 9: return spec.options ?? 0;
                    case 10:
                        putPointer(args[1], addRef(device));
                        return 0;
                    case 15:
                        state.locks++;
                        putPointer(args[2], vertexData);
                        return 0;
                    case 17:
                        state.locks++;
                        putPointer(args[2], indexData);
                        return 0;
                    case 16: case 18:
                        state.locks--;
                        return 0;
                    case 19: {
                        const ranges = spec.ranges ?? [];
                        if (args[1] !== 0)
                        {
                            ranges.forEach((range, i)=>putAll(args[1] + i * 20, range));
                        }
                        if (args[2] !== 0)
                        {
                            put(args[2], ranges.length);
                        }
                        return 0;
                    }
                    case 21: {
                        const reps = spec.pointReps?.(args[1])
                            ?? Array.from({ length: spec.vertices }, (_, i)=>i);
                        putAll(args[2], reps);
                        return 0;
                    }
                    default:
                        return 0;
                }
            } };
        return object(state);
    };

    /** @type {string[][]} */
    const diverged = [];
    const host = {
        guest: guestOver(memory, /** @type {4 | 8} */ (pointer)),
        heap, callGuest,
        vtables: { publish: (/** @type {any} */ com, /** @type {string} */ id)=>
            publishAs(com, id) },
        currentThread: ()=>(inHandler ? caller : undefined),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            diverged.push([api, detail]),
    };

    /**
     * A method of a descriptor, the way the bridge calls it: the handler's
     * return comes before any call it makes into the guest.
     *
     * @param {any} descriptor @param {string} name @param {any} target @param {number[]} args
     */
    const invoke = (descriptor, name, target, args)=>{
        const one = descriptor.methods.find((/** @type {any} */ m)=>m.name === name);
        if (!one)
        {
            throw new Error(`no method ${name}`);
        }
        inHandler = true;
        try
        {
            return one.invoke(target, args);
        }
        finally
        {
            inHandler = false;
        }
    };

    /**
     * An export's handler, called the same way.
     *
     * @param {{ handler: (args: number[]) => any }} entry @param {number[]} args
     */
    const call = (entry, args)=>{
        inHandler = true;
        try
        {
            return entry.handler(args);
        }
        finally
        {
            inHandler = false;
        }
    };

    /** @param {number} at @param {number[]} values */
    const putFloats = (at, values)=>values.forEach((v, i)=>view.setFloat32(at + i * 4, v, true));
    /** @param {number} at @param {number} count */
    const floats = (at, count)=>Array.from({ length: count }, (_, i)=>
        view.getFloat32(at + i * 4, true));

    return { memory, view, heap, host, caller, device, objects, calls, diverged, invoke, call,
        texture, cubeTexture, volumeTexture, surface, mesh, object, putFloats, floats, live,
        guestFunction, published, method: (/** @type {number} */ at, /** @type {number} */ slot,
            /** @type {number[]} */ rest)=>callGuest({ entry: view.getUint32(view.getUint32(at,
            true) + slot * pointer, true), args: [at, ...rest], thread: caller }),
        get viewport(){
            return viewport;
        } };
}
