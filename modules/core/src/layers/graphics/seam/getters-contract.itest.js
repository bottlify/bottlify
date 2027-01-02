/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The getters that answer in the guest, as a gate: GetRenderState,
 * GetTransform, GetTextureStageState, GetViewport, GetSamplerState,
 * Direct3D 9's GetScissorRect and GetCreationParameters and
 * Direct3D 8's GetVertexShader and GetPixelShader read the device's block,
 * a Direct3D 9 surface's GetDesc reads the surface's, and a texture's
 * GetLevelDesc the block of the level's surface the texture's block names,
 * where the setters' command routines and the host's own changes keep what
 * the device holds. A
 * program reads back what it set and goes on by the answer, so a getter in
 * the guest must answer what the device's own getter answers at that point of
 * the program, the calls the ring holds made up to there -- the HRESULT, and
 * every byte it writes or leaves alone.
 *
 * Two processes run one program on the real processor (cork) over the real
 * seams (`createGraphicsLibraries`): one with the guest code on, where the
 * device's block is the one a real `createShadow` writes and the host's
 * mirroring is the seam's own, and one with every call a trap -- what the
 * program gets with the guest code off. The programs are random sequences of
 * setters through the guest routines and through the host, resets, state
 * blocks captured and applied through both, render targets set, textures of
 * several formats, pools and usages made, locked and let go, and getters,
 * with arguments in range and at its edges; every answer the two processes
 * give is compared, and so is the whole of each getter's domain at the end.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { createWriteClock } from '../../cpu/internal/write-clock.js';
import * as cork from '../../../../../cork/src/index.js';
import { createVtables } from '../../bridge/internal/vtable.js';
import { createGraphicsLibraries } from './exports.js';
import { APART } from './apart.js';
import { COMMAND_RING_BYTES, SHADOW } from './block.js';
import { bufferRules, bufferRulesPlay } from './buffer-rules.js';
import { IID_IDirect3DDevice8, IID_IDirect3DTexture8 } from './iids.js';
import {
    IDIRECT3D8_SLOTS, IDIRECT3DDEVICE8_SLOTS, IDIRECT3DSURFACE8_SLOTS,
    IDIRECT3DTEXTURE8_SLOTS, IDIRECT3DCUBETEXTURE8_SLOTS, IDIRECT3DINDEXBUFFER8_SLOTS,
    IDIRECT3DVERTEXBUFFER8_SLOTS, IDIRECT3DVOLUMETEXTURE8_SLOTS,
} from './vtables.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSTATEBLOCK9_SLOTS, IDIRECT3DSURFACE9_SLOTS,
    IDIRECT3DCUBETEXTURE9_SLOTS, IDIRECT3DINDEXBUFFER9_SLOTS, IDIRECT3DVOLUMETEXTURE9_SLOTS,
    IDIRECT3DTEXTURE9_SLOTS, IDIRECT3DVERTEXBUFFER9_SLOTS, IID_IDirect3DDevice9,
    IID_IDirect3DStateBlock9, IID_IDirect3DSurface9, IID_IDirect3DTexture9,
    IID_IDirect3DVertexBuffer9,
} from '../d3d9/interfaces.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { valuesInCrate } from '../d3d9/values-in-crate.js';
import { createValuesInScript } from '../d3d9/values-in-script.fixture.js';
import { lendPlay, lendTally } from '../remote/lend-tally.js';
import { loopbackDirect3D } from '../remote/loopback.js';
import { spaceLending } from '../remote/lending.fixture.js';
import { createMemory } from '@bottlify/cellar';
import { withPointers } from '../../memory/pointers.fixture.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { stagingRun } from './staging.fixture.js';
import { videoCard } from '../../win32/devices.js';
import { bringDrawingApis } from '../api-code.fixture.js';

await bringDrawingApis();

const ENTRY = 0x7000;
const PROGRAM = 0x8000;
/** A `hlt` per trap the bridge registers, four bytes apart. */
const TRAPS = 0x10000;
/** What a call reads through a pointer: a matrix, a viewport, present parameters. */
const DATA = 0x20000;
/** What a getter writes through its pointer, filled with `UNWRITTEN` before each call. */
const OUT = 0x22000;
const OUT_BYTES = 64;
/** Where an interface or a state block's handle is handed back. */
const KEPT = 0x22800;
const STACK = 0xf0000;
const HEAP = 0x100000;
const CODE = 0x2000000;
const HWND = 0x00010044;
const UNWRITTEN = 0xcd;
/** A GUID as memory has it. @param {string} guid  braced */
const guidBytes = guid=>{
    const hex = guid.replace(/[{}-]/g, '');
    // The first three fields are little-endian, the last two as they are read.
    return new Uint8Array([3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15].map(at=>
        parseInt(hex.slice(at * 2, at * 2 + 2), 16)));
};

const D3D_OK = 0;
const D3DERR_DEVICELOST = 0x88760868;
const D3DFMT_A8R8G8B8 = 21;
const D3DFMT_X8R8G8B8 = 22;
const D3DFMT_R5G6B5 = 23;
const D3DFMT_DXT1 = 0x31545844;
const D3DFMT_D24S8 = 75;
const D3DFMT_D24X8 = 77;
const D3DPOOL_DEFAULT = 0;
const D3DPOOL_MANAGED = 1;
const D3DPOOL_SYSTEMMEM = 2;
const D3DUSAGE_RENDERTARGET = 1;
const D3DUSAGE_DYNAMIC = 0x200;
const D3DLOCK_NOOVERWRITE = 0x1000;
const D3DLOCK_DISCARD = 0x2000;
const D3DCREATE_HARDWARE_VERTEXPROCESSING = 0x40;
/** Every way a device may process vertices: on the GPU, by itself, and by either as told. */
const PROCESSING = [D3DCREATE_HARDWARE_VERTEXPROCESSING, 0x20, 0x80];
const D3DDEVTYPE_HAL = 1;

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** @param {number[]} values  Floats as their dwords. */
const floats = values=>[...new Uint32Array(new Float32Array(values).buffer)];

/** @param {number} value */
const hex = value=>(value >>> 0).toString(16).padStart(8, '0');

/**
 * A version as a program reaches it: its library and entry point, its
 * interfaces' slots and identifiers, and how its device and present
 * parameters are laid out.
 *
 * @typedef {Object} Version
 * @property {string} dll @property {string} entry
 * @property {(services: any) => any} factory
 * @property {Record<string, readonly [string, number, string?][]>} slots  by kind of object
 * @property {Record<string, string>} iids  by kind of object, for its traps
 * @property {(width: number, height: number) => number[]} present
 * @property {boolean} nine  whether this is Direct3D 9
 */

/** @type {Version} */
const D3D9 = {
    dll: 'D3D9.dll',
    entry: 'Direct3DCreate9',
    factory: (/** @type {any} */ options)=>createDirect3D9({
        direct3dValues: createValuesInScript, ...options }),
    slots: {
        root: IDIRECT3D9_SLOTS, device: IDIRECT3DDEVICE9_SLOTS, surface: IDIRECT3DSURFACE9_SLOTS,
        texture: IDIRECT3DTEXTURE9_SLOTS, block: IDIRECT3DSTATEBLOCK9_SLOTS,
        bound: IDIRECT3DVERTEXBUFFER9_SLOTS, vertices: IDIRECT3DVERTEXBUFFER9_SLOTS,
        indices: IDIRECT3DINDEXBUFFER9_SLOTS, cube: IDIRECT3DCUBETEXTURE9_SLOTS,
        volumes: IDIRECT3DVOLUMETEXTURE9_SLOTS,
    },
    iids: {
        device: IID_IDirect3DDevice9, surface: IID_IDirect3DSurface9,
        block: IID_IDirect3DStateBlock9, texture: IID_IDirect3DTexture9,
        bound: IID_IDirect3DVertexBuffer9,
    },
    present: (width, height)=>[width, height, D3DFMT_X8R8G8B8, 1, 0, 0, 1, HWND, 1, 1,
        D3DFMT_D24S8, 0, 0, 0],
    nine: true,
};

/** @type {Version} */
const D3D8 = {
    dll: 'D3D8.dll',
    entry: 'Direct3DCreate8',
    factory: createDirect3D8,
    slots: {
        root: IDIRECT3D8_SLOTS, device: IDIRECT3DDEVICE8_SLOTS, surface: IDIRECT3DSURFACE8_SLOTS,
        texture: IDIRECT3DTEXTURE8_SLOTS, vertices: IDIRECT3DVERTEXBUFFER8_SLOTS,
        indices: IDIRECT3DINDEXBUFFER8_SLOTS, cube: IDIRECT3DCUBETEXTURE8_SLOTS,
        volumes: IDIRECT3DVOLUMETEXTURE8_SLOTS,
    },
    iids: { device: IID_IDirect3DDevice8, texture: IID_IDirect3DTexture8 },
    present: (width, height)=>[width, height, D3DFMT_X8R8G8B8, 1, 0, 1, HWND, 1, 1,
        D3DFMT_D24S8, 0, 0, 0],
    nine: false,
};

/**
 * How the process with the guest code on is put together: guest routines
 * kept as traps all the same (`guestTraps`), no room for the command ring,
 * or the device recorded and played as a graphics worker plays it.
 *
 * @typedef {{ guestCode: boolean, guestTraps?: string[], ringRoom?: boolean, processing?: number,
 *     recorded?: Awaited<ReturnType<typeof createMemory>>[] }} Options  `recorded`, the
 *     runs' memories the processes recorded for a graphics worker lie in, one taken a
 *     process (`recordedRuns`)
 */

/**
 * The runs' memories `count` recorded processes lie in, one each.
 *
 * @param {number} count
 */
const recordedRuns = async count=>{
    const runs = [];
    for (let made = 0; made < count; made++)
    {
        runs.push(await createMemory({ memory: { hot: 128 << 20 } }));
    }
    return runs;
};

/**
 * A process on the real processor with one version's library: the bridge's
 * vtables over its memory, each trap a `hlt` the run below answers the way
 * the bridge does -- the arguments off the stack, the handler, EAX and a
 * stdcall return.
 *
 * @param {Version} version @param {Options} options
 */
function machine(version, options){
    // Recorded, the process lies in a space over a run's memory, as a process does: what
    // the device hands its twin is lent there and read in place.
    const space = options.recorded?.shift() ?? null;
    const host = createCorkHost({ memoryBudget: testAccount(),
        memorySize: 64 * 1024 * 1024, trapPort: 0xb077, entryVector: ENTRY,
        initialStack: STACK, engine: cork,
        ...space ? { space: 2 ** 31, run: space, cork: { sliceMs: Infinity, hashSlots: 1 << 16 } }
            : { cork: { sliceMs: Infinity } },
    });
    if (space)
    {
        assert.equal(host.back(0, 0x3000000), true, 'the RAM the program uses, backed');
    }
    host.writePhysical(ENTRY, new Uint8Array(u32(PROGRAM)));
    /** @param {number} at @param {number} value */
    const writeU32 = (at, value)=>host.writePhysical(at, new Uint8Array(u32(value >>> 0)));
    const services = withPointers({ run: stagingRun,
        /** @param {number} at @param {number} length */
        readMemory: (at, length)=>host.readPhysical(at, length).slice(),
        /** @param {number} at @param {number} length */
        windowMemory: (at, length)=>host.readPhysical(at, length),
        /** @param {number} at @param {Uint8Array} bytes */
        writeMemory: (at, bytes)=>host.writePhysical(at, bytes),
        /** @param {number} at */
        readU32: at=>host.readU32(at) >>> 0,
        writeU32,
    });
    let heap = HEAP;
    let code = CODE;
    /** @param {number} bytes */
    const allocate = bytes=>{
        if (options.ringRoom === false && bytes >= COMMAND_RING_BYTES)
        {
            return 0;
        }
        const at = heap;
        heap += (bytes + 15) & ~15;
        return at;
    };
    /** @param {number} bytes */
    const allocateCode = bytes=>{
        const at = code;
        code += (bytes + 15) & ~15;
        return at;
    };
    /** @type {Map<number, { name: string, fn: any }>} */
    const traps = new Map();
    /** @type {Map<string, number>} */
    const trapOf = new Map();
    /** How often each trap was reached, by its name. @type {Map<string, number>} */
    const reached = new Map();
    /**
     * How often each method was called through its vtable, by its trap's
     * name, and how often such a call went on to the trap.
     *
     * @type {Map<string, number>}
     */
    const made = new Map();
    /** @type {Map<string, number>} */
    const fellBack = new Map();
    const vtables = createVtables({
        memory: withPointers({ readBytes: services.readMemory, writeBytes: services.writeMemory,
            readU32: services.readU32, writeU32 }),
        register: (/** @type {string} */ name, /** @type {any} */ fn)=>{
            const at = TRAPS + traps.size * 4;
            host.writePhysical(at, new Uint8Array([0xf4]));
            traps.set(at, { name, fn });
            trapOf.set(name, at);
            return at;
        },
        heap: { allocate, allocateCode },
    });
    /**
     * What the seam and the device say was not so: a call the guest answered
     * for that the device refused when the ring was played among them.
     *
     * @type {string[]}
     */
    const divergences = [];
    /** @param {string} api @param {string} detail */
    const divergence = (api, detail)=>divergences.push(`${api}: ${detail}`);
    /** Told of the GPU gone, by each device that asked. @type {(() => void)[]} */
    const losing = [];
    /** @param {() => void} watcher */
    const onDeviceLost = watcher=>{
        losing.push(watcher);
        return ()=>{};
    };
    const display = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 1280,
        displayHeight: 1024 };
    /** @type {(() => void)[]} */
    const modeListeners = [];
    /** The display's mode set, as ChangeDisplaySettings and DirectDraw set it. */
    const setMode = (/** @type {number} */ width, /** @type {number} */ height)=>{
        Object.assign(display, { width, height });
        modeListeners.forEach(listener=>listener());
    };
    const graphics = createGraphicsLibraries({
        scratches: testScratch,
        graphics: {
            create: ()=>(space
                ? loopbackDirect3D(version.factory,
                    { ...deviceRooms(), divergence, onDeviceLost, guest: services.guest,
                        direct3dValues: valuesInCrate(space),
                        // In the program's memory, or nothing could be lent of them.
                        allocate, free: ()=>{},
                        watchWrites: createWriteClock({ take: host.takeWrites,
                            epochs: ()=>[] }, space).watch },
                    spaceLending(space, host.framesAt(), services.writeMemory),
                    // What draws reads the values whole; a program's device has them in the crate.
                    given=>version.factory({ ...given, direct3dValues: createValuesInScript }))
                : version.factory({ divergence, onDeviceLost })),
            available: ()=>false,
            card: ()=>videoCard({ vendor: 'nvidia' }),
        },
        only: [version.dll],
        memory: services,
        publishInterface: (/** @type {any} */ object, /** @type {string} */ id)=>
            vtables.publish(object, id),
        screen: ()=>display,
        onModeSet: (/** @type {() => void} */ listener)=>void modeListeners.push(listener),
        windowClientSize: ()=>({ width: 640, height: 480 }),
        allocate,
        allocateCode,
        guestCode: options.guestCode,
        guestTraps: options.guestTraps,
        divergence,
        now: ()=>0,
    });
    const { libraries } = graphics;

    /**
     * Calls the code at `target` as a program does -- `push` each argument,
     * `push this`, `call` -- and runs until it returns, answering each trap
     * on the way.
     *
     * @param {number} target @param {number} self @param {number[]} args
     */
    const run = (target, self, args)=>{
        /** @type {number[]} */
        const bytes = [];
        for (const value of [...args].reverse())
        {
            bytes.push(0x68, ...u32(value));
        }
        bytes.push(0x68, ...u32(self));
        bytes.push(0xe8, ...u32((target - (PROGRAM + bytes.length + 5)) | 0), 0xf4);
        host.writePhysical(PROGRAM, new Uint8Array(bytes));
        host.writeReg32('eip', PROGRAM);
        host.writeReg32('esp', STACK);
        for (;;)
        {
            host.runSlice(1 << 20);
            const at = host.readReg32('eip') >>> 0;
            if (at === PROGRAM + bytes.length)
            {
                assert.equal(host.readReg32('esp') >>> 0, STACK, 'the callee popped its arguments');
                return host.readReg32('eax') >>> 0;
            }
            if (!host.halted())
            {
                // A slice also ends when the translator has blocks to form.
                continue;
            }
            const trap = traps.get(at - 1);
            assert.ok(trap, `halted at ${hex(at)}, which is no trap`);
            const esp = host.readReg32('esp') >>> 0;
            const words = argBytesOf(trap.fn) >>> 2;
            const given = Array.from({ length: words },
                (unused, i)=>host.readU32(esp + 4 + 4 * i) | 0);
            reached.set(trap.name, (reached.get(trap.name) ?? 0) + 1);
            const answer = trap.fn.handler(given);
            assert.ok(!(answer instanceof Promise), `${trap.name} answered later`);
            host.writeReg32('eax', answer >>> 0);
            host.writeReg32('esp', esp + 4 + 4 * words);
            host.writeReg32('eip', host.readU32(esp));
        }
    };

    /**
     * The objects the program holds, by the name the program gives them: a
     * Direct3D 8 state block's handle among them, as the number it is.
     *
     * @type {Map<string, { pointer: number, kind: string, refs: number }>}
     */
    const held = new Map();
    held.set('root', {
        pointer: libraries[version.dll][version.entry].handler([version.nine ? 32 : 220]) >>> 0,
        kind: 'root', refs: 1,
    });

    /**
     * Calls `name` on the object held as `object`, through its vtable or
     * through its trap -- the host's path -- and says what the program got:
     * the HRESULT and what was written through the getter's pointer. A
     * string argument names an object held (`@name`); an object not held
     * leaves the call unmade, which both processes say alike.
     *
     * @param {string} object @param {string} name @param {(number | string)[]} args
     * @param {{ host?: boolean, out?: number, keep?: string, kind?: string }} [how]
     *     `out` bytes are read back from OUT; `keep` holds what was handed
     *     back at KEPT under that name, as an object of `kind` ('token' for a
     *     handle)
     */
    const call = (object, name, args, how = {})=>{
        const entry = held.get(object);
        /** @type {number[]} */
        const values = [];
        for (const arg of args)
        {
            const value = typeof arg === 'number' ? arg : held.get(arg.slice(1))?.pointer;
            if (value === undefined)
            {
                return 'not held';
            }
            values.push(value >>> 0);
        }
        if (!entry)
        {
            return 'not held';
        }
        const index = version.slots[entry.kind].findIndex(([slot])=>slot === name);
        assert.ok(index >= 0, `${name} is a method of the ${entry.kind}`);
        host.writePhysical(OUT, new Uint8Array(OUT_BYTES).fill(UNWRITTEN));
        writeU32(KEPT, 0);
        const named = `${version.iids[entry.kind]}::${name}`;
        const target = how.host
            ? trapOf.get(named)
            : host.readU32(host.readU32(entry.pointer) + 4 * (3 + index)) >>> 0;
        assert.ok(target, `${name} has a trap`);
        const before = reached.get(named) ?? 0;
        const hr = run(/** @type {number} */ (target), entry.pointer, values);
        if (!how.host)
        {
            made.set(named, (made.get(named) ?? 0) + 1);
            if ((reached.get(named) ?? 0) > before)
            {
                fellBack.set(named, (fellBack.get(named) ?? 0) + 1);
            }
        }
        const written = how.out ? ` ${Buffer.from(host.readPhysical(OUT, how.out)).toString('hex')}`
            : '';
        if (how.keep && hr === D3D_OK)
        {
            const pointer = host.readU32(KEPT) >>> 0;
            const already = held.get(how.keep);
            if (pointer !== 0)
            {
                known.set(pointer, known.get(pointer) ?? `${how.keep} #${known.size}`);
                held.set(how.keep, { pointer, kind: how.kind ?? 'surface',
                    refs: (already?.pointer === pointer ? already.refs : 0) + 1 });
            }
        }
        return `${hex(hr)}${written}`;
    };

    /** Every object the program was handed, by its place: a name both processes give alike. */
    const known = /** @type {Map<number, string>} */ (new Map());
    /**
     * What a getter says is bound, by its name, how many references are left once the one it gave
     * is given back - one bound lives on past the program's own - and the words beside it.
     *
     * @param {string} getter @param {number[]} args  `OUT` among them, and what lies past it
     */
    const given = (getter, args)=>{
        const answer = call('device', getter, args);
        const words = Array.from({ length: 3 }, (_, i)=>host.readU32(OUT + 4 * (i + 1)) >>> 0);
        const pointer = answer === hex(D3D_OK) && args.includes(OUT) ? host.readU32(OUT) >>> 0 : 0;
        return `${answer} ${pointer === 0 ? 'none' : `${known.get(pointer) ?? 'unknown'}, ${
            run(host.readU32(host.readU32(pointer) + 8) >>> 0, pointer, [])} left`} beside ${
            words.map(hex)}`;
    };
    /** The texture bound at a stage. @param {number} stage */
    const bound = stage=>given('GetTexture', [stage, OUT]);

    /** Lets go of a reference to an object held. @param {string} object */
    const release = object=>{
        const entry = held.get(object);
        if (!entry || entry.kind === 'token')
        {
            return 'not held';
        }
        run(host.readU32(host.readU32(entry.pointer) + 8) >>> 0, entry.pointer, []);
        entry.refs--;
        if (entry.refs <= 0)
        {
            held.delete(object);
        }
        // The count answered is the counts' gate's; this one says only that it went.
        return 'released';
    };

    /** A store of the program's own, which the write watch sees. @param {number} at @param {number} value */
    const store = (at, value)=>{
        // mov eax, [esp+4]; mov ecx, [esp+8]; mov [eax], ecx; ret 8
        storeCode ||= allocateCode(16);
        host.writePhysical(storeCode, new Uint8Array([0x8b, 0x44, 0x24, 4, 0x8b, 0x4c, 0x24, 8,
            0x89, 0x08, 0xc2, 8, 0]));
        run(storeCode, at, [value]);
    };
    let storeCode = 0;

    /** @param {number[]} words */
    const put = words=>host.writePhysical(DATA, new Uint8Array(new Uint32Array(words).buffer));

    const lose = ()=>losing.forEach(told=>told());

    /** The methods of an object held that have no routine: every call of one is the host's. */
    const onHost = (/** @type {string} */ object)=>{
        const { pointer, kind } = /** @type {{ pointer: number, kind: string }} */ (
            held.get(object));
        return version.slots[kind].map(([name])=>name).filter((_, index)=>
            host.readU32(host.readU32(pointer) + 4 * (3 + index)) >>> 0 < CODE);
    };

    /**
     * The device's ring: the bytes ever written into it, and the calls taken out. Its head stays
     * where it is as the ring is played, till near its end.
     */
    const ring = ()=>({
        head: host.readU32((host.readU32((held.get('device')?.pointer ?? 0) + 4) >>> 0)
            + SHADOW.COMMAND_HEAD) >>> 0,
        taken: /** @type {number} */ (graphics.shadow()?.commandCalls),
    });

    /** Whether what GetDevice wrote is the device held, and the count its Release then leaves. */
    const handedDevice = (/** @type {boolean} */ answered)=>{
        const pointer = answered ? host.readU32(OUT) >>> 0 : 0;
        return pointer === 0 ? 'none' : `${pointer === held.get('device')?.pointer} ${
            run(host.readU32(host.readU32(pointer) + 8) >>> 0, pointer, [])} left`;
    };

    /** The first words of what a call wrote. @param {number} count */
    const words = count=>Array.from({ length: count }, (_, at)=>
        host.readU32(OUT + at * 4) >>> 0);
    /** AddRef or Release of the object at a pointer: the count answered, and how many calls of
     * IUnknown's came to the host for it.
     * @param {number} pointer @param {'AddRef' | 'Release'} name */
    const countAt = (pointer, name)=>{
        const came = ()=>[...reached].filter(([trap])=>/::(AddRef|Release)$/.test(trap))
            .reduce((sum, [, times])=>sum + times, 0);
        const before = came();
        const left = run(host.readU32(host.readU32(pointer) + (name === 'AddRef' ? 4 : 8)) >>> 0,
            pointer, []);
        return [left, came() - before];
    };
    /** @param {number} at */
    const wordAt = at=>host.readU32(at) >>> 0;
    /** What Release of the object at a pointer leaves. @param {number} pointer */
    const releaseAt = pointer=>run(host.readU32(host.readU32(pointer) + 8) >>> 0, pointer, []);
    /** QueryInterface for `id`: its answer, the pointer it wrote, and the reference given back. */
    const query = (/** @type {string} */ object, /** @type {string} */ id)=>{
        const { pointer } = /** @type {{ pointer: number }} */ (held.get(object));
        const table = host.readU32(pointer);
        host.writePhysical(KEPT, guidBytes(id));
        const hr = run(host.readU32(table) >>> 0, pointer, [KEPT, OUT]);
        const answered = host.readU32(OUT) >>> 0;
        const left = answered === 0 ? 0 : run(host.readU32(table + 8) >>> 0,
            answered, []);
        return { hr, same: answered === pointer, left };
    };

    return { words, countAt, wordAt,
        releaseAt, query, onHost, call, release, given, bound, store, put, lose, held,
        divergences, made, fellBack, reached, version, ring, setMode, handedDevice,
        processing: options.processing };
}

/** @typedef {ReturnType<typeof machine>} Machine */

/**
 * One step of a program: what it is called in a report, and what it does --
 * the answers the program got, in order.
 *
 * @typedef {{ label: string, run: (m: Machine) => string | string[] }} Step
 */

/** A seeded generator, so a failing program can be run again. @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    const next = ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        /** @param {number} n */
        int: n=>Math.floor(next() * n),
        /** @template T @param {readonly T[]} values @returns {T} */
        pick: values=>values[Math.floor(next() * values.length)],
        /** @param {number} p */
        chance: p=>next() < p,
        u32: ()=>Math.floor(next() * 4294967296) >>> 0,
    };
}

/** @typedef {ReturnType<typeof random>} Random */

/** The render states each version's device answers for, read off a device of its own. */
const answered = (/** @type {Version} */ version)=>{
    const d3d = version.factory({});
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: 1, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 64, backBufferFormat: D3DFMT_X8R8G8B8, enableAutoDepthStencil: true,
        autoDepthStencilFormat: D3DFMT_D24S8 }, out, version.nine ? undefined : 0), D3D_OK);
    return Array.from({ length: 300 }, (unused, state)=>state)
        .filter(state=>out.device.GetRenderState(state, {}) === D3D_OK);
};

/** States past the block and the device: the edges a getter must leave to the host. */
const EDGE_STATES = [0, 1, 5, 6, 10, 11, 255, 256, 257, 300, 0x7fffffff, 0xffffffff];
const VALUES = [0, 1, 2, 3, 4, 7, 0xff, 0x100, 0x3f800000, 0x80000000, 0xffffffff];
/**
 * Transform types: VIEW, PROJECTION and the eight texture matrices, WORLD and
 * WORLD1..3, and the numbers about them a device refuses or the block has no
 * slot for.
 */
const TRANSFORMS = [2, 3, 16, 17, 18, 19, 20, 21, 22, 23, 256, 257, 258, 259];
const EDGE_TRANSFORMS = [0, 1, 4, 15, 24, 25, 255, 260, 511, 512, 0x80000000, 0xffffffff];
/** Samplers: sixteen pixel ones, the displacement map's and four vertex ones, and past them. */
const EDGE_SAMPLERS = [16, 255, 256, 257, 258, 259, 260, 261, 0xffffffff];
/** Float bit patterns a matrix or a depth range may hold: zero both ways, NaNs, infinities. */
const EDGE_FLOATS = [0x80000000, 0x7fc00000, 0x7fc00001, 0xffc00000, 0x7f800001, 0x7f800000,
    0xff800000, 0x00000001];

/** @param {Random} rng */
const value = rng=>(rng.chance(0.5) ? rng.pick(VALUES) : rng.u32());

/** D3DVSD_STREAM(0), D3DVSD_REG(D3DVSDE_POSITION, D3DVSDT_FLOAT3), D3DVSD_END(). */
const DECLARATION = [0x20000000, 0x40020000, 0xffffffff];
/** vs_1_1: dp4 oPos.x..w, v0, c0..c3 -- Wine's simple_vs. */
const VERTEX_SHADER = [0xfffe0101,
    0x00000009, 0xc0010000, 0x90e40000, 0xa0e40000, 0x00000009, 0xc0020000, 0x90e40000, 0xa0e40001,
    0x00000009, 0xc0040000, 0x90e40000, 0xa0e40002, 0x00000009, 0xc0080000, 0x90e40000, 0xa0e40003,
    0x0000ffff];
/** ps_1_1: def c1, tex t0, dp3, mul, mul -- Wine's simple_ps. */
const PIXEL_SHADER = [0xffff0101,
    0x00000051, 0xa00f0001, 0x3f800000, 0x00000000, 0x00000000, 0x00000000, 0x00000042, 0xb00f0000,
    0x00000008, 0x800f0000, 0xa0e40001, 0xa0e40000, 0x00000005, 0x800f0000, 0x90e40000, 0x80e40000,
    0x00000005, 0x800f0000, 0xb0e40000, 0x80e40000, 0x0000ffff];
/**
 * What Direct3D 8's SetVertexShader is given: vertex formats with a
 * position, without one and with bits no format has, and numbers no shader
 * was handed back as.
 */
const VERTEX_SHADER_VALUES = [0x002, 0x112, 0x142, 0x152, 0x1c4, 0x000, 0x100, 0x400, 0x401,
    0x80000001, 0xffffffff];

/** A signalling NaN: what a float's trip through a number makes quiet. */
const SIGNALLING = 0x7f800001;

/**
 * @param {Random} rng @param {number} edge  how likely a value is a pattern of `EDGE_FLOATS`
 * @param {boolean} [quiet]  no signalling NaN among them
 */
const matrix = (rng, edge, quiet = false)=>Array.from({ length: 16 }, ()=>{
    const pattern = rng.chance(edge) ? rng.pick(EDGE_FLOATS) : floats([rng.int(64) / 8 - 4])[0];
    return quiet && pattern === SIGNALLING ? 0x7fc00001 : pattern;
});

/** @param {Random} rng @param {boolean} quiet */
const viewport = (rng, quiet)=>{
    const depth = ()=>floats([rng.pick([0, 0.25, 0.5, 1, 1.5, -0.5])])[0];
    const edge = ()=>{
        const pattern = rng.pick(EDGE_FLOATS);
        return quiet && pattern === SIGNALLING ? 0x7fc00001 : pattern;
    };
    return [
        rng.chance(0.1) ? 0xfffffffc : rng.int(24),
        rng.chance(0.1) ? 0x80000000 : rng.int(24),
        rng.chance(0.1) ? 0 : 1 + rng.int(72),
        rng.chance(0.1) ? 0 : 1 + rng.int(72),
        rng.chance(0.05) ? edge() : depth(),
        rng.chance(0.05) ? edge() : depth(),
    ];
};

/**
 * The getters of a version, as steps: a pointer, or none (`OUT` or 0).
 *
 * @param {Version} version
 */
const getters = version=>({
    /** @param {number} state @param {boolean} [none] */
    renderState: (state, none)=>/** @type {Step} */ ({
        label: `GetRenderState(${hex(state)}${none ? ', NULL' : ''})`,
        run: m=>m.call('device', 'GetRenderState', [state, none ? 0 : OUT], { out: 4 }),
    }),
    /** @param {number} type @param {boolean} [none] */
    transform: (type, none)=>/** @type {Step} */ ({
        label: `GetTransform(${hex(type)}${none ? ', NULL' : ''})`,
        run: m=>m.call('device', 'GetTransform', [type, none ? 0 : OUT], { out: 64 }),
    }),
    /** @param {number} stage @param {number} type @param {boolean} [none] */
    stageState: (stage, type, none)=>/** @type {Step} */ ({
        label: `GetTextureStageState(${hex(stage)}, ${hex(type)}${none ? ', NULL' : ''})`,
        run: m=>m.call('device', 'GetTextureStageState', [stage, type, none ? 0 : OUT],
            { out: 4 }),
    }),
    /** @param {boolean} [none] */
    viewport: none=>/** @type {Step} */ ({
        label: `GetViewport(${none ? 'NULL' : ''})`,
        run: m=>m.call('device', 'GetViewport', [none ? 0 : OUT], { out: 24 }),
    }),
    /** @param {boolean} [none] */
    scissor: none=>/** @type {Step} */ ({
        label: `GetScissorRect(${none ? 'NULL' : ''})`,
        run: m=>(version.nine
            ? m.call('device', 'GetScissorRect', [none ? 0 : OUT], { out: 16 })
            : 'none'),
    }),
    /** @param {boolean} [none] */
    creation: none=>/** @type {Step} */ ({
        label: `GetCreationParameters(${none ? 'NULL' : ''})`,
        run: m=>(version.nine
            ? m.call('device', 'GetCreationParameters', [none ? 0 : OUT], { out: 16 })
            : 'none'),
    }),
    /** @param {number} sampler @param {number} type @param {boolean} [none] */
    samplerState: (sampler, type, none)=>/** @type {Step} */ ({
        label: `GetSamplerState(${hex(sampler)}, ${hex(type)}${none ? ', NULL' : ''})`,
        run: m=>(version.nine
            ? m.call('device', 'GetSamplerState', [sampler, type, none ? 0 : OUT], { out: 4 })
            : 'none'),
    }),
    /** @param {'GetVertexShader' | 'GetPixelShader'} name @param {boolean} [none] */
    shader: (name, none)=>/** @type {Step} */ ({
        label: `${name}(${none ? 'NULL' : ''})`,
        run: m=>(version.nine ? 'none'
            : m.call('device', name, [none ? 0 : OUT], { out: 4 })),
    }),
    /** @param {string} surface @param {boolean} [none] */
    desc: (surface, none)=>/** @type {Step} */ ({
        label: `${surface}.GetDesc(${none ? 'NULL' : ''})`,
        run: m=>m.call(surface, 'GetDesc', [none ? 0 : OUT], { out: 32 }),
    }),
    /** @param {string} texture @param {number} level @param {boolean} [none] */
    levelDesc: (texture, level, none)=>/** @type {Step} */ ({
        label: `${texture}.GetLevelDesc(${hex(level)}${none ? ', NULL' : ''})`,
        run: m=>m.call(texture, 'GetLevelDesc', [level, none ? 0 : OUT], { out: 32 }),
    }),
});

/** The surfaces a program may hold, by the name the steps give them. */
const SURFACES = ['back', 'current', 'depth', 'target', 'zbuffer', 'level'];

/**
 * The textures a program may hold, by the name the steps give them: width,
 * height, levels (0 for the whole chain), usage, format and pool. Those in
 * the default pool are let go before a Reset that is to go ahead.
 *
 * @type {Record<string, number[]>}
 */
const TEXTURES = {
    texture: [16, 16, 0, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED],
    packed: [32, 8, 3, 0, D3DFMT_DXT1, D3DPOOL_MANAGED],
    plain: [8, 4, 0, 0, D3DFMT_R5G6B5, D3DPOOL_SYSTEMMEM],
    dynamic: [8, 8, 1, D3DUSAGE_DYNAMIC, D3DFMT_X8R8G8B8, D3DPOOL_DEFAULT],
    drawn: [32, 16, 1, D3DUSAGE_RENDERTARGET, D3DFMT_X8R8G8B8, D3DPOOL_DEFAULT],
};
const TEXTURE_NAMES = Object.keys(TEXTURES);
/** What a program binds besides textures, by the name the steps give it. */
const BOUND_NAMES = ['vertices', 'instances', 'indices', 'declaration', 'vsh', 'psh'];
/**
 * The call that makes one of them; Direct3D 8 has the buffers alone as objects.
 *
 * @param {Version} version @param {string} name @returns {Step}
 */
const createBound = (version, name)=>({
    label: `create ${name}`,
    run: m=>{
        const last = version.nine ? [0] : [];
        const keep = { keep: name, kind: 'bound' };
        switch (name)
        {
            case 'vertices':
            case 'instances':
                return m.call('device', 'CreateVertexBuffer', [96, 0, 0, D3DPOOL_MANAGED, KEPT,
                    ...last], keep);
            case 'indices':
                return m.call('device', 'CreateIndexBuffer', [96, 0, 101, D3DPOOL_MANAGED, KEPT,
                    ...last], keep);
            case 'declaration':
                // A position of three floats, and D3DDECL_END.
                m.put([0, 0x00000002, 0x000000ff, 0x00000011]);
                break;
            default:
                m.put(name === 'vsh' ? [0xfffe0101, 0x0000ffff] : [0xffff0101, 0x0000ffff]);
        }
        return version.nine ? m.call('device', ({ declaration: 'CreateVertexDeclaration',
            vsh: 'CreateVertexShader', psh: 'CreatePixelShader' })[name] ?? '', [DATA, KEPT], keep)
            : 'none';
    },
});
/**
 * The setters of them, each with arguments of its own.
 *
 * @param {Version} version @param {Random} rng @returns {[string, (number | string)[]][]}
 */
const boundSetters = (version, rng)=>{
    /** @param {string[]} names */
    const one = (...names)=>(rng.chance(0.25) ? 0 : `@${rng.pick(names)}`);
    const stream = rng.chance(0.95) ? rng.int(3) : rng.pick([15, 16, 0xffffffff]);
    const stride = rng.pick([0, 12, 16, 24]);
    return version.nine
        ? [['SetStreamSource', [stream, one('vertices', 'instances'), 4 * rng.int(4), stride]],
            ['SetStreamSource', [stream, one('vertices', 'instances'), 4 * rng.int(4), stride]],
            ['SetIndices', [one('indices')]], ['SetVertexDeclaration', [one('declaration')]],
            ['SetFVF', [rng.pick([0, 0x002, 0x112, 0x142, 0x400])]],
            ['SetVertexShader', [one('vsh')]], ['SetPixelShader', [one('psh')]]]
        : [['SetStreamSource', [stream, one('vertices', 'instances'), stride]],
            ['SetIndices', [one('indices'), rng.int(8)]]];
};
/**
 * And their getters: one for each, with every pointer beside the object's given or none.
 *
 * @param {Version} version @param {number} index  a stream, or a stage from it
 * @param {boolean} alone  no pointer beside @param {boolean} none  not the object's either
 * @returns {[string, number[]][]}
 */
const boundGetters = (version, index, alone, none)=>{
    const out = none ? 0 : OUT;
    const beside = (/** @type {number} */ at)=>(alone ? 0 : OUT + 4 * at);
    return version.nine
        ? [['GetTexture', [index, out]], ['GetTexture', [(256 + index) >>> 0, out]],
            ['GetStreamSource', [index, out, beside(1), beside(2)]], ['GetIndices', [out]],
            ['GetVertexDeclaration', [out]], ['GetFVF', [none ? 0 : OUT + 4]],
            ['GetVertexShader', [out]], ['GetPixelShader', [out]]]
        : [['GetTexture', [index, out]], ['GetStreamSource', [index, out, beside(1)]],
            ['GetIndices', [out, beside(1)]]];
};
/** Levels past any of them, and past the table a texture's block holds. */
const EDGE_LEVELS = [5, 6, 15, 16, 17, 0xffffffff];

/**
 * The call that makes a texture, by the name the steps give it.
 *
 * @param {Version} version @param {string} name
 * @returns {Step}
 */
const createTexture = (version, name)=>({
    label: `CreateTexture as ${name}`,
    run: m=>m.call('device', 'CreateTexture', [...TEXTURES[name], KEPT, ...version.nine ? [0] : []],
        { keep: name, kind: 'texture' }),
});

/**
 * The shader constants of a version: what a call's name ends with, how many registers there are
 * and the words of each.
 *
 * @param {Version} version @returns {[string, number, number][]}
 */
const constantsOf = version=>(version.nine
    ? ['Vertex', 'Pixel'].flatMap(stage=>/** @type {[string, number, number][]} */ ([
        [`${stage}ShaderConstantF`, stage === 'Vertex' ? 256 : 224, 4],
        [`${stage}ShaderConstantI`, 16, 4], [`${stage}ShaderConstantB`, 16, 1]]))
    : [['VertexShaderConstant', 256, 4], ['PixelShaderConstant', 8, 4]]);

/**
 * Four registers read back, all a process's room for an answer holds.
 *
 * @param {string} name @param {number} start @param {number} width  words of one
 * @param {number} [count] @param {boolean} [none]  with no pointer
 * @returns {Step}
 */
const getConstants = (name, start, width, count = 4, none = false)=>({
    label: `Get${name}(${hex(start)}, ${none ? 'NULL' : count})`,
    run: m=>m.call('device', `Get${name}`, [start, none ? 0 : OUT, count],
        { out: 4 * width * 4 }),
});

/**
 * Every getter over the whole of its domain, edges included: what the
 * process answers for each.
 *
 * @param {Version} version @param {number[]} states
 * @returns {Step}
 */
const sweep = (version, states)=>{
    const get = getters(version);
    /** @type {Step[]} */
    const steps = [
        ...[...new Set([...states, ...EDGE_STATES])].map(state=>get.renderState(state)),
        ...[...TRANSFORMS, ...EDGE_TRANSFORMS].map(type=>get.transform(type)),
        ...Array.from({ length: 9 * 34 }, (unused, i)=>get.stageState(Math.floor(i / 34), i % 34)),
        get.stageState(0, 0x101),
        get.stageState(0xffffffff, 1),
        get.viewport(),
        ...(version.nine
            ? [...Array.from({ length: 16 }, (unused, i)=>i), ...EDGE_SAMPLERS]
                .flatMap(sampler=>Array.from({ length: 17 }, (unused, type)=>
                    get.samplerState(sampler, type)))
            : []),
        ...(version.nine ? SURFACES.map(surface=>get.desc(surface))
            : [get.shader('GetVertexShader'), get.shader('GetPixelShader')]),
        ...TEXTURE_NAMES.flatMap(texture=>[...Array.from({ length: 6 }, (unused, level)=>level),
            ...EDGE_LEVELS].map(level=>get.levelDesc(texture, level))),
        ...TEXTURE_NAMES.map(texture=>get.levelDesc(texture, 0, true)),
        ...constantsOf(version).flatMap(([name, registers, width])=>
            Array.from({ length: registers / 4 + 1 }, (unused, k)=>
                getConstants(name, k * 4, width))),
    ];
    return {
        label: 'every getter',
        run: m=>[...steps.map(step=>`${step.label} = ${step.run(m)}`),
            ...Array.from({ length: 18 }, (unused, index)=>
                boundGetters(version, index, false, false)
                    .map(([name, args])=>`${name} ${index} = ${m.given(name, args)}`)).flat()],
    };
};

/**
 * What a program does before it plays: a device, a render target and a
 * depth surface of its own, textures and a level of one, the back
 * buffer, and a state block of everything.
 *
 * @param {Version} version
 * @returns {Step[]}
 */
const setup = version=>[
    { label: 'CreateDevice', run: m=>{
        m.put(version.present(64, 64));
        return m.call('root', 'CreateDevice', [0, D3DDEVTYPE_HAL, HWND,
            m.processing ?? D3DCREATE_HARDWARE_VERTEXPROCESSING, DATA, KEPT],
        { keep: 'device', kind: 'device' });
    } },
    ...acquire(version, 'target'),
    ...acquire(version, 'zbuffer'),
    ...acquire(version, 'back'),
    ...TEXTURE_NAMES.map(name=>createTexture(version, name)),
    ...BOUND_NAMES.map(name=>createBound(version, name)),
    ...acquire(version, 'level'),
    stateBlock(version, 'all', 1),
];

/**
 * The call that hands a program a surface, by the name the steps give it.
 *
 * @param {Version} version @param {string} surface
 * @returns {Step[]}
 */
function acquire(version, surface){
    const keep = { keep: surface, kind: 'surface' };
    /** @type {Record<string, (m: Machine) => string>} */
    const ways = version.nine
        ? {
            back: m=>m.call('device', 'GetBackBuffer', [0, 0, 0, KEPT], keep),
            current: m=>m.call('device', 'GetRenderTarget', [0, KEPT], keep),
            depth: m=>m.call('device', 'GetDepthStencilSurface', [KEPT], keep),
            target: m=>m.call('device', 'CreateRenderTarget',
                [32, 16, D3DFMT_X8R8G8B8, 0, 0, 0, KEPT, 0], keep),
            zbuffer: m=>m.call('device', 'CreateDepthStencilSurface',
                [32, 16, D3DFMT_D24X8, 0, 0, 0, KEPT, 0], keep),
            level: m=>m.call('texture', 'GetSurfaceLevel', [1, KEPT], keep),
        }
        : {
            back: m=>m.call('device', 'GetBackBuffer', [0, 0, KEPT], keep),
            current: m=>m.call('device', 'GetRenderTarget', [KEPT], keep),
            depth: m=>m.call('device', 'GetDepthStencilSurface', [KEPT], keep),
            target: m=>m.call('device', 'CreateRenderTarget',
                [32, 16, D3DFMT_X8R8G8B8, 0, 0, KEPT], keep),
            zbuffer: m=>m.call('device', 'CreateDepthStencilSurface',
                [32, 16, D3DFMT_D24X8, 0, KEPT], keep),
            level: m=>m.call('texture', 'GetSurfaceLevel', [1, KEPT], keep),
        };
    return [{ label: `acquire ${surface}`, run: ways[surface] }];
}

/**
 * A state block of a type, made on the host: an interface in Direct3D 9, a
 * handle in Direct3D 8.
 *
 * @param {Version} version @param {string} name @param {number} type
 * @returns {Step}
 */
function stateBlock(version, name, type){
    return {
        label: `CreateStateBlock(${type}) as ${name}`,
        run: m=>m.call('device', 'CreateStateBlock', [type, KEPT],
            { keep: name, kind: version.nine ? 'block' : 'token' }),
    };
}

/**
 * The calls a random program is made of, each a step from the generator.
 * `skip` names the kinds of step left out of it.
 *
 * @param {Version} version @param {number[]} states @param {Random} rng
 * @param {ReadonlySet<string>} skip
 * @returns {Step}
 */
function randomStep(version, states, rng, skip){
    const get = getters(version);
    /** @param {string} kind */
    const through = kind=>(rng.chance(0.2) && !skip.has(`${kind} host`) ? { host: true } : {});
    const state = ()=>(rng.chance(0.85) ? rng.pick(states) : rng.pick(EDGE_STATES));
    const transform = ()=>(rng.chance(0.85) ? rng.pick(TRANSFORMS) : rng.pick(EDGE_TRANSFORMS));
    const stage = ()=>(rng.chance(0.9) ? rng.int(8) : rng.pick([8, 16, 0xffffffff]));
    const stageType = ()=>(rng.chance(0.95) ? rng.int(34) : rng.pick([0x101, 0xffffffff]));
    const sampler = ()=>(rng.chance(0.85) ? rng.int(16) : rng.pick(EDGE_SAMPLERS));
    const samplerType = ()=>(rng.chance(0.95) ? rng.int(17) : rng.pick([0x101, 0xffffffff]));
    /** A sampler and a type the device takes. */
    const taken = ()=>[rng.chance(0.85) ? rng.int(16) : 256 + rng.int(5), 1 + rng.int(13)];
    const none = ()=>rng.chance(0.05);
    const blocks = ['all', 'pixel', 'vertex', 'recorded'];
    /** @type {[string, number, () => Step][]} */
    const kinds = [
        ['SetRenderState', 14, ()=>{
            const at = skip.has('SetRenderState edge') ? rng.pick(states) : state();
            const set = value(rng);
            const how = through('SetRenderState');
            return { label: `SetRenderState(${hex(at)}, ${hex(set)})${how.host ? ' host' : ''}`,
                run: m=>m.call('device', 'SetRenderState', [at, set], how) };
        }],
        ['GetRenderState', 14, ()=>get.renderState(state(), none())],
        ['SetTransform', 8, ()=>{
            const type = skip.has('SetTransform edge') ? rng.pick(TRANSFORMS) : transform();
            const words = matrix(rng, 0.02, skip.has('signalling NaN matrix'));
            const how = through('SetTransform');
            const pointer = rng.chance(0.03) ? 0 : DATA;
            return { label: `SetTransform(${hex(type)}, ${pointer ? words.map(hex).join(' ')
                : 'NULL'})${how.host ? ' host' : ''}`,
            run: m=>{
                m.put(words);
                return m.call('device', 'SetTransform', [type, pointer], how);
            } };
        }],
        ['MultiplyTransform', 2, ()=>{
            const type = transform();
            const words = matrix(rng, 0);
            return { label: `MultiplyTransform(${hex(type)}, ${words.map(hex).join(' ')})`,
                run: m=>{
                    m.put(words);
                    return m.call('device', 'MultiplyTransform', [type, DATA]);
                } };
        }],
        ['GetTransform', 8, ()=>get.transform(transform(), none())],
        ['SetTextureStageState', 10, ()=>{
            const at = stage();
            const type = stageType();
            const set = value(rng);
            const how = through('SetTextureStageState');
            return { label: `SetTextureStageState(${hex(at)}, ${hex(type)}, ${hex(set)})`
                + `${how.host ? ' host' : ''}`,
            run: m=>m.call('device', 'SetTextureStageState', [at, type, set], how) };
        }],
        ['GetTextureStageState', 10, ()=>get.stageState(stage(), stageType(), none())],
        ['SetSamplerState', version.nine ? 10 : 0, ()=>{
            const [at, type] = skip.has('SetSamplerState edge') ? taken()
                : [sampler(), samplerType()];
            const set = value(rng);
            const how = through('SetSamplerState');
            return { label: `SetSamplerState(${hex(at)}, ${hex(type)}, ${hex(set)})`
                + `${how.host ? ' host' : ''}`,
            run: m=>m.call('device', 'SetSamplerState', [at, type, set], how) };
        }],
        ['GetSamplerState', version.nine ? 10 : 0, ()=>get.samplerState(sampler(), samplerType(),
            none())],
        ['SetConstants', 14, ()=>{
            const [name, registers, width] = rng.pick(constantsOf(version));
            const start = rng.chance(0.8) ? rng.int(8) : registers - rng.int(5);
            const count = rng.int(5);
            const words = Array.from({ length: Math.max(count * width, 1) }, ()=>value(rng));
            const how = through('SetConstants');
            return { label: `Set${name}(${hex(start)}, ${words.map(hex).join(' ')}, ${count})`
                + `${how.host ? ' host' : ''}`,
            run: m=>{
                m.put(words);
                return m.call('device', `Set${name}`, [start, DATA, count], how);
            } };
        }],
        ['GetConstants', 6, ()=>{
            const [name, registers, width] = rng.pick(constantsOf(version));
            return getConstants(name, rng.chance(0.8) ? rng.int(8) : registers - rng.int(5), width,
                rng.int(5), none());
        }],
        ['SetViewport', 6, ()=>{
            const words = viewport(rng, skip.has('signalling NaN viewport'));
            const how = through('SetViewport');
            const pointer = rng.chance(0.03) ? 0 : DATA;
            return { label: `SetViewport(${pointer ? words.map(hex).join(' ') : 'NULL'})`
                + `${how.host ? ' host' : ''}`,
            run: m=>{
                m.put(words);
                return m.call('device', 'SetViewport', [pointer], how);
            } };
        }],
        ['GetViewport', 6, ()=>get.viewport(none())],
        ['GetCreationParameters', version.nine ? 2 : 0, ()=>get.creation(none())],
        ['SetScissorRect', version.nine ? 4 : 0, ()=>{
            // Larger than the target, inverted and negative are kept as given.
            const words = [0, 0, 0, 0].map(()=>(rng.chance(0.1) ? 0xfffffff0 + rng.int(16)
                : rng.int(96)));
            const how = through('SetScissorRect');
            const pointer = rng.chance(0.03) ? 0 : DATA;
            return { label: `SetScissorRect(${pointer ? words.map(hex).join(' ') : 'NULL'})`
                + `${how.host ? ' host' : ''}`,
            run: m=>{
                m.put(words);
                return m.call('device', 'SetScissorRect', [pointer], how);
            } };
        }],
        ['SetSoftwareVertexProcessing', version.nine ? 6 : 0, ()=>{
            const on = rng.pick([0, 0, 1, 1, 0x100, 0xffffffff]);
            const how = through('SetSoftwareVertexProcessing');
            return { label: `SetSoftwareVertexProcessing(${hex(on)})${how.host ? ' host' : ''}`,
                run: m=>m.call('device', 'SetSoftwareVertexProcessing', [on], how) };
        }],
        ['GetSoftwareVertexProcessing', version.nine ? 6 : 0, ()=>({
            label: 'GetSoftwareVertexProcessing()',
            run: m=>m.call('device', 'GetSoftwareVertexProcessing', []) })],
        ['GetDevice', 9, ()=>{
            const [kind, name] = rng.pick([['texture', rng.pick(TEXTURE_NAMES)],
                ['surface', rng.pick(SURFACES)]]);
            const missing = none();
            return { label: `${name}.GetDevice(${missing ? 'NULL' : ''}) of a ${kind}`, run: m=>{
                // The pointer is each process's own: which object it is says whether they agree.
                const answer = m.call(name, 'GetDevice', [missing ? 0 : OUT]);
                return [answer, m.handedDevice(answer === hex(D3D_OK))];
            } };
        }],
        ['GetScissorRect', version.nine ? 5 : 0, ()=>get.scissor(none())],
        ['GetDesc', version.nine ? 4 : 0, ()=>get.desc(rng.pick(SURFACES), none())],
        ['GetLevelDesc', 5, ()=>get.levelDesc(rng.pick(TEXTURE_NAMES),
            rng.chance(0.85) ? rng.int(5) : rng.pick(EDGE_LEVELS), none())],
        ['CreateTexture', 1, ()=>createTexture(version, rng.pick(TEXTURE_NAMES))],
        ['SetTexture', 10, ()=>{
            const at = rng.chance(0.95) ? rng.int(8) : rng.pick([8, 16, 257]);
            const texture = rng.chance(0.2) ? 0 : `@${rng.pick(TEXTURE_NAMES)}`;
            const how = through('SetTexture');
            return { label: `SetTexture(${at}, ${texture})${how.host ? ' host' : ''}`,
                run: m=>m.call('device', 'SetTexture', [at, texture], how) };
        }],
        ['GetTexture', 4, ()=>{
            const at = rng.int(8);
            return { label: `GetTexture(${at})`, run: m=>m.bound(at) };
        }],
        ['SetBound', 16, ()=>{
            const [name, args] = rng.pick(boundSetters(version, rng));
            const how = through('SetBound');
            return { label: `${name}(${args.join(', ')})${how.host ? ' host' : ''}`,
                run: m=>m.call('device', name, args, how) };
        }],
        ['GetBound', 16, ()=>{
            const [name, args] = rng.pick(boundGetters(version, rng.chance(0.9) ? rng.int(3)
                : rng.pick([15, 16, 255, 0xffffffff]), rng.chance(0.2), none()));
            return { label: `${name}(${args.map(hex).join(', ')})`,
                run: m=>m.given(name, args) };
        }],
        ['CreateBound', 2, ()=>createBound(version, rng.pick(BOUND_NAMES))],
        ['release bound', 2, ()=>{
            const name = rng.pick(BOUND_NAMES);
            return { label: `${name}.Release`, run: m=>m.release(name) };
        }],
        ['DrawPrimitiveUP', 2, ()=>{
            const indexed = rng.chance(0.5);
            const primitives = rng.pick([0, 1, 1, 1]);
            const last = [DATA, 16];
            return { label: `BeginScene, Draw${indexed ? 'Indexed' : ''}PrimitiveUP, EndScene`,
                run: m=>[m.call('device', 'BeginScene', []), indexed
                    ? m.call('device', 'DrawIndexedPrimitiveUP',
                        [4, 0, 3, primitives, DATA, 101, ...last])
                    : m.call('device', 'DrawPrimitiveUP', [4, primitives, ...last]),
                m.call('device', 'EndScene', [])] };
        }],
        ['release texture', 2, ()=>{
            const texture = rng.pick(TEXTURE_NAMES);
            return { label: `${texture}.Release`, run: m=>m.release(texture) };
        }],
        ['LockRect', 2, ()=>{
            const texture = rng.pick(TEXTURE_NAMES);
            const level = rng.chance(0.9) ? rng.int(4) : rng.pick(EDGE_LEVELS);
            const how = through('LockRect');
            const unlock = rng.chance(0.7);
            // The address handed back is where each process's heap put the
            // level, so only the answers are compared.
            return { label: `${texture}.LockRect(${hex(level)})${unlock ? ', UnlockRect' : ''}`
                + `${how.host ? ' host' : ''}`,
            run: m=>[m.call(texture, 'LockRect', [level, OUT, 0, 0], how),
                ...unlock ? [m.call(texture, 'UnlockRect', [level], how)] : []] };
        }],
        ['acquire', 3, ()=>acquire(version, rng.pick(SURFACES))[0]],
        ['release', 2, ()=>{
            const surface = rng.pick(SURFACES);
            return { label: `${surface}.Release`, run: m=>m.release(surface) };
        }],
        ['SetRenderTarget', 3, ()=>{
            const target = rng.pick(['@target', '@back', '@current', 0]);
            const depth = rng.pick(['@zbuffer', '@depth', 0]);
            const index = rng.chance(0.85) ? 0 : rng.pick([1, 3, 4]);
            return { label: `SetRenderTarget(${index}, ${target}, ${depth})`,
                run: m=>(version.nine
                    ? [m.call('device', 'SetRenderTarget', [index, target]),
                        m.call('device', 'SetDepthStencilSurface', [depth])]
                    : m.call('device', 'SetRenderTarget', [target, depth])) };
        }],
        ['Reset', 2, ()=>{
            const [width, height] = rng.pick([[64, 64], [32, 48], [48, 32]]);
            const bare = rng.chance(0.7);
            return { label: `Reset(${width}x${height})${bare ? ', every surface released' : ''}`,
                run: m=>{
                    const answers = [];
                    if (skip.has('Reset recording'))
                    {
                        answers.push(m.call('device', 'EndStateBlock', [KEPT],
                            { keep: 'recorded', kind: version.nine ? 'block' : 'token' }));
                    }
                    if (bare)
                    {
                        for (const texture of ['dynamic', 'drawn'])
                        {
                            while (m.held.has(texture))
                            {
                                answers.push(m.release(texture));
                            }
                        }
                        for (const surface of SURFACES)
                        {
                            while (m.held.has(surface))
                            {
                                answers.push(m.release(surface));
                            }
                        }
                    }
                    m.put(version.present(width, height));
                    answers.push(m.call('device', 'Reset', [DATA]));
                    return answers;
                } };
        }],
        ['CreateVertexShader', version.nine ? 0 : 1, ()=>({ label: 'CreateVertexShader as vs',
            run: m=>{
                m.put([...DECLARATION, ...VERTEX_SHADER]);
                return m.call('device', 'CreateVertexShader',
                    [DATA, DATA + 4 * DECLARATION.length, KEPT, 0], { keep: 'vs', kind: 'token' });
            } })],
        ['CreatePixelShader', version.nine ? 0 : 1, ()=>({ label: 'CreatePixelShader as ps',
            run: m=>{
                m.put(PIXEL_SHADER);
                return m.call('device', 'CreatePixelShader', [DATA, KEPT],
                    { keep: 'ps', kind: 'token' });
            } })],
        ['SetVertexShader', version.nine ? 0 : 6, ()=>{
            const set = rng.chance(0.4) ? '@vs' : rng.chance(0.9) ? rng.pick(VERTEX_SHADER_VALUES)
                : rng.u32();
            const how = through('SetVertexShader');
            return { label: `SetVertexShader(${typeof set === 'string' ? set : hex(set)})`
                + `${how.host ? ' host' : ''}`,
            run: m=>m.call('device', 'SetVertexShader', [set], how) };
        }],
        ['SetPixelShader', version.nine ? 0 : 5, ()=>{
            const set = rng.chance(0.5) ? '@ps' : rng.chance(0.7) ? 0 : rng.u32();
            const how = through('SetPixelShader');
            return { label: `SetPixelShader(${typeof set === 'string' ? set : hex(set)})`
                + `${how.host ? ' host' : ''}`,
            run: m=>m.call('device', 'SetPixelShader', [set], how) };
        }],
        ['GetVertexShader', version.nine ? 0 : 6, ()=>get.shader('GetVertexShader', none())],
        ['GetPixelShader', version.nine ? 0 : 6, ()=>get.shader('GetPixelShader', none())],
        ['DeleteShader', version.nine ? 0 : 1, ()=>{
            const pixel = rng.chance(0.5);
            return { label: pixel ? 'DeletePixelShader(@ps)' : 'DeleteVertexShader(@vs)',
                run: m=>(pixel ? m.call('device', 'DeletePixelShader', ['@ps'])
                    : m.call('device', 'DeleteVertexShader', ['@vs'])) };
        }],
        ['CreateStateBlock', 2, ()=>{
            const type = rng.pick([1, 2, 3, 0, 4]);
            return stateBlock(version, ['all', 'all', 'pixel', 'vertex', 'none'][type], type);
        }],
        ['BeginStateBlock', 1, ()=>({ label: 'BeginStateBlock',
            run: m=>m.call('device', 'BeginStateBlock', []) })],
        ['EndStateBlock', 3, ()=>({ label: 'EndStateBlock as recorded',
            run: m=>m.call('device', 'EndStateBlock', [KEPT],
                { keep: 'recorded', kind: version.nine ? 'block' : 'token' }) })],
        ['Capture', 3, ()=>{
            const block = rng.pick(blocks);
            const how = through('Capture');
            return { label: `${block}.Capture${how.host ? ' host' : ''}`,
                run: m=>(version.nine
                    ? m.call(block, 'Capture', [], how)
                    : m.call('device', 'CaptureStateBlock', [`@${block}`])) };
        }],
        ['Apply', 4, ()=>{
            const block = rng.pick(blocks);
            const how = through('Apply');
            return { label: `${block}.Apply${how.host ? ' host' : ''}`,
                run: m=>(version.nine
                    ? m.call(block, 'Apply', [], how)
                    : m.call('device', 'ApplyStateBlock', [`@${block}`])) };
        }],
        ['burst', 1, ()=>{
            const type = rng.pick([2, 256, 257]);
            const seed = rng.u32();
            return { label: `SetTransform(${hex(type)}) past the ring's end, then GetTransform`,
                run: m=>{
                    // More than the ring holds without a host entry between:
                    // the last ones find no room and are the host's.
                    const count = Math.ceil(COMMAND_RING_BYTES / 80) + 8;
                    const local = random(seed);
                    for (let i = 0; i < count; i++)
                    {
                        m.put(matrix(local, 0));
                        m.call('device', 'SetTransform', [type, DATA]);
                    }
                    return m.call('device', 'GetTransform', [type, OUT], { out: 64 });
                } };
        }],
    ];
    const live = kinds.filter(([kind, weight])=>weight > 0 && !skip.has(kind));
    const total = live.reduce((sum, [, weight])=>sum + weight, 0);
    let pick = rng.int(total);
    for (const [, weight, make] of live)
    {
        if (pick < weight)
        {
            return make();
        }
        pick -= weight;
    }
    throw new Error('unreachable');
}

/**
 * A program: the setup, `length` random steps, and every getter at the end.
 *
 * @param {Version} version @param {number[]} states @param {number} seed
 * @param {number} length @param {ReadonlySet<string>} [skip]
 * @returns {Step[]}
 */
function program(version, states, seed, length, skip = new Set()){
    const rng = random(seed);
    return [
        ...setup(version),
        ...Array.from({ length }, ()=>randomStep(version, states, rng, skip)),
        sweep(version, states),
    ];
}

/**
 * Runs a program on a process with the guest code as `options` say and on
 * one with every call a trap, and says where they answered apart: the first
 * few differences, each with its step, and the calls the guest answered for
 * that the device refused when the ring was played.
 *
 * @param {Version} version @param {Options} options @param {Step[]} steps
 */
function differences(version, options, steps){
    const guest = machine(version, options);
    const plain = machine(version, { guestCode: false, processing: options.processing });
    /** @type {string[]} */
    const found = [];
    /** @param {Step} step @param {Machine} m */
    const answers = (step, m)=>{
        try
        {
            return [step.run(m)].flat();
        }
        catch (e){
            // A step the object model throws on is answered alike by both, or not.
            return [`threw ${e instanceof Error ? e.message : e}`];
        }
    };
    steps.forEach((step, index)=>{
        const ours = answers(step, guest);
        const theirs = answers(step, plain);
        ours.forEach((answer, i)=>{
            if (answer !== theirs[i] && found.length < 8)
            {
                found.push(`step ${index}, ${step.label}: guest ${answer}, every call a trap `
                    + `${theirs[i]}`);
            }
        });
    });
    // Every refusal is reported (`refusals.js`), and a program refused alike
    // down both paths is told so alike: only what the guest path alone said counts.
    // Matched by method and code: a refusal's arguments are guest pointers, and
    // the two paths' heaps place a surface apart.
    /** @param {string} line */
    const bare = line=>line.replace(/\([^)]*\) answered /, ' answered ');
    const said = plain.divergences.map(bare);
    const divergences = guest.divergences.filter(line=>{
        const at = said.indexOf(bare(line));
        if (at < 0)
        {
            return true;
        }
        said.splice(at, 1);
        return false;
    });
    return { found, divergences, guest, plain };
}

/**
 * The gate over many programs, and what it covered: how often each method
 * was called through its vtable, and how often it reached its trap.
 *
 * @param {Version} version @param {Options} options @param {number[]} seeds
 * @param {number} length @param {ReadonlySet<string>} [skip]
 */
function gate(version, options, seeds, length, skip){
    const states = answered(version);
    /** @type {string[]} */
    const wrong = [];
    /** @type {Map<string, number>} */
    const made = new Map();
    /** @type {Map<string, number>} */
    const fellBack = new Map();
    /** @param {Map<string, number>} into @param {Map<string, number>} from */
    const add = (into, from)=>from.forEach((count, name)=>into.set(name,
        (into.get(name) ?? 0) + count));
    for (const seed of seeds)
    {
        const { found, divergences: refused, guest } = differences(version,
            { ...options, processing: PROCESSING[seed % PROCESSING.length] },
            program(version, states, seed, length, skip));
        wrong.push(...found.map(line=>`seed ${seed}: ${line}`),
            ...refused.map(line=>`seed ${seed}: refused when played: ${line}`));
        add(made, guest.made);
        add(fellBack, guest.fellBack);
    }
    /**
     * How often `name` answered in the guest, and how often it went to the
     * host, through its vtable.
     *
     * @param {string} kind @param {string} name
     */
    const split = (kind, name)=>{
        const named = `${version.iids[kind]}::${name}`;
        const host = fellBack.get(named) ?? 0;
        return { guest: (made.get(named) ?? 0) - host, host };
    };
    return { wrong, split };
}

/**
 * What the gate's programs leave out: the kinds of step that meet a
 * divergence a todo test below holds. Each goes when its divergence is fixed.
 */
const KNOWN = new Set();

const SEEDS = Array.from({ length: 12 }, (unused, i)=>1 + i);
const LENGTH = 720;

/**
 * Asserts the gate found nothing, and that it reached what it is for: each
 * getter answered in the guest and went to the host, and each setter whose
 * routine keeps the block took calls in the ring.
 *
 * @param {Version} version @param {ReturnType<typeof gate>} result
 */
function passed(version, { wrong, split }){
    assert.deepEqual(wrong, [], 'the guest answers what every call a trap answers');
    const read = ['GetRenderState', 'GetTransform', 'GetTextureStageState', 'GetViewport',
        ...(version.nine ? ['GetSamplerState'] : ['GetVertexShader', 'GetPixelShader'])];
    for (const name of read)
    {
        const { guest, host } = split('device', name);
        assert.ok(guest > 50 && host > 0, `${name}: ${guest} in the guest, ${host} on the host`);
    }
    const described = split('texture', 'GetLevelDesc');
    assert.ok(described.guest > 50 && described.host > 0,
        `GetLevelDesc: ${described.guest} in the guest, ${described.host} on the host`);
    for (const kind of ['texture', 'surface'])
    {
        const { guest, host } = split(kind, 'GetDevice');
        assert.ok(guest > 5, `GetDevice of a ${kind}: ${guest} in the guest, ${host} on the host`);
    }
    if (version.nine)
    {
        const scissor = split('device', 'GetScissorRect');
        assert.ok(scissor.guest > 50 && scissor.host > 0,
            `GetScissorRect: ${scissor.guest} in the guest, ${scissor.host} on the host`);
        assert.ok(split('device', 'SetScissorRect').guest > 10,
            `SetScissorRect taken in the ring: ${split('device', 'SetScissorRect').guest}`);
        const created = split('device', 'GetCreationParameters');
        assert.ok(created.guest > 5,
            `GetCreationParameters: ${created.guest} in the guest, ${created.host} on the host`);
        for (const name of ['GetSoftwareVertexProcessing', 'SetSoftwareVertexProcessing'])
        {
            assert.ok(split('device', name).guest > 20,
                `${name}: ${split('device', name).guest} in the guest`);
        }
        for (const name of ['GetVertexDeclaration', 'GetFVF', 'GetVertexShader', 'GetPixelShader'])
        {
            const at = split('device', name);
            assert.ok(at.guest > 50, `${name}: ${at.guest} in the guest, ${at.host} not`);
        }
        const { guest } = split('surface', 'GetDesc');
        assert.ok(guest > 10, `GetDesc: ${guest} in the guest`);
        for (const name of ['Capture', 'Apply'])
        {
            assert.ok(split('block', name).guest > 10,
                `${name} taken in the ring: ${split('block', name).guest}`);
        }
    }
    for (const name of ['GetTexture', 'GetStreamSource', 'GetIndices'])
    {
        const at = split('device', name);
        assert.ok(at.guest > 50, `${name}: ${at.guest} in the guest, ${at.host} not`);
    }
    const setters = ['SetRenderState', 'SetTransform', 'SetTextureStageState', 'SetViewport',
        'SetTexture', ...(version.nine ? ['SetSamplerState']
            : ['SetVertexShader', 'SetPixelShader'])];
    setters.push(...constantsOf(version).map(([name])=>`Set${name}`));
    for (const name of setters)
    {
        assert.ok(split('device', name).guest > 10, `${name} taken in the ring`);
    }
}

test('Direct3D 9: a getter answered in the guest answers what the device answers', ()=>{
    passed(D3D9, gate(D3D9, { guestCode: true }, SEEDS, LENGTH, KNOWN));
});

test('Direct3D 8: a getter answered in the guest answers what the device answers', ()=>{
    passed(D3D8, gate(D3D8, { guestCode: true }, SEEDS, LENGTH, KNOWN));
});

test('a level only ever described is described in the guest from the second call on', ()=>{
    // A program that reads a level's description without taking the level
    // still crosses only once: the host's answer publishes the level.
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true });
        for (const step of setup(version))
        {
            step.run(m);
        }
        const named = `${version.iids.texture}::GetLevelDesc`;
        const first = m.call('plain', 'GetLevelDesc', [2, OUT], { out: 32 });
        assert.equal(m.fellBack.get(named), 1, `${version.dll}: the first call is the host's`);
        assert.equal(m.call('plain', 'GetLevelDesc', [2, OUT], { out: 32 }), first);
        assert.equal(m.fellBack.get(named), 1, `${version.dll}: the second is the guest's`);
    }
});

test('a resource names its device in the guest from the second call on, the ring left as'
    + ' it is', ()=>{
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true });
        for (const step of setup(version))
        {
            step.run(m);
        }
        const named = `${version.iids.texture}::GetDevice`;
        m.call('device', 'SetRenderState', [34, 0x123456]);
        const waiting = m.ring();
        assert.ok(waiting.head > 0, `${version.dll}: a call waits in the ring`);
        const first = m.call('plain', 'GetDevice', [OUT], { out: 4 });
        assert.equal(m.fellBack.get(named), 1, `${version.dll}: the first call is the host's`);
        assert.deepEqual(m.ring(), waiting, `${version.dll}: it plays nothing`);
        assert.equal(m.call('plain', 'GetDevice', [OUT], { out: 4 }), first);
        assert.equal(m.fellBack.get(named), 1, `${version.dll}: the second is the guest's`);
        assert.equal(m.call('plain', 'GetDevice', [0]), hex(0x8876086c), 'D3DERR_INVALIDCALL');
        assert.deepEqual(m.ring(), waiting);
    }
});

test('what is bound is handed out in the guest as soon as it is set, the ring left as it is', ()=>{
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true });
        setup(version).forEach(step=>step.run(m));
        const texture = version.nine ? 257 : 7;
        m.call('device', 'SetTexture', [texture, '@packed']);
        m.call('device', 'SetTexture', [0, '@texture']);
        m.call('device', 'SetStreamSource', version.nine ? [3, '@vertices', 8, 12]
            : [3, '@vertices', 12]);
        m.call('device', 'SetIndices', version.nine ? ['@indices'] : ['@indices', 5]);
        if (version.nine)
        {
            m.call('device', 'SetVertexDeclaration', ['@declaration']);
            m.call('device', 'SetVertexShader', ['@vsh']);
            m.call('device', 'SetPixelShader', ['@psh']);
        }
        const waiting = m.ring();
        assert.ok(waiting.head > 0, 'the setters wait in the ring');
        /** @type {[string, number[], string][]} */
        const asked = [
            ['GetTexture', [texture, OUT], 'packed'], ['GetTexture', [0, OUT], 'texture'],
            ['GetTexture', [1, OUT], 'none'],
            ['GetStreamSource', [3, OUT, OUT + 4, ...version.nine ? [OUT + 8] : []], 'vertices'],
            ['GetIndices', version.nine ? [OUT] : [OUT, OUT + 4], 'indices'],
            ...version.nine ? /** @type {[string, number[], string][]} */ ([
                ['GetVertexDeclaration', [OUT], 'declaration'],
                ['GetVertexShader', [OUT], 'vsh'], ['GetPixelShader', [OUT], 'psh'],
            ]) : [],
        ];
        for (const [name, args, held] of asked)
        {
            assert.match(m.given(name, args), new RegExp(`^00000000 ${held}`), name);
        }
        assert.match(m.given(asked[3][0], asked[3][1]), version.nine ? /beside 00000008,0000000c/
            : /beside 0000000c/);
        assert.deepEqual(m.ring(), waiting, `${version.dll}: none of them played the ring`);
    }
});

test('an object let go of while bound is handed out again at the pointer it had', ()=>{
    for (const version of [D3D9, D3D8])
    {
        for (const guestCode of [true, false])
        {
            const m = machine(version, { guestCode });
            setup(version).forEach(step=>step.run(m));
            m.call('device', 'SetTexture', [2, '@packed']);
            m.call('device', 'SetIndices', version.nine ? ['@indices'] : ['@indices', 0]);
            m.release('packed');
            m.release('indices');
            for (let asked = 0; asked < 2; asked++)
            {
                assert.match(m.given('GetTexture', [2, OUT]), /^00000000 packed #\d+, 0 left/);
                assert.match(m.given('GetIndices', version.nine ? [OUT] : [OUT, 0]),
                    /^00000000 indices #\d+, 0 left/);
            }
        }
    }
});

test('a surface handed out again after a Reset was refused is held once by the played device too',
    async()=>{
        for (const version of [D3D9, D3D8])
        {
            const [create] = setup(version);
            const [depth] = acquire(version, 'depth');
            const m = machine(version, { guestCode: true, recorded: await recordedRuns(1) });
            const reset = (/** @type {number} */ side)=>{
                m.put(version.present(side, side));
                return m.call('device', 'Reset', [DATA]);
            };
            create.run(m);
            depth.run(m);
            createTexture(version, 'drawn').run(m);
            m.release('depth');
            assert.notEqual(reset(64), hex(D3D_OK), 'a target of the program\'s stands in its way');
            m.call('device', 'BeginStateBlock', []);
            depth.run(m);
            m.release('drawn');
            m.release('depth');
            const said = m.divergences.length;
            assert.equal(reset(32), hex(D3D_OK), version.dll);
            assert.deepEqual(m.divergences.slice(said), [], `${version.dll}: the played device`
                + ' holds nothing the program does not');
        }
    });

/**
 * What each method without a routine, and not one the ring is nothing to (`apart.js`), has the
 * ring played for. A method in neither list is one nobody asked about: every call of it plays the
 * ring, and a program that makes it in its frame's loop pays the ring's price each time.
 *
 * @type {Record<string, string[]>}
 */
const PLAYS = {
    'reads what a setter in the ring set': ['GetMaterial', 'GetLight', 'GetLightEnable',
        'GetClipPlane', 'GetStreamSourceFreq', 'GetVertexShaderConstantF',
        'GetVertexShaderConstantI', 'GetVertexShaderConstantB', 'GetPixelShaderConstantF',
        'GetPixelShaderConstantI', 'GetPixelShaderConstantB', 'GetVertexShaderConstant',
        'GetPixelShaderConstant', 'MultiplyTransform', 'ValidateDevice', 'CreateStateBlock',
        'EndStateBlock', 'GetClipStatus', 'GetCurrentTexturePalette', 'GetPaletteEntries',
        'GetInfo'],
    'reads or writes what a draw in the ring drew or reads': ['UpdateSurface', 'UpdateTexture',
        'GetRenderTargetData', 'GetFrontBufferData', 'GetFrontBuffer', 'ColorFill', 'GetDC',
        'ReleaseDC', 'GenerateMipSubLevels', 'SetLOD', 'SetAutoGenFilterType', 'ProcessVertices',
        'SetCursorProperties', 'SetPaletteEntries', 'AddDirtyRect',
        'SetCurrentTexturePalette', 'SetNPatchMode',
        'SetClipStatus'],
    'a draw or the frame\'s end': ['Present', 'DrawRectPatch', 'DrawTriPatch', 'DeletePatch',
        'SetGammaRamp', 'SetDialogBoxMode'],
    'ends or lets go of what the ring may name': ['Reset', 'EvictManagedResources',
        'ResourceManagerDiscardBytes', 'GetAvailableTextureMem', 'DeleteStateBlock',
        'DeleteVertexShader', 'DeletePixelShader'],
    'every call after it is recorded on the host': ['BeginStateBlock'],
    'reads a shader by its handle, which one before may have deleted': ['GetVertexShaderFunction',
        'GetVertexShaderDeclaration', 'GetPixelShaderFunction'],
    'makes an object, which takes memory the ring may give back': ['CreateAdditionalSwapChain',
        'CreateTexture', 'CreateVolumeTexture', 'CreateCubeTexture', 'CreateVertexBuffer',
        'CreateIndexBuffer', 'CreateRenderTarget', 'CreateDepthStencilSurface',
        'CreateOffscreenPlainSurface', 'CreateImageSurface', 'CreateVertexDeclaration',
        'CreateVertexShader', 'CreatePixelShader', 'CreateQuery'],
};

test('every method that has no routine either leaves the ring as it is or says why it plays it',
    ()=>{
        const said = new Set(Object.values(PLAYS).flat());
        const met = new Set();
        for (const version of [D3D9, D3D8])
        {
            const m = machine(version, { guestCode: true });
            setup(version).forEach(step=>step.run(m));
            const last = [D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, KEPT, ...version.nine ? [0] : []];
            m.call('device', 'CreateCubeTexture', [8, 2, 0, ...last],
                { keep: 'cube', kind: 'cube' });
            m.call('device', 'CreateVolumeTexture', [8, 8, 4, 2, 0, ...last],
                { keep: 'volumes', kind: 'volumes' });
            for (const name of ['vertices', 'indices'])
            {
                /** @type {{ kind: string }} */ (m.held.get(name)).kind = name;
            }
            for (const [object, kind] of [['device', 'device'], ['packed', 'texture'],
                ['back', 'surface'], ['cube', 'cube'], ['volumes', 'volumes'],
                ['vertices', 'vertices'], ['indices', 'indices']])
            {
                for (const name of m.onHost(object))
                {
                    met.add(name);
                    assert.ok(APART.has(name) !== said.has(name),
                        `${version.dll}: a ${kind}'s ${name} is in one list and one alone`);
                    if (!APART.has(name))
                    {
                        continue;
                    }
                    m.call('device', 'SetRenderState', [34, 0x123456 + met.size]);
                    const waiting = m.ring();
                    assert.ok(waiting.head > 0, 'a call waits in the ring');
                    const [, args] = version.slots[kind].find(([slot])=>slot === name) ?? [];
                    m.call(object, name, new Array(args).fill(0));
                    assert.deepEqual(m.ring(), waiting, `${version.dll}: ${name} played the ring`);
                }
            }
        }
        assert.deepEqual([...said].filter(name=>!met.has(name)), [], 'no method said for nothing');
    });

test('the display\'s mode and the object that made the device are answered in the guest, the mode'
    + ' as it is now', ()=>{
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true });
        setup(version).forEach(step=>step.run(m));
        const crossed = (/** @type {string} */ name)=>
            m.fellBack.get(`${version.iids.device}::${name}`) ?? 0;
        const mode = ()=>{
            const before = crossed('GetDisplayMode');
            const answer = m.call('device', 'GetDisplayMode', version.nine ? [0, OUT] : [OUT]);
            return { size: m.words(2), answer, host: crossed('GetDisplayMode') - before };
        };
        const first = mode();
        assert.deepEqual([first.size, first.host], [[800, 600], 1], version.dll);
        assert.deepEqual(mode(), { ...first, host: 0 });
        m.setMode(1024, 768);
        const next = mode();
        assert.deepEqual([next.size, next.host], [[1024, 768], 1], 'set by another\'s hand');
        assert.deepEqual(mode(), { ...next, host: 0 });

        const made = ()=>{
            const before = crossed('GetDirect3D');
            m.call('device', 'GetDirect3D', [OUT]);
            const [pointer] = m.words(1);
            return { pointer, left: m.releaseAt(pointer), host: crossed('GetDirect3D') - before };
        };
        const root = made();
        assert.ok(root.pointer !== 0 && root.host === 1);
        assert.deepEqual(made(), { ...root, host: 0 }, `${version.dll}: a reference each`);
    }
});

test('QueryInterface of a resource the program holds leaves the ring as it is', ()=>{
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true });
        setup(version).forEach(step=>step.run(m));
        m.call('device', 'SetTexture', [0, '=packed']);
        // Played: the device holds the texture from here on, as amid a frame.
        m.call('device', 'GetAvailableTextureMem', []);
        m.call('device', 'SetRenderState', [34, 0x123456]);
        const waiting = m.ring();
        assert.deepEqual(m.query('packed', version.iids.texture), { hr: 0, same: true, left: 1 });
        assert.deepEqual(m.ring(), waiting, `${version.dll}: it played the ring`);
        m.call('device', 'GetAvailableTextureMem', []);
        assert.equal(m.ring().taken, waiting.taken + 1, 'the call that waited all the while');
    }
});

test('a device recorded for a graphics worker answers its getters as the device does',
    async()=>{
        // The recorded device answers plain getters on the program's side and the
        // shadow mirrors through it: what it answers must be what a device the
        // program held itself would.
        for (const version of [D3D9, D3D8])
        {
            passed(version, gate(version, { guestCode: true,
                recorded: await recordedRuns(SEEDS.length) }, SEEDS, LENGTH, KNOWN));
        }
    });

/**
 * A program written out rather than drawn: the setup, then `steps`. What the
 * two processes answered apart, and what the device refused that the guest
 * had answered for.
 *
 * @param {Version} version @param {Options} options @param {Step[]} steps
 */
const scripted = (version, options, steps)=>{
    const { found, divergences: refused } = differences(version, options,
        [...setup(version), ...steps]);
    return [...found, ...refused.map(line=>`refused when played: ${line}`)];
};

/** @param {string} label @param {(m: Machine) => string | string[]} run @returns {Step} */
const step = (label, run)=>({ label, run });

const D3DRS_CULLMODE = 22;
const D3DTS_VIEW = 2;
const D3DTSS_COLOROP = 1;
const SCALE = floats([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 2, 3, 1]);

/**
 * A render state, a transform and a stage state set, then read back: the
 * calls through the vtable, wherever the guest's routines send them.
 *
 * @param {Version} version
 * @returns {Step[]}
 */
const setAndRead = version=>{
    const get = getters(version);
    return [
        step('SetRenderState(CULLMODE, NONE)', m=>m.call('device', 'SetRenderState',
            [D3DRS_CULLMODE, 1])),
        get.renderState(D3DRS_CULLMODE),
        step('SetTransform(VIEW, a scale)', m=>{
            m.put(SCALE);
            return m.call('device', 'SetTransform', [D3DTS_VIEW, DATA]);
        }),
        get.transform(D3DTS_VIEW),
        step('SetTextureStageState(0, COLOROP, SELECTARG2)', m=>m.call('device',
            'SetTextureStageState', [0, D3DTSS_COLOROP, 3])),
        get.stageState(0, D3DTSS_COLOROP),
    ];
};

test('a lost device keeps its states, set in the ring before it went and after', async()=>{
    for (const version of [D3D9, D3D8])
    {
        const states = answered(version);
        const rng = random(5);
        const left = new Set(['Reset', 'SetRenderTarget', 'CreateTexture', 'LockRect', 'acquire']);
        const some = (/** @type {number} */ count)=>Array.from({ length: count },
            ()=>randomStep(version, states, rng, left));
        const cooperative = step('TestCooperativeLevel',
            m=>m.call('device', 'TestCooperativeLevel', []));
        for (const recorded of [undefined, await recordedRuns(2)])
        {
            const alone = machine(version, { guestCode: true, recorded });
            setup(version).forEach(one=>one.run(alone));
            assert.equal(cooperative.run(alone), hex(D3D_OK));
            alone.lose();
            assert.equal(cooperative.run(alone), hex(D3DERR_DEVICELOST), 'the loss is one');
            assert.deepEqual(scripted(version, { guestCode: true, recorded }, [
                ...some(40), cooperative,
                step('the GPU gone', m=>{
                    m.lose();
                    return [];
                }),
                cooperative, sweep(version, states), ...some(40), cooperative,
                step('Reset', m=>{
                    m.put(version.present(64, 64));
                    return m.call('device', 'Reset', [DATA]);
                }),
                cooperative, ...some(20), sweep(version, states),
            ]), [], `${version.dll}${recorded ? ', recorded' : ''}`);
        }
    }
});

test('a setter kept as a trap is one the getters in the guest read', ()=>{
    for (const version of [D3D9, D3D8])
    {
        assert.deepEqual(scripted(version, { guestCode: true, guestTraps: ['ring'] },
            setAndRead(version)), [], version.dll);
    }
});

test('with no room for a command ring, the getters in the guest read what was set', ()=>{
    for (const version of [D3D9, D3D8])
    {
        assert.deepEqual(scripted(version, { guestCode: true, ringRoom: false },
            setAndRead(version)), [], version.dll);
    }
});

test('a reset during a recording leaves the getters in the guest reading the device', ()=>{
    for (const version of [D3D9, D3D8])
    {
        assert.deepEqual(scripted(version, { guestCode: true }, [
            step('BeginStateBlock', m=>m.call('device', 'BeginStateBlock', [])),
            step('every surface released, Reset', m=>{
                const answers = SURFACES.flatMap(surface=>(m.held.has(surface)
                    ? [m.release(surface)] : []));
                m.put(version.present(64, 64));
                return [...answers, m.call('device', 'Reset', [DATA])];
            }),
            ...setAndRead(version).filter(each=>each.label.startsWith('Set')),
            step('EndStateBlock', m=>m.call('device', 'EndStateBlock', [KEPT])),
            ...setAndRead(version).filter(each=>each.label.startsWith('Get')),
        ]), [], version.dll);
    }
});

test('a call the device refuses is not answered D3D_OK by the ring', ()=>{
    const refused = [
        step('SetRenderState(5, 1)', m=>m.call('device', 'SetRenderState', [5, 1])),
        step('SetRenderState(255, 1)', m=>m.call('device', 'SetRenderState', [255, 1])),
    ];
    assert.deepEqual(scripted(D3D9, { guestCode: true }, [...refused,
        step('SetSamplerState(0, 0, 1)', m=>m.call('device', 'SetSamplerState', [0, 0, 1])),
        step('SetSamplerState(0, 14, 1)', m=>m.call('device', 'SetSamplerState', [0, 14, 1])),
    ]), [], D3D9.dll);
    assert.deepEqual(scripted(D3D8, { guestCode: true }, [...refused,
        ...[0, 1, 4, 15].map(type=>step(`SetTransform(${type})`, m=>{
            m.put(SCALE);
            return m.call('device', 'SetTransform', [type, DATA]);
        })),
    ]), [], D3D8.dll);
});

test('a signalling NaN set reads back as it was set, in the guest and on the host', ()=>{
    const get = getters(D3D9);
    for (const version of [D3D9, D3D8])
    {
        const words = [...SCALE];
        words[5] = SIGNALLING;
        assert.deepEqual(scripted(version, { guestCode: true }, [
            step('SetTransform(VIEW, a signalling NaN in it)', m=>{
                m.put(words);
                return m.call('device', 'SetTransform', [D3DTS_VIEW, DATA]);
            }),
            get.transform(D3DTS_VIEW),
            step('SetViewport(0, 0, 32, 32, a signalling NaN, 1)', m=>{
                m.put([0, 0, 32, 32, SIGNALLING, floats([1])[0]]);
                return m.call('device', 'SetViewport', [DATA]);
            }),
            get.viewport(),
        ]), [], version.dll);
    }
});

test('the gate, the ring kept as traps and with no room for one', ()=>{
    /** @type {string[]} */
    const wrong = [];
    for (const version of [D3D9, D3D8])
    {
        for (const options of [{ guestCode: true }, { guestCode: true, guestTraps: ['ring'] },
            { guestCode: true, ringRoom: false }])
        {
            wrong.push(...gate(version, options, SEEDS.slice(0, 4), LENGTH, KNOWN).wrong
                .map(line=>`${version.dll} ${JSON.stringify(options)}: ${line}`));
        }
    }
    assert.deepEqual(wrong, []);
});

test('a device recorded for a graphics worker hands out its targets in the guest', async()=>{
    // What a program does about every copy it makes onto whatever it draws
    // into: the target asked for and given back, the back buffer held all
    // along; and the depth surface, held after its first. The recording
    // device's own state names the targets it holds, and the pointers the
    // program was handed for them are the guest's to hand out again.
    for (const version of [D3D9, D3D8])
    {
        /** @param {string} surface @returns {Step[]} */
        const again = surface=>Array.from({ length: 6 }, ()=>[...acquire(version, surface),
            step(`${surface}.Release`, m=>m.release(surface))]).flat();
        const { found, divergences: refused, guest } = differences(version,
            { guestCode: true, recorded: await recordedRuns(1) },
            [...setup(version), ...again('current'), ...acquire(version, 'depth'),
                ...again('depth')]);
        assert.deepEqual([...found, ...refused], [], version.dll);
        /** @param {string} name */
        const host = name=>guest.fellBack.get(`${version.iids.device}::${name}`) ?? 0;
        assert.deepEqual([host('GetRenderTarget'), host('GetDepthStencilSurface')], [0, 1],
            `${version.dll}: to the host only for the depth surface's first reference`);
    }
});

const [POINTS, LINE_STRIP, TRIANGLES, STRIP, FAN] = [1, 3, 4, 5, 6];
const [D3DRS_FILLMODE, D3DRS_SHADEMODE] = [8, 9];

/**
 * Draws of a managed buffer's vertices, in the ring or not, each after the states that say what
 * the processor reads of them (`reportProcessorReads`): points and wireframe are made of the
 * vertices, a fan's and a flat strip's triangles are laid anew.
 *
 * @param {Version} version @param {Random} rng @returns {Step[]}
 */
const drawing = (version, rng)=>{
    /** @param {string} name @param {number[]} args @returns {Step} */
    const made = (name, args)=>step(`${name}(${args.join(', ')})`,
        m=>m.call('device', name, args));
    /** A draw, then a call of the host's: the ring is played, a draw at a time. */
    const drawn = (/** @type {string} */ name, /** @type {number[]} */ args)=>step(
        `${name}(${args.join(', ')})`, m=>[m.call('device', name, args),
            m.call('device', 'GetRenderState', [D3DRS_FILLMODE, OUT], { host: true, out: 4 })]);
    const draws = Array.from({ length: 60 }, ()=>{
        const type = rng.pick([POINTS, LINE_STRIP, TRIANGLES, STRIP, FAN]);
        const [first, count] = [rng.int(8) * 3, 1 + rng.int(6)];
        const indexed = rng.chance(0.5);
        return [
            ...rng.chance(0.6) ? [made('SetRenderState', [D3DRS_FILLMODE, 1 + rng.int(3)])] : [],
            ...rng.chance(0.4) ? [made('SetRenderState', [D3DRS_SHADEMODE, 1 + rng.int(2)])] : [],
            drawn(indexed ? 'DrawIndexedPrimitive' : 'DrawPrimitive', indexed
                ? [type, ...version.nine ? [0] : [], 0, 32, first, count] : [type, first, count]),
        ];
    });
    return [
        step('CreateVertexBuffer', m=>m.call('device', 'CreateVertexBuffer', [64 * 16, 8, 0x42,
            D3DPOOL_MANAGED, KEPT, ...version.nine ? [0] : []],
        { keep: 'vertices', kind: 'texture' })),
        step('CreateIndexBuffer', m=>m.call('device', 'CreateIndexBuffer', [64 * 2, 8, 101,
            D3DPOOL_MANAGED, KEPT, ...version.nine ? [0] : []],
        { keep: 'indices', kind: 'texture' })),
        made(version.nine ? 'SetFVF' : 'SetVertexShader', [0x42]),
        step('SetStreamSource', m=>m.call('device', 'SetStreamSource',
            version.nine ? [0, '@vertices', 0, 16] : [0, '@vertices', 16])),
        step('SetIndices', m=>m.call('device', 'SetIndices',
            version.nine ? ['@indices'] : ['@indices', 0])),
        made('BeginScene', []),
        ...draws.flat(),
    ];
};

test('only the host takes a count to zero or from it, but where the device is the owner', async()=>{
    // What one count of references rests on (`roadmap/d3d-device-in-rust.md`).
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true, recorded: await recordedRuns(1) });
        setup(version).forEach(one=>one.run(m));
        const made = m.call('device', 'CreateTexture', [8, 8, 1, 0, D3DFMT_X8R8G8B8,
            D3DPOOL_MANAGED, KEPT, ...version.nine ? [0] : []], { keep: 'one', kind: 'texture' });
        assert.equal(made, hex(D3D_OK));
        const { pointer } = /** @type {{ pointer: number }} */ (m.held.get('one'));
        // The count's word is the third of the interface's block.
        const count = ()=>m.wordAt(m.wordAt(pointer + 8));
        assert.equal(count(), 1);
        assert.deepEqual(m.countAt(pointer, 'AddRef'), [2, 0], 'the guest');
        assert.deepEqual(m.countAt(pointer, 'Release'), [1, 0], 'the guest');
        assert.equal(m.call('device', 'SetTexture', [0, '@one']), hex(D3D_OK));
        assert.deepEqual(m.countAt(pointer, 'Release'), [0, 1], 'the last is the host\'s');
        assert.equal(count(), 0);
        // Let go of and bound: it lives, and is handed out at the pointer it had.
        for (let turn = 0; turn < 3; turn++)
        {
            assert.equal(m.call('device', 'GetTexture', [0, OUT]), hex(D3D_OK));
            assert.equal(m.words(1)[0], pointer, `turn ${turn}`);
            assert.equal(count(), 1);
            assert.deepEqual(m.countAt(pointer, 'Release'), [0, 1]);
        }
        // And where the program has one the guest hands out another by itself.
        m.call('device', 'GetTexture', [0, OUT]);
        m.call('device', 'GetTexture', [0, OUT]);
        assert.equal(count(), 2);
        assert.deepEqual(m.countAt(pointer, 'Release'), [1, 0]);
        assert.deepEqual(m.countAt(pointer, 'Release'), [0, 1]);
        assert.equal(m.call('device', 'SetTexture', [0, 0]), hex(D3D_OK));
        assert.equal(m.call('device', 'GetTexture', [0, OUT]), hex(D3D_OK));
        assert.equal(m.words(1)[0], 0, 'nothing is bound, and it is gone');
        // A back buffer is the device's own: in Direct3D 9 its block names the device's word, and
        // the guest takes the count to zero and back by itself, and that word with it.
        const device = m.wordAt((m.held.get('device')?.pointer ?? 0) + 8);
        const back = ()=>{
            assert.equal(m.call('device', 'GetBackBuffer', [...version.nine ? [0] : [], 0, 0,
                OUT]), hex(D3D_OK));
            return m.words(1)[0];
        };
        const buffer = back();
        const held = m.wordAt(m.wordAt(buffer + 8));
        for (let left = held - 1; left > 0; left--)
        {
            m.countAt(buffer, 'Release');
        }
        const before = m.wordAt(device);
        const came = version.nine ? 0 : 1;
        assert.equal(m.wordAt(buffer + 12), version.nine ? device : 0);
        assert.deepEqual(m.countAt(buffer, 'Release'), [0, came]);
        assert.equal(m.wordAt(device), before - 1);
        assert.deepEqual(m.countAt(buffer, 'AddRef'), [1, came]);
        assert.equal(m.wordAt(device), before);
    }
});

test('bufferRules says under which lock a buffer was written after a draw read it', async()=>{
    for (const version of [D3D9, D3D8])
    {
        const m = machine(version, { guestCode: true, recorded: await recordedRuns(1) });
        setup(version).forEach(one=>one.run(m));
        const extra = version.nine ? [0] : [];
        assert.equal(m.call('device', 'CreateVertexBuffer', [0x3000, D3DUSAGE_DYNAMIC, 0x42, 0,
            KEPT, ...extra], { keep: 'vertices', kind: 'vertices' }), hex(D3D_OK));
        m.call('device', version.nine ? 'SetFVF' : 'SetVertexShader', [0x42]);
        m.call('device', 'SetStreamSource', version.nine ? [0, '@vertices', 0, 16]
            : [0, '@vertices', 16]);
        m.call('device', 'BeginScene', []);
        /** @param {number} from @param {number} bytes @param {number} flags */
        const lock = (from, bytes, flags)=>{
            assert.equal(m.call('vertices', 'Lock', [from, bytes, OUT, flags]), hex(D3D_OK));
            return m.words(1)[0];
        };
        const unlock = ()=>m.call('vertices', 'Unlock', []);
        /** Three vertices of 16 bytes. @param {number} first */
        const draw = first=>m.call('device', 'DrawPrimitive', [4, first, 1]);
        const played = ()=>m.call('device', 'GetTexture', [0, OUT], { host: true });
        const base = lock(0, 0, D3DLOCK_DISCARD);
        unlock();
        draw(0);
        played();
        /** What one turn of a program's came to. @param {() => void} turn */
        const counted = turn=>{
            bufferRulesPlay(true);
            // The device hears of it with the next call it gets.
            played();
            draw(0);
            turn();
            played();
            draw(0);
            played();
            const [{ times, discards, bytes }] = bufferRules.buffers;
            const lines = bufferRulesPlay(false);
            played();
            return { ...times, discards, bytes: Object.values(bytes).reduce((a, b)=>a + b), lines };
        };
        let word = 0x01010101;
        const write = (/** @type {number} */ at)=>m.store(base + at, word += 0x01010101);
        const none = { noLock: 0, noOverwrite: 0, plain: 0, discard: 0, discards: 0, bytes: 0 };
        /** @type {[string, () => void, Partial<typeof none>][]} */
        const turns = [
            ['appended beside it, on its page', ()=>{
                lock(48, 48, D3DLOCK_NOOVERWRITE);
                write(48);
                unlock();
                draw(3);
            }, {}],
            ['the promise broken among draws of the ring', ()=>{
                lock(0, 48, D3DLOCK_NOOVERWRITE);
                write(16);
                unlock();
            }, { noOverwrite: 1, bytes: 4 }],
            ['written with no lock', ()=>write(20), { noLock: 1, bytes: 4 }],
            ['written with no lock, and locked then', ()=>{
                write(24);
                lock(0, 48, D3DLOCK_NOOVERWRITE);
                unlock();
            }, { noLock: 1, bytes: 4 }],
            ['the whole locked, and nothing drawn from written', ()=>{
                lock(0, 0, D3DLOCK_NOOVERWRITE);
                write(0x2000);
                unlock();
            }, {}],
            ['a lock with neither flag', ()=>{
                lock(0, 48, 0);
                write(4);
                unlock();
            }, { plain: 1, bytes: 4 }],
            ['the same put there again', ()=>{
                lock(0, 48, D3DLOCK_NOOVERWRITE);
                m.store(base + 4, word);
                unlock();
            }, {}],
        ];
        for (const [what, turn, expected] of turns)
        {
            const { lines, ...found } = counted(turn);
            assert.deepEqual(found, { ...none, ...expected }, `${version.dll}: ${what}`);
            assert.match(lines[0], /^buffers written after they were drawn from/);
        }
        const { lines, ...after } = counted(()=>{
            lock(0, 48, D3DLOCK_DISCARD);
            m.store(m.words(1)[0], word += 0x01010101);
            unlock();
        });
        assert.deepEqual(after, { ...none, discards: 1 }, lines.join());
        // Off, the guest answers its locks again.
        const locks = ()=>[...m.reached]
            .filter(([name])=>/::Lock$/.test(name))
            .reduce((sum, [, count])=>sum + count, 0);
        const before = locks();
        assert.equal(before, turns.length, `${version.dll}: every lock of the turns`);
        lock(0, 48, D3DLOCK_NOOVERWRITE);
        unlock();
        assert.equal(locks(), before, `${version.dll}: a lock after it`);
        const { head } = m.ring();
        draw(0);
        assert.ok(m.ring().head > head, `${version.dll}: a draw after it is the ring's`);
    }
});

test('a draw in the ring lends the graphics worker what one made by the engine at once does',
    async()=>{
        // The engine reads the states a draw's reads hang on from its own device. What it did
        // not lend the worker finds all the same while the program leaves it be, so a picture
        // says nothing: the pieces lent are compared.
        for (const version of [D3D9, D3D8])
        {
            const runs = await recordedRuns(2);
            const [ring, trap] = [true, false].map((guestCode, k)=>{
                const m = machine(version, { guestCode, recorded: [runs[k]] });
                setup(version).forEach(one=>one.run(m));
                return drawing(version, random(version.nine ? 9 : 8)).map(one=>{
                    lendPlay(true);
                    // Where a buffer was put is the heap's, and each process has its own.
                    const answer = /^Create/.test(one.label) ? [one.run(m)].slice(1)
                        : [one.run(m)].flat();
                    const { lends = 0, bytes = 0 } = lendTally.kinds.other ?? {};
                    lendPlay(false);
                    return `${one.label}: ${answer.join(', ')}, ${lends} lent of ${bytes} bytes`;
                });
            });
            assert.deepEqual(ring, trap, version.dll);
            const lent = ring.filter(line=>/ [1-9]\d* lent/.test(line)).length;
            assert.ok(lent > 15, `${version.dll}: ${lent} draws lent anything`);
        }
    });
