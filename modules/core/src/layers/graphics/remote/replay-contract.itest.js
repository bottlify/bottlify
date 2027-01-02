/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The replay's contract, as a gate: a program's calls made on a Direct3D 8 or
 * 9 device that draws itself, and the same calls made on the recording device
 * whose twin draws in the graphics worker, must ask the same of the GPU, with
 * the same bytes, and answer the program the same. Each scenario below runs
 * once on a device of its own and once through each way the recording reaches
 * its twin -- played at each call, held in batches the twin plays only when the
 * program waits on it, across a root's rings read as their bells ring -- with
 * the bytes an unlock let the program write copied into the batch and lent in
 * place. What is compared:
 *
 * - every call's answer, awaited, and what it wrote into the structures it was
 *   given, the device's objects by the order they were first seen;
 * - the guest's memory, wherever a scenario looks: what a lock or a read-back
 *   let the program see;
 * - every call the renderer made on the GPU between two looks, as the fake
 *   GPU device records them: buffer and texture writes with their bytes, the
 *   pipelines, bind groups and draws -- but for vertex and index buffers,
 *   whose bytes are compared by what each holds at every submit rather than
 *   by how the writes and copies that put them there were cut: a twin fed
 *   only the pages the program wrote uploads those, where a device reading
 *   the program's memory uploads what differs, and what is drawn is the same.
 *
 * A scenario that writes through a pointer a lock handed out after its unlock
 * is outside the contract a program is given, but some programs do it; the
 * device that draws itself reads such bytes at the draw, and the cases that
 * do are marked as such.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createHash } from 'node:crypto';
import { playedDirect3D, recordedDirect3D } from './direct3d.js';
import { createReceiver, createSender } from './channel.js';
import { carriedTo } from './ring-fixtures.js';
import { callFields } from './wire.fixture.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { sharedGuest } from './lending.fixture.js';
import { serveWhileWaiting } from '@bottlify/cellar';
import { OP } from './wire.js';
import {
    D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK,
} from '../d3d9/constants.js';
import {
    D3DCLEAR, D3DFMT_INDEX, D3DLOCK, D3DPRESENTFLAG, D3DPT, D3DRS, D3DTS, D3DTSS,
} from '../d3d8/constants.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from '../d3d9/declaration.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from '../d3d9/shader.js';
import { COMMANDS, commandSlot } from '../d3d9/commands.js';
import { ringPlay, ringTally } from '../seam/ring-tally.js';
import { createHere, rustTwin } from '../d3d9-core/live/twin.fixture.mjs';
import { eightRoot } from '../d3d9-core/legacy.mjs';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { ROOM, ringWalks } from './ring-walk.js';
import { ringInPlace } from './ring-reads.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

const RAM_BASE = 0x40000000;
const RAM_SIZE = 16 << 20;

/** D3DGETDATA_FLUSH. */
const GETDATA_FLUSH = 1;
/** D3DSBT_ALL. */
const SBT_ALL = 1;
/** D3DTEXF_POINT. */
const TEXF_POINT = 1;
/** D3DTEXF_LINEAR. */
const TEXF_LINEAR = 2;
/** D3DCUBEMAP_FACE_NEGATIVE_X. */
const FACE_NEGATIVE_X = 1;

/**
 * The ways a recording reaches its twin, every one over the run's memory: what a
 * call hands the twin is lent where it lies (`lending.js`), its pages held, and the
 * twin reads it there (`in-place.js`).
 *
 * - `held`: batches a sender sends through a root's rings (`ring.js`), played
 *   only when the program waits on an answer or a scenario looks -- as late as
 *   the twin may play them;
 * - `ring`: the same rings read as their bells ring, as the worker reads them;
 *   `small` with a ring of 32 KiB, which records of addresses never outgrow;
 * - `in place`: the runs of the program's ring go as where they lie, and the twin plays them
 *   there (`ring-reads.js`); `draws in place` with nothing lent of what its draws read of dynamic
 *   buffers (`draw-places.js`);
 * - `watched`: held, with an engine's write watch (`watchWrites`) that says
 *   every page of a range was written at every look -- the most it may say --
 *   so the recording sends pages as they are and compares nothing.
 */
const WAYS = /** @type {const} */ (['held', 'held, watched', 'ring', 'ring, small',
    'ring, in place', 'ring, draws in place']);

/** The rings of the ways through them: the engine's own, and a small one. */
const RING_BYTES = { calls: CALLS_BYTES, replies: REPLIES_BYTES };
const SMALL_RING_BYTES = { calls: 32 << 10, replies: 16 << 10 };

/**
 * What the rings' senders did over every run of a way, summed as each run
 * closes: which of a record's paths the runs took (`openRingOut`'s figures).
 *
 * @type {Map<string, Record<string, number>>}
 */
const ringPaths = new Map();

/** Turns of the event loop, for what crosses ports and settles in promises. */
const turns = async(count = 8)=>{
    for (let turn = 0; turn < count; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

/**
 * A guest memory: one block of RAM, in a run's memory beside a lending where one
 * is lent from, with allocations handed out from its start the same way on every run.
 *
 * @param {boolean} lend @param {boolean} [reuse] @param {boolean} [putOut]
 * @param {boolean} [packed]  a block right after another, as a heap lays large ones: with no room
 *     between, a look past the end of one is a look at the next
 */
async function guestMemory(lend, reuse = false, putOut = false, packed = false){
    const shared = lend ? await sharedGuest({ ramBytes: RAM_SIZE, base: RAM_BASE,
        lost: detail=>assert.fail(detail) }) : null;
    const ram = shared?.ram ?? new Uint8Array(RAM_SIZE);
    let next = RAM_BASE + 0x10000;
    /** @type {Set<number>} */
    const given = new Set();
    /** @type {Map<number, number>} */
    const sizes = new Map();
    /** @type {{ at: number, size: number }[]} */
    const free = [];
    const raw = shared?.raw ?? portOver(ram, {}, 4, RAM_BASE);
    /** What the played side read in no memory of the program. @type {string[]} */
    const missed = [];
    if (shared && !reuse)
    {
        const { borrower } = shared;
        const { placed } = borrower;
        // A block given back leaves the memory, as a large one of a heap does.
        borrower.placed = (address, length)=>{
            for (const at of given)
            {
                if (address < at + (sizes.get(at) ?? 0) && address + length > at)
                {
                    return -1;
                }
            }
            // Every page is out on the disk by the time a call is played, but those a lend holds.
            const end = putOut ? address + length : 0;
            for (let page = Math.floor(address / 4096); page * 4096 < end; page++)
            {
                if (!shared.holds.borrowed(page * 4096, 4096))
                {
                    return -1;
                }
            }
            return placed(address, length);
        };
        borrower.putOut = ()=>putOut;
        borrower.lost = detail=>void missed.push(detail);
    }
    return {
        missed,
        ram,
        holds: shared?.holds ?? null,
        /** The program's store of `length` bytes at `address`, after the holds over it. @param {number} address @param {number} length */
        writing: (address, length)=>shared?.writing(address, length),
        watchWrites: shared?.watchWrites,
        lastWrite: shared?.lastWrite,
        /** @param {number} bytes */
        allocate: bytes=>{
            const size = packed ? Math.max(bytes, 1) + 15 & ~15
                : ((Math.max(bytes, 1) + 0xff) & ~0xff) + 0x100;
            // As a heap does: a block given back that is large enough.
            const again = reuse ? free.findIndex(block=>block.size >= size) : -1;
            if (again >= 0)
            {
                const [block] = free.splice(again, 1);
                given.delete(block.at);
                // Zeros in place, as `allocateCleared` hands one out: no call says so.
                shared?.writing(block.at, size);
                ram.fill(0, block.at - RAM_BASE, block.at - RAM_BASE + size);
                sizes.set(block.at, block.size);
                return block.at;
            }
            const at = next;
            next += size;
            sizes.set(at, size);
            return at;
        },
        free: (/** @type {number} */ address)=>{
            given.add(address);
            free.push({ at: address, size: sizes.get(address) ?? 0 });
        },
        /** Whether the program's block at `address` was given back: none is handed out again. */
        gone: (/** @type {number} */ address)=>given.has(address),
        guest: shared?.guest ?? raw,
        raw,
        over: shared,
    };
}

/**
 * Where guest `address` lies in the RAM's buffer, for the program to store `length`
 * bytes there: after the holds over them.
 *
 * @param {{ on: { memory: { ram: Uint8Array,
 *     writing: (address: number, length: number) => void } } }} run
 * @param {number} address @param {number} length
 */
const byteAt = (run, address, length)=>{
    run.on.memory.writing(address, length);
    return run.on.memory.ram.byteOffset + address - RAM_BASE;
};

/** GPUBufferUsage.INDEX and VERTEX: a buffer draws read. */
const DRAWN_FROM = 0x10 | 0x20;

/**
 * An engine's write watch that says every page of the range it is asked about
 * was written: the most a watch may say, and so the most a recording sends.
 *
 * @param {number} address @param {number} length
 */
const everyPage = (address, length)=>({
    sets: testSpanSets,
    /** @param {number} from @param {number} bytes */
    take(from, bytes){
        const first = Math.max(address, from) >>> 12;
        const last = (Math.min(address + length, from + bytes) - 1) >>> 12;
        /** @type {number[]} */
        const pages = [];
        for (let page = first; page <= last; page++)
        {
            pages.push(page);
        }
        return pages;
    },
});

/** @param {any} gpu */
const backendOf = gpu=>createBackend({ scratches: testScratch,
    device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
    now: ()=>0 });

/** @param {any} descriptor */
const createSampler = descriptor=>({ kind: 'sampler', id: `sampler-${JSON.stringify(descriptor)}`,
    descriptor });

/**
 * A root of one version, made the way the graphics layer makes it, on its own
 * or as a recording whose twin plays as `way` says.
 *
 * @param {8 | 9} version @param {string} way  'direct' or one of `WAYS`
 * @param {object} [caps]  what the root is made with besides its services
 */
async function rig(version, way, caps = {}){
    const factory = version === 9 ? createDirect3D9 : createDirect3D8;
    const lend = way !== 'direct';
    const { reuse = false, putOut = false, refuses = 0, unsaid = false,
        packed = false, early = undefined, walks = true } = /** @type {any} */ (caps);
    const memory = await guestMemory(lend, reuse, putOut, packed);
    const gpu = createFakeDevice({ occlusionSamples: index=>17 + index });
    // What each vertex and index buffer holds once a submit's writes and
    // copies have landed: the bytes its draws read.
    /** @type {any[]} */
    const drawn = [];
    const createBuffer = gpu.device.createBuffer;
    gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const made = createBuffer(descriptor);
        if (((descriptor.usage ?? 0) & DRAWN_FROM) !== 0)
        {
            drawn.push(made);
        }
        return made;
    };
    // The program's textures, in the order they were made, for what each holds.
    /** @type {any[]} */
    const textures = [];
    const createTexture = gpu.device.createTexture;
    gpu.device.createTexture = (/** @type {any} */ descriptor)=>{
        const made = createTexture(descriptor);
        if (['texture', 'cube', 'volume'].includes(descriptor.label))
        {
            textures.push(made);
        }
        return made;
    };
    const submit = gpu.queue.submit;
    const reads = readsOf(gpu);
    gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
        submit(buffers);
        gpu.calls.push({ op: 'holds', held: reads(drawn.filter(buffer=>!buffer.destroyed)) });
    };
    // As the product has it: a texture nobody can lock is taken up from what updates it.
    caps = { takesSources: true, ...caps };
    const services = {
        ...caps,
        ...(way.endsWith('watched') ? { watchWrites: everyPage }
            : memory.watchWrites
                ? { watchWrites: memory.watchWrites, lastWrite: memory.lastWrite } : {}),
        guest: memory.guest,
        allocate: memory.allocate,
        free: memory.free,
    };
    /** Where the walk in Rust works: told of each room, `walks` false for a ring played whole. */
    const rooms = walks && memory.over ? ringWalks(memory.over.run).root() : null;
    /** @type {Int32Array[]} */
    const walked = [];
    const walkRoom = rooms ? (/** @type {number} */ words)=>{
        const room = rooms.room(words);
        walked.push(room.words);
        return room;
    } : undefined;
    /**
     * Lends refused by a seed, as a full stash, a full table and a page that will not pin have
     * them: one in `refuses`, those ahead of their call and a call's own alike.
     *
     * @param {any} sender
     */
    const refusing = sender=>{
        const { lender } = sender;
        const roll = seeded(refuses);
        const lendIt = lender.lend;
        lender.lend = (/** @type {any[]} */ ...range)=>(refuses > 0 && roll(refuses) === 0 ? -1
            : lendIt(...range));
        if (early === false)
        {
            // Far behind, as it says, a texture is left to its draw (`sendQuiet`).
            sender.behind = ()=>Infinity;
        }
        return sender;
    };
    const holds = memory.holds;
    /** What the transport said it lost. @type {string[]} */
    const losses = [];
    /** The memory layer's hold, where memory is lent. */
    const holdPages = holds ? (/** @type {number} */ address, /** @type {number} */ length,
        /** @type {any} */ until)=>holds.hold(address, length, until) : undefined;
    /** Sends what was recorded and has the twin play it, as far as the way allows. */
    let settle = async()=>{};
    /** Plays what is held, for an answer the program waits on. */
    let release = ()=>{};
    /** Plays what was sent, on this thread: what a fence waits on (`serveWhileWaiting`). */
    let meanwhile = ()=>{};
    let close = ()=>{};
    /** A run of the program's ring handed to the device. */
    let commands = (/** @type {any} */ device, /** @type {Uint8Array} */ records,
        /** @type {any[]} */ objects = [])=>device.commands(records, objects);
    /** What is done once no draw still to be made reads a storage. */
    let whenRead = (/** @type {number} */ _base, /** @type {() => void} */ then)=>then();
    /** Has the twin play what it was sent by now. */
    let playAll = ()=>{};
    /** The calls the played device was given, as text, since the last look. @type {string[]} */
    const given = [];
    /** The guest bytes the batches lent, by what for; null where nothing is batched. @type {() => Record<string, number> | null} */
    let lent = ()=>null;
    /**
     * Whether the object made last on the recording side is the twin's last as well: each
     * side numbers what its calls hand out, and one numbered on one side alone has every call
     * after it made on another's object, unseen while that has a method of the name.
     */
    let numbered = async()=>true;
    /** @type {any} */
    let d3d;
    if (way === 'direct')
    {
        d3d = factory({ ...deviceRooms(), ...services, backend: backendOf(gpu), createSampler });
    }
    else
    {
        const over = memory.over;
        /**
         * What the twin writes outside a call -- pixels read back -- reaches the guest as the
         * worker sends it, in its turn among the answers.
         *
         * @type {(address: number, bytes: Uint8Array) => void}
         */
        let writeBack = ()=>{};
        /** @param {number} address @param {Uint8Array} bytes */
        const wrote = (address, bytes)=>{
            if (memory.gone(address))
            {
                losses.push(`pixels read back into 0x${address.toString(16)}, given back`);
            }
            memory.guest.setBytes(address, bytes);
        };
        /** Told when the GPU has counted, as the worker tells its receiver. */
        let counted = ()=>{};
        const useRust = /** @type {any} */ (caps).rustTwin;
        const playWith = useRust && version === 8
            ? (/** @type {any} */ options)=>playedDirect3D(o=>eightRoot(o, createHere), options)
            : useRust ? rustTwin
                : (/** @type {any} */ options)=>playedDirect3D(factory, options);
        const played = playWith({ ...deviceRooms(), ...caps,
            ...useRust ? { gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }) } : {},
            backend: backendOf(gpu),
            divergence: (/** @type {string} */ api, /** @type {string} */ detail,
                /** @type {string | undefined} */ severity)=>
                void (severity === 'loss' && losses.push(detail)),
            occlusionCounted: ()=>counted(),
            createSampler,
            borrower: over?.borrower,
            writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
                writeBack(address, bytes),
        });
        // Every call the played device is given, as it is given it.
        const play = played.play;
        let probing = false;
        let reached = 0;
        played.play = (/** @type {any} */ call)=>{
            const fields = callFields(call);
            if (fields.m === 'commands' && fields.a?.length === 4)
            {
                // A run is a part of the ring of calls: what lies about it is of no call.
                const [records, objects, from, to] = fields.a;
                fields.a = [records.subarray(from, to), objects];
            }
            given.push(JSON.stringify(plain(fields)));
            const answer = unsaid && call.op === OP.LENT ? undefined : play(call);
            if (probing && call.m === 'CreateDevice')
            {
                call.a[1].device.BeginScene = ()=>{
                    reached++;
                    return D3D_OK;
                };
            }
            return answer;
        };
        numbered = async()=>{
            await settle();
            probing = true;
            /** @type {{ device?: any }} */
            const out = {};
            assert.equal(d3d.CreateDevice({ ...PARAMETERS }, out), D3D_OK);
            out.device.BeginScene();
            await settle();
            return reached === 1;
        };
        if (way.startsWith('held'))
        {
            const carried = carriedTo(played, {
                held: true,
                served: true,
                later: ()=>{},
                now: ()=>0,
                on: { wrote, adopted: ()=>{},
                    divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
                        void losses.push(detail) },
                lending: over?.lent,
            });
            const { sender, receiver, pump } = carried;
            meanwhile = pump;
            counted = ()=>receiver.counted();
            writeBack = receiver.writeBack;
            release = ()=>{
                sender.flush();
                pump();
            };
            settle = async()=>{
                for (let round = 0; round < 4; round++)
                {
                    release();
                    await turns(2);
                }
            };
            close = carried.close;
            lent = ()=>sender.lentBy();
            d3d = recordedDirect3D(factory, { ...deviceRooms(), watchWrites: null,
                ...services, holdPages, walkRoom }, refusing(sender));
        }
        else if (way.startsWith('ring'))
        {
            const bytes = way.endsWith('small') ? SMALL_RING_BYTES
                : RING_BYTES;
            const rings = { calls: createRingMemory({ capacity: bytes.calls, align: 8 }),
                replies: createRingMemory({ capacity: bytes.replies, align: 8 }) };
            const sender = createSender({
                rings,
                now: ()=>0,
                keepFrames: ()=>({ missing: 0, letGo: ()=>{} }),
                on: { wrote, adopted: ()=>{},
                    divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
                        void losses.push(detail) },
                lending: over?.lent,
            });
            const receiver = createReceiver({ played, rings,
                run: way.endsWith('in place') ? over?.run : null });
            meanwhile = ()=>{
                receiver.take();
            };
            if (way.endsWith('in place') && over)
            {
                ({ commands, whenRead, playAll } = ringInPlace(over.run, ()=>{
                    sender.flush();
                    receiver.take();
                }, way.includes('draws')));
            }
            counted = ()=>receiver.counted();
            writeBack = receiver.writeBack;
            // A small ring's records wait for room a turn at a time.
            settle = async()=>{
                sender.flush();
                await turns(12);
                for (let round = 0; round < 256 && receiver.unread(); round++)
                {
                    await turns(2);
                }
                await turns(12);
            };
            close = ()=>{
                const paths = ringPaths.get(way) ?? {};
                for (const [key, value] of Object.entries(sender.sent()))
                {
                    paths[key] = (paths[key] ?? 0) + value;
                }
                ringPaths.set(way, paths);
                sender.close();
                receiver.close();
            };
            lent = ()=>sender.lentBy();
            d3d = recordedDirect3D(factory, { ...deviceRooms(), watchWrites: null,
                ...services, holdPages, walkRoom }, refusing(sender));
        }
    }
    return { version, way, early, walked, d3d, gpu, memory, settle, release, meanwhile, close, lent,
        given, commands, whenRead, playAll,
        losses, numbered, textures };
}

/**
 * A program's shaders and declaration are numbered from counters of the
 * module, which every device in this process shares: the numbers in the names
 * of what is built from them say only how many were made before.
 */
const SHADER_NUMBERS = /^(programmable|vs|ps):\d+\/\d+\/\d+/;

/**
 * What the GPU was asked, as text: an object the double made by its id, bytes
 * by their exact bits.
 *
 * @param {any} value @param {number} depth @returns {any}
 */
function plain(value, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return typeof value === 'function' ? undefined : value;
    }
    if (ArrayBuffer.isView(value))
    {
        return createHash('sha1').update(new Uint8Array(value.buffer, value.byteOffset,
            value.byteLength)).digest('hex').slice(0, 16) + `/${value.byteLength}`;
    }
    if (typeof value.id === 'string' && typeof value.kind === 'string' && depth > 0)
    {
        return value.id;
    }
    if (depth > 6)
    {
        return '...';
    }
    if (Array.isArray(value))
    {
        return value.map(item=>plain(item, depth + 1));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value).sort())
    {
        // A declaration's number is its place among all of this process.
        if (typeof value[key] !== 'function' && !(key === 'id' && 'reportedFvf' in value))
        {
            out[key] = key === 'label' && typeof value[key] === 'string'
                ? value[key].replace(SHADER_NUMBERS, '$1:#/#/#')
                : plain(value[key], depth + 1);
        }
    }
    return out;
}

/**
 * The objects the GPU is asked to make, and the field of a call that holds
 * the one it made. What they are made of is compared, not when: a pipeline
 * and its shader are built in promises, which settle between the program's
 * calls when the device draws itself and after a batch when a twin plays it.
 */
const MADE = /** @type {Record<string, string>} */ ({
    createTexture: 'texture', createView: 'view', createShaderModule: 'module',
    getCompilationInfo: 'module', createBuffer: 'createBuffer',
    createBindGroupLayout: 'createBindGroupLayout', createPipelineLayout: 'createPipelineLayout',
    createBindGroup: 'createBindGroup', createRenderPipeline: 'createRenderPipeline',
    createQuerySet: 'createQuerySet',
});

/**
 * What the GPU was asked between two looks, with every object named by what
 * it was made of -- the objects made, in no order, and every other call in
 * the order it was made -- so two runs that asked the same name it the same.
 *
 * @param {any[]} calls
 * @returns {{ made: string[], stream: string[] }}
 */
function asked(calls){
    /** @type {Map<string, string>} */
    const names = new Map();
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @param {any} value @returns {any} */
    const rename = value=>{
        if (typeof value === 'string')
        {
            const known = names.get(value);
            if (known)
            {
                return known;
            }
            const kind = /^([A-Za-z]+)-\d+$/.exec(value);
            if (kind)
            {
                const n = counts.get(kind[1]) ?? 0;
                counts.set(kind[1], n + 1);
                const name = `${kind[1]}@${n}`;
                names.set(value, name);
                return name;
            }
            return value;
        }
        if (value === null || typeof value !== 'object')
        {
            return value;
        }
        if (Array.isArray(value))
        {
            return value.map(rename);
        }
        /** @type {Record<string, any>} */
        const out = {};
        for (const key of Object.keys(value))
        {
            out[key] = rename(value[key]);
        }
        return out;
    };
    /** @type {string[]} */
    const made = [];
    /** @type {string[]} */
    const stream = [];
    for (const call of calls)
    {
        const into = call.op === 'writeBuffer' ? call.buffer
            : call.op === 'copyBufferToBuffer' ? call.destination : null;
        if (into && ((into.descriptor?.usage ?? 0) & DRAWN_FROM) !== 0)
        {
            continue;
        }
        const flat = plain(call);
        const field = MADE[call.op];
        if (field && call.op !== 'getCompilationInfo')
        {
            const id = flat[field];
            const rest = { ...flat };
            delete rest[field];
            const content = JSON.stringify(rename(rest));
            const kind = `${call.op}:${createHash('sha1').update(content).digest('hex')
                .slice(0, 12)}`;
            const n = counts.get(kind) ?? 0;
            counts.set(kind, n + 1);
            names.set(id, `${kind}#${n}`);
            made.push(`${kind}#${n} ${content}`);
            continue;
        }
        const line = JSON.stringify(rename(flat));
        (field ? made : stream).push(line);
    }
    return { made: made.sort(), stream };
}

/**
 * One run of a scenario: the program's side of it, written down as it goes.
 *
 * @param {Awaited<ReturnType<typeof rig>>} on
 */
function runner(on){
    /** What the program saw, a line a call or a look. @type {string[]} */
    const seen = [];
    /** What the GPU was asked before each look, and the calls the played device was given. @type {{ label: string, made: string[], stream: string[], calls: string[] }[]} */
    const looks = [];
    /** @type {WeakMap<object, string>} */
    const names = new WeakMap();
    let named = 0;
    /**
     * A value as the program reads it: the device's objects by the order they
     * were first seen in, numbers and bytes as they are.
     *
     * @param {any} value @param {number} depth @returns {any}
     */
    const shown = (value, depth = 0)=>{
        if (value === null || typeof value !== 'object')
        {
            return typeof value === 'function' ? undefined : value;
        }
        if (ArrayBuffer.isView(value))
        {
            return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)].join(',');
        }
        if (Object.values(value).some(member=>typeof member === 'function')
            || typeof value.QueryInterface === 'function' || typeof value.addRef === 'function')
        {
            let name = names.get(value);
            if (!name)
            {
                name = `#${named++}`;
                names.set(value, name);
            }
            return name;
        }
        if (depth > 4)
        {
            return '...';
        }
        if (Array.isArray(value))
        {
            return value.map(one=>shown(one, depth + 1));
        }
        /** @type {Record<string, any>} */
        const out = {};
        for (const key of Object.keys(value).sort())
        {
            out[key] = shown(value[key], depth + 1);
        }
        return out;
    };
    return {
        on,
        seen,
        looks,
        /**
         * A call, made and answered: what the answer is once settled, and what
         * it wrote into the structures it was given.
         *
         * @param {string} label @param {() => any} make @param {any[]} [outs]
         */
        async call(label, make, outs = []){
            let answer = make();
            if (answer instanceof Promise)
            {
                on.release();
                answer = await answer;
            }
            seen.push(`${label} -> ${JSON.stringify(shown(answer))}`
                + (outs.length > 0 ? ` ${JSON.stringify(shown(outs))}` : ''));
            return answer;
        },
        /**
         * The guest's bytes in a range, as the program would read them now.
         *
         * @param {string} label @param {number} address @param {number} length
         */
        bytes(label, address, length){
            const bytes = on.memory.guest.snapshot(address, length);
            seen.push(`${label} @${(address >>> 0).toString(16)} = ${createHash('sha1')
                .update(bytes).digest('hex').slice(0, 16)}`);
            return bytes;
        },
        /**
         * Everything recorded played, and what the GPU was asked since the last
         * look taken; and the whole of guest memory.
         *
         * @param {string} label
         */
        async look(label){
            await on.settle();
            const looked = { label, ...asked(on.gpu.calls),
                calls: on.given.splice(0).map(byAddress) };
            if (on.early)
            {
                // Sent before a draw asks, a texture's writes are split otherwise and stand at no
                // set place among the rest: what each holds by now is compared for them.
                looked.stream = [...on.textures.map(texture=>heldBy(texture).join(' ')).sort(),
                    ...looked.stream.filter(line=>!line.includes('"op":"writeTexture"'))];
            }
            looks.push(looked);
            on.gpu.reset();
            seen.push(`${label}: memory ${createHash('sha1').update(on.memory.ram).digest('hex')}`);
        },
    };
}

/**
 * Where two runs part: the first line each wrote differently, with a line of
 * context before it.
 *
 * @param {string[]} direct @param {string[]} played @param {string} what
 * @returns {string | null}
 */
function parting(direct, played, what){
    const length = Math.max(direct.length, played.length);
    for (let index = 0; index < length; index++)
    {
        if (direct[index] !== played[index])
        {
            /** Where the two part, of lines too long to be shown. */
            let alike = 0;
            while (direct[index]?.[alike] === played[index]?.[alike]
                && alike < direct[index]?.length)
            {
                alike++;
            }
            const from = Math.max(0, alike - 200);
            const cut = (/** @type {string | undefined} */ line)=>(line === undefined
                ? '(nothing)' : line.length > 600 ? `${from > 0 ? '...' : ''}${
                    line.slice(from, from + 600)}...` : line);
            return `${what} parts at line ${index}`
                + (index > 0 ? `\n    after:  ${cut(direct[index - 1])}` : '')
                + `\n    direct: ${cut(direct[index])}\n    played: ${cut(played[index])}`;
        }
    }
    return null;
}

/**
 * A call given with what it was lent told by address, pieces that meet made one: a walk tells of
 * what the draws it passed over read after what the device's own draws did, and of the same bytes.
 *
 * @param {string} line
 */
const byAddress = line=>{
    if (!line.includes('"lent":['))
    {
        return line;
    }
    const call = JSON.parse(line);
    /** @type {[number, number][]} */
    const pieces = [];
    for (const { address, length } of [...call.lent].sort((a, b)=>a.address - b.address))
    {
        const last = pieces[pieces.length - 1];
        if (last && address <= last[0] + last[1])
        {
            last[1] = Math.max(last[1], address + length - last[0]);
            continue;
        }
        pieces.push([address, length]);
    }
    return JSON.stringify({ ...call, lent: pieces });
};

/**
 * Runs a scenario on a device that draws itself and through every way, and
 * says each way it parts from the first.
 *
 * @param {8 | 9} version
 * @param {(run: ReturnType<typeof runner>) => Promise<void>} scenario
 * @param {readonly string[]} [ways]
 * @param {object} [caps]
 * @param {string} [against]  the run the ways are held to: the device that draws itself,
 *     or one of the ways
 * @param {boolean} [given]  what the played device was given compared, call by call,
 *     in place of what the GPU was asked: what a transport decides, where the GPU's
 *     stream also holds the twin's own turns
 * @returns {Promise<string[]>}
 */
async function divergences(version, scenario, ways = WAYS, caps = {}, against = 'direct',
    given = false)
{
    const direct = runner(await rig(version, against, { ...caps,
        .../** @type {any} */ (caps).reference }));
    try
    {
        await scenario(direct);
    }
    finally
    {
        direct.on.close();
    }
    /** @type {string[]} */
    const found = [];
    // A frame the GPU refused draws nothing, whichever side it is on, and
    // the two sides would agree on what they asked of it all the same.
    /** @param {string} side @param {any} on */
    const refused = (side, on)=>{
        if (on.gpu.errors.length > 0)
        {
            found.push(`[${side}] the GPU refused: ${on.gpu.errors[0]}`);
        }
    };
    refused('direct', direct.on);
    for (const way of ways)
    {
        const played = runner(await rig(version, way, caps));
        try
        {
            await scenario(played);
            if (!await played.on.numbered().catch(()=>false))
            {
                found.push(`[${way}] the two sides number their objects otherwise`);
            }
        }
        finally
        {
            played.on.close();
        }
        played.on.walked.forEach(words=>/** @type {any} */ (caps).walked?.(words));
        refused(way, played.on);
        found.push(...played.on.losses.concat(played.on.memory.missed)
            .map(loss=>`[${way}] lost: ${loss}`));
        const answers = parting(direct.seen, played.seen, 'what the program saw');
        if (answers)
        {
            found.push(`[${way}] ${answers}`);
        }
        const count = Math.max(direct.looks.length, played.looks.length);
        for (let look = 0; look < count; look++)
        {
            const one = direct.looks[look] ?? { label: '?', made: [], stream: [], calls: [] };
            const other = played.looks[look] ?? { label: '?', made: [], stream: [], calls: [] };
            const gpu = given
                ? parting(one.calls, other.calls, `what the played device was given (${one.label})`)
                : parting(one.made, other.made, `the objects the GPU made (${one.label})`)
                    ?? parting(one.stream, other.stream, `what the GPU was asked (${one.label})`);
            if (gpu)
            {
                found.push(`[${way}] ${gpu}`);
                break;
            }
        }
    }
    return found;
}

/**
 * Asserts a scenario parts nowhere, every divergence in the message.
 *
 * @param {8 | 9} version
 * @param {(run: ReturnType<typeof runner>) => Promise<void>} scenario
 * @param {readonly string[]} [ways]
 * @param {object} [caps]
 */
async function same(version, scenario, ways, caps){
    const found = await divergences(version, scenario, ways, caps);
    assert.deepEqual(found, [], `\n${found.join('\n')}`);
}

// --- the program's side: helpers a scenario writes its calls with ---

const STRIDE = 24;
const FVF_LIT = FVF.XYZ | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);
const FVF_RHW = FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);
const STRIDE_RHW = 28;

/**
 * Four corners of a quad, a vertex of `FVF_LIT` each, written at an address.
 *
 * @param {ReturnType<typeof runner>} run @param {number} address @param {number} seed
 * @param {number} [count]
 */
function writeVertices(run, address, seed, count = 4){
    const view = new DataView(run.on.memory.ram.buffer, byteAt(run, address, count * STRIDE),
        count * STRIDE);
    for (let corner = 0; corner < count; corner++)
    {
        view.setFloat32(corner * STRIDE, (corner & 1 ? 1 : -1) * (1 - seed / 64), true);
        view.setFloat32(corner * STRIDE + 4, (corner & 2 ? 1 : -1) * (1 - seed / 128), true);
        view.setFloat32(corner * STRIDE + 8, 0.25 + (corner % 4) / 16, true);
        view.setUint32(corner * STRIDE + 12, (0xff102030 + seed * 0x010203 + corner) >>> 0, true);
        view.setFloat32(corner * STRIDE + 16, corner & 1, true);
        view.setFloat32(corner * STRIDE + 20, corner >> 1 & 1, true);
    }
}

/**
 * A quad of `FVF_RHW` vertices covering `width` by `height` target pixels, as
 * a draw from user memory takes it.
 *
 * @param {number} width @param {number} height @param {number} colour
 */
function screenQuad(width, height, colour){
    const out = new Uint8Array(STRIDE_RHW * 4);
    const view = new DataView(out.buffer);
    [[0, 0], [width, 0], [0, height], [width, height]].forEach(([x, y], corner)=>{
        view.setFloat32(corner * STRIDE_RHW, x, true);
        view.setFloat32(corner * STRIDE_RHW + 4, y, true);
        view.setFloat32(corner * STRIDE_RHW + 8, 0.5, true);
        view.setFloat32(corner * STRIDE_RHW + 12, 1, true);
        view.setUint32(corner * STRIDE_RHW + 16, colour >>> 0, true);
        view.setFloat32(corner * STRIDE_RHW + 20, x > 0 ? 1 : 0, true);
        view.setFloat32(corner * STRIDE_RHW + 24, y > 0 ? 1 : 0, true);
    });
    return out;
}

/**
 * Fills a locked rectangle's rows: `rows` rows of `rowBytes` at `pitch`.
 *
 * @param {ReturnType<typeof runner>} run @param {number} address @param {number} pitch
 * @param {number} rows @param {number} rowBytes @param {number} seed
 */
function fillRows(run, address, pitch, rows, rowBytes, seed){
    for (let row = 0; row < rows; row++)
    {
        const at = address - RAM_BASE + row * pitch;
        run.on.memory.writing(address + row * pitch, rowBytes);
        for (let index = 0; index < rowBytes; index++)
        {
            run.on.memory.ram[at + index] = (seed * 31 + row * 7 + index) & 0xff;
        }
    }
}

/** @param {number} value */
const identity = value=>{
    const matrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    matrix[12] = value;
    return matrix;
};

/**
 * What a caller makes of the copies a Direct3D 8 call describes: the bytes
 * moved in guest memory, as the seam moves them.
 *
 * @param {ReturnType<typeof runner>} run @param {{ moves?: any[] }} held
 */
function applyMoves(run, held){
    for (const move of held.moves ?? [])
    {
        for (let row = 0; row < move.rows; row++)
        {
            run.on.memory.guest.setBytes(move.to + row * move.toPitch,
                run.on.memory.guest.snapshot(move.from + row * move.fromPitch, move.rowBytes));
        }
    }
}

const PARAMETERS = {
    swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 32,
    backBufferHeight: 32, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: true,
    autoDepthStencilFormat: D3DFMT.D24S8,
};

/**
 * A Direct3D 9 device, with a static vertex and index buffer of one quad.
 *
 * @param {ReturnType<typeof runner>} run @param {object} [parameters]
 */
async function device9(run, parameters = {}){
    /** @type {{ device?: any }} */
    const out = {};
    await run.call('CreateDevice', ()=>run.on.d3d.CreateDevice({ ...PARAMETERS, ...parameters },
        out), [out]);
    const device = out.device;
    /** @type {{ buffer?: any }} */
    const vertices = {};
    /** @type {{ buffer?: any }} */
    const indices = {};
    await run.call('CreateVertexBuffer', ()=>device.CreateVertexBuffer(4 * STRIDE, 0, FVF_LIT,
        D3DPOOL.MANAGED, vertices), [vertices]);
    await run.call('CreateIndexBuffer', ()=>device.CreateIndexBuffer(12, 0, D3DFMT_INDEX.INDEX16,
        D3DPOOL.MANAGED, indices), [indices]);
    /** @type {{ pBits?: number }} */
    const locked = {};
    await run.call('Lock vertices', ()=>vertices.buffer.Lock(0, 0, locked, 0), [locked]);
    writeVertices(run, /** @type {number} */ (locked.pBits), 1);
    await run.call('Unlock vertices', ()=>vertices.buffer.Unlock());
    await run.call('Lock indices', ()=>indices.buffer.Lock(0, 0, locked, 0), [locked]);
    new Uint16Array(run.on.memory.ram.buffer, byteAt(run, /** @type {number} */ (locked.pBits), 12), 6)
        .set([0, 1, 2, 2, 1, 3]);
    await run.call('Unlock indices', ()=>indices.buffer.Unlock());
    return { device, vertices: vertices.buffer, indices: indices.buffer };
}

/**
 * A texture of one version, its levels filled through their locks.
 *
 * @param {ReturnType<typeof runner>} run @param {any} device @param {string} label
 * @param {{ size?: number, levels?: number, usage?: number, pool?: number, seed?: number,
 *     format?: number }} [options]
 */
async function makeTexture(run, device, label, options = {}){
    const { size = 8, levels = 2, usage = 0, pool = D3DPOOL.MANAGED, seed = 1,
        format = D3DFMT.A8R8G8B8 } = options;
    /** @type {{ texture?: any }} */
    const made = {};
    await run.call(`CreateTexture ${label}`, ()=>device.CreateTexture(size, size, levels, usage,
        format, pool, made), [made]);
    for (let level = 0; level < levels; level++)
    {
        await fillLevel(run, made.texture, `${label}[${level}]`, level, seed + level, { size });
    }
    return made.texture;
}

/**
 * One level of a texture written through a lock of all of it, or of a
 * rectangle of it.
 *
 * @param {ReturnType<typeof runner>} run @param {any} texture @param {string} label
 * @param {number} level @param {number} seed
 * @param {{ rect?: { left: number, top: number, right: number, bottom: number } | null,
 *     flags?: number, size?: number }} [options]  `size` is the top level's
 */
async function fillLevel(run, texture, label, level, seed, options = {}){
    const { rect = null, flags = 0, size = 8 } = options;
    /** @type {{ pBits?: number, Pitch?: number }} */
    const rectOut = {};
    const hr = await run.call(`LockRect ${label}`, ()=>texture.LockRect(level, rectOut, rect,
        flags), [rectOut]);
    if (hr !== D3D_OK)
    {
        return rectOut;
    }
    const width = rect ? rect.right - rect.left : Math.max(1, size >> level);
    const height = rect ? rect.bottom - rect.top : Math.max(1, size >> level);
    fillRows(run, /** @type {number} */ (rectOut.pBits), /** @type {number} */ (rectOut.Pitch),
        height, width * 4, seed);
    await run.call(`UnlockRect ${label}`, ()=>texture.UnlockRect(level));
    return rectOut;
}

/**
 * One textured, lit-off draw of the static quad.
 *
 * @param {ReturnType<typeof runner>} run @param {any} device @param {string} label
 * @param {any} texture @param {number} shift
 */
async function drawQuad9(run, device, label, texture, shift){
    await run.call(`SetTexture ${label}`, ()=>device.SetTexture(0, texture));
    await run.call(`SetTransform ${label}`, ()=>device.SetTransform(D3DTS.WORLD, identity(shift)));
    await run.call(`DrawIndexedPrimitive ${label}`, ()=>device.DrawIndexedPrimitive(
        D3DPT.TRIANGLELIST, 0, 0, 4, 0, 2));
}

// --- Direct3D 9 ---

test('Direct3D 9: buffers locked plain, with DISCARD and with NOOVERWRITE, drawn between'
    + ' the locks, play what the device drew itself', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        /** @type {{ buffer?: any }} */
        const dynamic = {};
        await run.call('CreateVertexBuffer dynamic', ()=>device.CreateVertexBuffer(64 * STRIDE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
        /** @type {{ buffer?: any }} */
        const dynamicIndices = {};
        await run.call('CreateIndexBuffer dynamic', ()=>device.CreateIndexBuffer(256,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT,
            dynamicIndices), [dynamicIndices]);
        const tex = await makeTexture(run, device, 'tex');
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        for (let frame = 0; frame < 3; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000010 + frame, 1, 0));
            await run.call('SetStreamSource static', ()=>device.SetStreamSource(0, vertices, 0,
                STRIDE));
            await drawQuad9(run, device, `static ${frame}`, tex, frame / 8);
            // Two user clip planes, moving from frame to frame: the planes
            // reach the block a draw carries, wherever the device draws.
            await run.call('SetClipPlane 0', ()=>device.SetClipPlane(0, [1, 0, 0, frame / 4]));
            await run.call('SetClipPlane 4', ()=>device.SetClipPlane(4, [0, -1, 0.5, 1]));
            await run.call('SetRenderState CLIPPLANEENABLE', ()=>device.SetRenderState(
                D3DRS.CLIPPLANEENABLE, 0b10001));
            await drawQuad9(run, device, `clipped ${frame}`, tex, frame / 8);
            await run.call('SetRenderState CLIPPLANEENABLE off', ()=>device.SetRenderState(
                D3DRS.CLIPPLANEENABLE, 0));
            // Part of a vertex in: the whole vertices go into the first, and
            // the buffer is bound at the rest.
            await run.call('SetStreamSource part of a vertex in', ()=>device.SetStreamSource(0,
                vertices, STRIDE + 8, STRIDE));
            assert.equal(await run.call(`DrawIndexedPrimitive part of a vertex in ${frame}`,
                ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 2, 0, 1)), D3D_OK);
            await run.call('SetStreamSource static again', ()=>device.SetStreamSource(0, vertices,
                0, STRIDE));
            // A frame's worth of quads into one dynamic buffer: the first with
            // DISCARD, the rest after it with NOOVERWRITE, and one with neither.
            await run.call('SetStreamSource dynamic', ()=>device.SetStreamSource(0,
                dynamic.buffer, 0, STRIDE));
            for (let quad = 0; quad < 4; quad++)
            {
                const flags = quad === 0 ? D3DLOCK.DISCARD : quad === 3 ? 0 : D3DLOCK.NOOVERWRITE;
                /** @type {{ pBits?: number }} */
                const locked = {};
                await run.call(`Lock dynamic ${frame}/${quad}`, ()=>dynamic.buffer.Lock(
                    quad * 4 * STRIDE, 4 * STRIDE, locked, flags), [locked]);
                writeVertices(run, /** @type {number} */ (locked.pBits), 8 * frame + quad + 2);
                await run.call(`Unlock dynamic ${frame}/${quad}`, ()=>dynamic.buffer.Unlock());
                await run.call(`DrawIndexedPrimitive dynamic ${frame}/${quad}`,
                    ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, quad * 4, 0, 4, 0, 2));
            }
            // Indices of their own, DISCARD then NOOVERWRITE, a strip read at the draw.
            await run.call('SetIndices dynamic', ()=>device.SetIndices(dynamicIndices.buffer));
            for (let part = 0; part < 2; part++)
            {
                /** @type {{ pBits?: number }} */
                const locked = {};
                await run.call(`Lock indices ${frame}/${part}`, ()=>dynamicIndices.buffer.Lock(
                    part * 16, 16, locked, part === 0 ? D3DLOCK.DISCARD : D3DLOCK.NOOVERWRITE),
                [locked]);
                new Uint16Array(run.on.memory.ram.buffer,
                    byteAt(run, /** @type {number} */ (locked.pBits), 8), 4).set(part === 0
                    ? [0, 1, 2, 3] : [3, 2, 1, 0]);
                await run.call(`Unlock indices ${frame}/${part}`, ()=>dynamicIndices.buffer
                    .Unlock());
                await run.call(`DrawIndexedPrimitive strip ${frame}/${part}`,
                    ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLESTRIP, 0, 0, 4, part * 8, 2));
            }
            await run.call('SetIndices static', ()=>device.SetIndices(indices));
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        await run.call('Release dynamic', ()=>dynamic.buffer.release());
        await run.call('Release dynamic indices', ()=>dynamicIndices.buffer.release());
        await run.call('Release tex', ()=>tex.release());
        await run.call('Release vertices', ()=>vertices.release());
        await run.call('Release indices', ()=>indices.release());
        await run.call('Release device', ()=>device.release());
        await run.look('end');
    });
});

test('Direct3D 9: locks of any bytes, one beginning where the one before it ends and written before'
    + ' that is let go, play what the device drew itself', async()=>{
    await same(9, async run=>{
        const { device } = await device9(run);
        // Its last byte in a word of its own.
        const length = 16 * STRIDE + 1;
        const next = seeded(0x0dd);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        for (const [name, usage, pool, flags] of /** @type {const} */ ([
            ['dynamic', D3DUSAGE.DYNAMIC, D3DPOOL.DEFAULT, D3DLOCK.NOOVERWRITE],
            ['managed', 0, D3DPOOL.MANAGED, 0]]))
        {
            /** @type {{ buffer?: any }} */
            const made = {};
            await run.call(`CreateVertexBuffer ${name}`, ()=>device.CreateVertexBuffer(length,
                usage, FVF_LIT, pool, made), [made]);
            await run.call(`SetStreamSource ${name}`, ()=>device.SetStreamSource(0, made.buffer, 0,
                STRIDE));
            for (let frame = 0; frame < 12; frame++)
            {
                // Batches of a byte or more, all written, then each locked and let go.
                const sizes = frame === 0 ? [length]
                    : frame === 1 ? [1] : Array.from({ length: 3 }, ()=>1 + next(23));
                const bytes = sizes.reduce((sum, size)=>sum + size, 0);
                let at = frame === 0 ? 0 : frame === 1 ? length - 1 : next(length - bytes);
                for (let batch = 0; batch < sizes.length; batch++)
                {
                    /** @type {{ pBits?: number }} */
                    const locked = {};
                    await run.call(`Lock ${name} ${frame}/${batch}`, ()=>made.buffer.Lock(at,
                        sizes[batch], locked, flags), [locked]);
                    if (batch === 0)
                    {
                        const written = new Uint8Array(run.on.memory.ram.buffer,
                            byteAt(run, /** @type {number} */ (locked.pBits), bytes), bytes);
                        for (let k = 0; k < bytes; k++)
                        {
                            written[k] = frame === 0 ? 1 : next(120);
                        }
                    }
                    await run.call(`Unlock ${name} ${frame}/${batch}`, ()=>made.buffer.Unlock());
                    at += sizes[batch];
                }
                await run.call('BeginScene', ()=>device.BeginScene());
                await run.call(`DrawPrimitive ${name} ${frame}`, ()=>device.DrawPrimitive(
                    D3DPT.TRIANGLESTRIP, 0, 14));
                await run.call('EndScene', ()=>device.EndScene());
                await run.call('Present', ()=>device.Present());
                await run.call('idle', ()=>device.idle());
                await run.look(`${name} ${frame}`);
            }
        }
    });
});

/**
 * A dynamic buffer locked with DISCARD and unlocked at once, then written
 * through the pointer the lock gave and drawn from, as a game that skins its
 * models into one does: a dynamic buffer's memory stays the buffer's after
 * the unlock, as a driver keeps it. Each frame writes four quads, draws them
 * every way a draw names its vertices -- from a start vertex, from a base and
 * a minimum index, and in Direct3D 9 from a run of the command ring -- and
 * writes one again between two draws of it. What the batches carry of it
 * after its first draw is what was written, not the buffer.
 *
 * @param {8 | 9} version
 */
const writtenAfterUnlock = version=>async(/** @type {ReturnType<typeof runner>} */ run)=>{
    const { device, indices } = version === 9 ? await device9(run) : await device8(run);
    const length = 1024 * STRIDE;
    /** @type {{ buffer?: any }} */
    const dynamic = {};
    await run.call('CreateVertexBuffer dynamic', ()=>device.CreateVertexBuffer(length,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
    if (version === 9)
    {
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, dynamic.buffer, 0,
            STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
    }
    else
    {
        await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, dynamic.buffer, STRIDE));
    }
    await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    /** @type {number[]} */
    const carried = [];
    /** The pages each frame's writes touched. @type {number[]} */
    const touched = [];
    for (let frame = 0; frame < 4; frame++)
    {
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff000030 + frame, 1, 0));
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call(`Lock DISCARD ${frame}`, ()=>dynamic.buffer.Lock(0, 0, locked,
            D3DLOCK.DISCARD), [locked]);
        await run.call(`Unlock ${frame}`, ()=>dynamic.buffer.Unlock());
        const at = /** @type {number} */ (locked.pBits);
        // Quads spread over the buffer, a different place each frame.
        const quads = [0, 1, 2, 3].map(quad=>(quad * 200 + frame * 12) * 4);
        quads.forEach((first, quad)=>writeVertices(run, at + first * STRIDE, 4 * frame + quad + 3));
        touched.push(new Set(quads.flatMap(first=>[at + first * STRIDE,
            at + (first + 4) * STRIDE - 1].map(byte=>Math.floor(byte / 4096)))).size);
        await run.call(`DrawPrimitive ${frame}`, ()=>device.DrawPrimitive(D3DPT.TRIANGLESTRIP,
            quads[0], 2));
        if (version === 9)
        {
            await run.call(`DrawIndexedPrimitive ${frame}`, ()=>device.DrawIndexedPrimitive(
                D3DPT.TRIANGLELIST, quads[1], 0, 4, 0, 2));
            const records = new Uint32Array([
                ...record(commandSlot('DrawPrimitive'), [D3DPT.TRIANGLESTRIP, quads[2], 2]),
                ...record(commandSlot('DrawIndexedPrimitive'), [D3DPT.TRIANGLELIST, quads[3], 0,
                    4, 0, 2]),
            ]);
            await run.call(`commands ${frame}`, ()=>run.on.commands(device, new Uint8Array(
                records.buffer)));
        }
        else
        {
            await run.call(`SetIndices ${frame}`, ()=>device.SetIndices(indices, quads[1]));
            await run.call(`DrawIndexedPrimitive ${frame}`, ()=>device.DrawIndexedPrimitive(
                D3DPT.TRIANGLELIST, 0, 4, 0, 2));
            await run.call(`SetIndices high ${frame}`, ()=>device.SetIndices(indices,
                quads[3] - 2));
            await run.call(`DrawIndexedPrimitive by its minimum ${frame}`,
                ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 6, 0, 2));
        }
        // The first quad again, written between two draws of it.
        writeVertices(run, at + quads[0] * STRIDE, 4 * frame + 40);
        await run.call(`DrawPrimitive again ${frame}`, ()=>device.DrawPrimitive(
            D3DPT.TRIANGLESTRIP, quads[0], 2));
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.call('idle', ()=>device.idle());
        await run.look(`frame ${frame}`);
        // A watch that says every page was written sends every page: what it
        // carries is the most, which the watch's own gate bounds instead.
        const bytes = run.on.way.endsWith('watched') ? null : run.on.lent();
        if (bytes)
        {
            carried.push((bytes.unlocked ?? 0) + (bytes.dynamic ?? 0));
        }
    }
    // The first frame lends the buffer once, at its unlock and at its first
    // draw; after it, a frame lends what the watch says it wrote: the pages its
    // quads lie on, each page once, no more.
    for (let frame = 1; frame < carried.length; frame++)
    {
        const sent = carried[frame] - carried[frame - 1];
        assert.ok(sent <= touched[frame] * 4096, `frame ${frame} lent ${sent} bytes of the`
            + ` buffer, ${length} long, its writes on ${touched[frame]} pages`);
    }
    await run.call('Release dynamic', ()=>dynamic.buffer.release());
    await run.call('Release device', ()=>device.release());
    await run.look('end');
};

/** D3DLOCK_NO_DIRTY_UPDATE: a lock that marks nothing for UpdateTexture to carry. */
const NO_DIRTY_UPDATE = 0x8000;

/**
 * A volume and a texture in system memory, locked every frame without a dirty
 * update, a few boxes and a rectangle of them marked dirty by hand and carried
 * into their twins in video memory by UpdateTexture, which are drawn -- the
 * way a game keeps a volume of lighting current. The played side reads
 * nothing of a resource in system memory but what a copy out of it moves, and
 * Direct3D 9's recording device sends the rows its copies write: what its
 * batches carry after the first frame is what the updates move, not the
 * resources, and a lock of one sends nothing ahead of it. Direct3D 8's twin
 * copies from what it was sent of the source, which goes whole.
 *
 * @param {8 | 9} version
 */
const systemMemoryUpdates = version=>async(/** @type {ReturnType<typeof runner>} */ run)=>{
    const { device, vertices, indices } = version === 9 ? await device9(run) : await device8(run);
    if (version === 9)
    {
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
    }
    const draw = version === 9 ? drawQuad9 : drawQuad8;
    const size = 32;
    const depth = 16;
    /** @type {Record<string, any>} */
    const made = { system: {}, video: {}, systemTexture: {}, videoTexture: {} };
    await run.call('CreateVolumeTexture system', ()=>device.CreateVolumeTexture(size, size, depth,
        1, 0, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, made.system), [made.system]);
    await run.call('CreateVolumeTexture video', ()=>device.CreateVolumeTexture(size, size, depth,
        1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, made.video), [made.video]);
    await run.call('CreateTexture system', ()=>device.CreateTexture(size, size, 1, 0,
        D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, made.systemTexture), [made.systemTexture]);
    await run.call('CreateTexture video', ()=>device.CreateTexture(size, size, 1, 0,
        D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, made.videoTexture), [made.videoTexture]);
    /** @param {string} label @param {any} source @param {any} destination */
    const update = async(label, source, destination)=>{
        if (version === 9)
        {
            await run.call(label, ()=>device.UpdateTexture(source, destination));
            return;
        }
        /** @type {{ moves?: any[] }} */
        const held = {};
        await run.call(label, ()=>device.UpdateTexture(source, destination, held));
        applyMoves(run, held);
    };
    /** @type {number[]} */
    const carried = [];
    for (let frame = 0; frame < 4; frame++)
    {
        /** @type {{ pBits?: number, RowPitch?: number, SlicePitch?: number }} */
        const box = {};
        await run.call(`LockBox ${frame}`, ()=>made.system.texture.LockBox(0, box, null,
            NO_DIRTY_UPDATE), [box]);
        for (const left of [0, 4])
        {
            for (let slice = frame; slice < frame + 4; slice++)
            {
                fillRows(run, /** @type {number} */ (box.pBits)
                    + slice * /** @type {number} */ (box.SlicePitch) + left * 4,
                /** @type {number} */ (box.RowPitch), 4, 16, 9 * frame + slice + left);
            }
            await run.call(`AddDirtyBox ${frame} ${left}`, ()=>made.system.texture.AddDirtyBox({
                left, top: 0, right: left + 4, bottom: 4, front: frame, back: frame + 4 }));
        }
        await run.call(`UnlockBox ${frame}`, ()=>made.system.texture.UnlockBox(0));
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call(`LockRect ${frame}`, ()=>made.systemTexture.texture.LockRect(0, rect, null,
            NO_DIRTY_UPDATE), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits) + frame * /** @type {number} */ (rect.Pitch),
            /** @type {number} */ (rect.Pitch), 2, 32, 70 + frame);
        await run.call(`AddDirtyRect ${frame}`, ()=>made.systemTexture.texture.AddDirtyRect({
            left: 0, top: frame, right: 8, bottom: frame + 2 }));
        await run.call(`UnlockRect ${frame}`, ()=>made.systemTexture.texture.UnlockRect(0));
        await update(`UpdateTexture volume ${frame}`, made.system.texture, made.video.texture);
        await update(`UpdateTexture ${frame}`, made.systemTexture.texture,
            made.videoTexture.texture);
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff000040 + frame, 1, 0));
        await draw(run, device, `volume ${frame}`, made.video.texture, 0);
        await draw(run, device, `texture ${frame}`, made.videoTexture.texture, 0.2);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look(`frame ${frame}`);
        const bytes = run.on.lent();
        if (bytes)
        {
            carried.push(Object.values(bytes).reduce((sum, value)=>sum + value, 0));
        }
    }
    // A frame moves two boxes of four by four by four and two rows. The volume drawn with goes up
    // whole, so it is lent whole, where it lies: once, and the one it was copied from never.
    for (let frame = 1; frame < (version === 9 ? carried.length : 0); frame++)
    {
        const sent = carried[frame] - carried[frame - 1];
        assert.ok(sent < size * size * depth * 4 + 1024, `frame ${frame} carried ${sent} bytes`);
    }
    for (const one of Object.values(made))
    {
        await run.call('Release', ()=>one.texture.release());
    }
    await run.call('Release device', ()=>device.release());
    await run.look('end');
};

test('Direct3D 9 and 8: a volume and a texture in system memory, locked with no dirty update,'
    + ' marked by hand and carried by UpdateTexture, draw what the device drew and carry what'
    + ' they move', async()=>{
    await same(9, systemMemoryUpdates(9));
    await same(8, systemMemoryUpdates(8));
});

test('Direct3D 8: a managed texture written every frame and copied by CopyRects out of its level'
    + ' into another managed texture, locked after the copy and drawn, draws, through every way,'
    + ' each frame\'s picture', async()=>{
    // A film played into a texture: one thread writes each frame into a managed
    // texture, the device copies its level into the managed texture it draws,
    // and the program locks that one after the copy. A managed texture keeps its
    // bytes in memory: a copy made only on the GPU left them as they were, and
    // the lock after it sent them up over the copied picture.
    await same(8, async run=>{
        const { device } = await device8(run);
        const size = 32;
        /** @type {Record<string, any>} */
        const made = { system: {}, video: {}, systemLevel: {}, videoLevel: {} };
        await run.call('CreateTexture system', ()=>device.CreateTexture(size, size, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made.system), [made.system]);
        await run.call('CreateTexture video', ()=>device.CreateTexture(size, size, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made.video), [made.video]);
        await run.call('GetSurfaceLevel system', ()=>made.system.texture.GetSurfaceLevel(0,
            made.systemLevel), [made.systemLevel]);
        await run.call('GetSurfaceLevel video', ()=>made.video.texture.GetSurfaceLevel(0,
            made.videoLevel), [made.videoLevel]);
        for (let frame = 0; frame < 3; frame++)
        {
            /** @type {{ pBits?: number, Pitch?: number }} */
            const rect = {};
            await run.call(`LockRect ${frame}`, ()=>made.system.texture.LockRect(0, rect, null, 0),
                [rect]);
            fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch),
                size, size * 4, 40 + frame);
            await run.call(`UnlockRect ${frame}`, ()=>made.system.texture.UnlockRect(0));
            /** @type {{ moves?: any[] }} */
            const held = {};
            await run.call(`CopyRects ${frame}`, ()=>device.CopyRects(made.systemLevel.surface,
                null, 0, made.videoLevel.surface, null, held));
            applyMoves(run, held);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const after = {};
            await run.call(`LockRect video ${frame}`,
                ()=>made.video.texture.LockRect(0, after, null, 0), [after]);
            // What the lock hands the program is the copied picture, as a
            // managed texture's own memory is on Windows after the copy.
            const source = run.on.memory.guest.snapshot(/** @type {number} */ (rect.pBits),
                size * size * 4);
            const copied = run.on.memory.guest.snapshot(/** @type {number} */ (after.pBits),
                size * size * 4);
            assert.deepEqual([...copied.slice(0, 64)], [...source.slice(0, 64)],
                `frame ${frame}: the lock after the copy reads the copied picture`);
            await run.call(`UnlockRect video ${frame}`, ()=>made.video.texture.UnlockRect(0));
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000000, 1, 0));
            await drawQuad8(run, device, `film ${frame}`, made.video.texture, 0);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const name of ['systemLevel', 'videoLevel'])
        {
            await run.call(`Release ${name}`, ()=>made[name].surface.release());
        }
        for (const name of ['system', 'video'])
        {
            await run.call(`Release ${name}`, ()=>made[name].texture.release());
        }
        await run.call('Release device', ()=>device.release());
        await run.look('end');
    });
});

test('Direct3D 9 and 8: a dynamic buffer written after its unlock draws, through every way,'
    + ' what was written, and carries only that', async()=>{
    await same(9, writtenAfterUnlock(9));
    await same(8, writtenAfterUnlock(8));
});

test('Direct3D 9: textures of every kind -- levels, a rectangle, DISCARD, cube faces,'
    + ' volumes, and a texture locked again before it is drawn -- play what the device'
    + ' drew itself', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const managed = await makeTexture(run, device, 'managed', { levels: 3, seed: 3 });
        const dynamic = await makeTexture(run, device, 'dynamic', { levels: 1, seed: 5,
            usage: D3DUSAGE.DYNAMIC, pool: D3DPOOL.DEFAULT });
        /** @type {{ texture?: any }} */
        const cube = {};
        await run.call('CreateCubeTexture', ()=>device.CreateCubeTexture(4, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, cube), [cube]);
        for (let face = 0; face < 6; face++)
        {
            /** @type {{ pBits?: number, Pitch?: number }} */
            const rect = {};
            await run.call(`LockRect cube ${face}`, ()=>cube.texture.LockCubeRect(face, 0, rect,
                null, 0), [rect]);
            fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch),
                4, 16, 40 + face);
            await run.call(`UnlockRect cube ${face}`, ()=>cube.texture.UnlockCubeRect(face, 0));
        }
        /** @type {{ texture?: any }} */
        const volume = {};
        await run.call('CreateVolumeTexture', ()=>device.CreateVolumeTexture(4, 4, 2, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, volume), [volume]);
        /** @type {{ pBits?: number, RowPitch?: number, SlicePitch?: number }} */
        const box = {};
        await run.call('LockBox', ()=>volume.texture.LockBox(0, box, null, 0), [box]);
        fillRows(run, /** @type {number} */ (box.pBits), 16, 8, 16, 60);
        await run.call('UnlockBox', ()=>volume.texture.UnlockBox(0));
        const generated = await makeTexture(run, device, 'generated', { levels: 1, seed: 65,
            usage: D3DUSAGE.AUTOGENMIPMAP });
        await run.call('SetAutoGenFilterType', ()=>generated.SetAutoGenFilterType(2));
        await run.call('GenerateMipSubLevels', ()=>generated.GenerateMipSubLevels());
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff200000 + frame, 1, 0));
            await drawQuad9(run, device, `generated ${frame}`, generated, 0.4);
            await drawQuad9(run, device, `managed ${frame}`, managed, 0);
            await drawQuad9(run, device, `dynamic ${frame}`, dynamic, 0.1);
            await drawQuad9(run, device, `cube ${frame}`, cube.texture, 0.2);
            await drawQuad9(run, device, `volume ${frame}`, volume.texture, 0.3);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
            // Between frames: a rectangle of a level, the dynamic texture with
            // DISCARD, a level locked twice before it is drawn, and a level
            // locked to read, which sends nothing.
            await fillLevel(run, managed, 'managed rect', 0, 70 + frame,
                { rect: { left: 2, top: 1, right: 6, bottom: 5 } });
            await fillLevel(run, dynamic, 'dynamic discard', 0, 80 + frame,
                { flags: D3DLOCK.DISCARD });
            await fillLevel(run, managed, 'managed[1] once', 1, 90 + frame);
            await fillLevel(run, managed, 'managed[1] twice', 1, 95 + frame);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const read = {};
            await run.call('LockRect read-only', ()=>managed.LockRect(2, read, null,
                D3DLOCK.READONLY), [read]);
            run.bytes('read-only level', /** @type {number} */ (read.pBits), 16);
            await run.call('UnlockRect read-only', ()=>managed.UnlockRect(2));
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['managed', managed],
            ['dynamic', dynamic], ['cube', cube.texture], ['volume', volume.texture],
            ['generated', generated],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: the copies between surfaces -- UpdateSurface, UpdateTexture, StretchRect,'
    + ' ColorFill, GetRenderTargetData -- play what the device drew itself and leave the'
    + ' program the same bytes', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const size = 8;
        // A system-memory texture carried into a default-pool one.
        const system = await makeTexture(run, device, 'system', { pool: D3DPOOL.SYSTEMMEM,
            levels: 2, seed: 11 });
        /** @type {{ texture?: any }} */
        const video = {};
        await run.call('CreateTexture video', ()=>device.CreateTexture(size, size, 2, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, video), [video]);
        await run.call('UpdateTexture', ()=>device.UpdateTexture(system, video.texture));
        // A system-memory surface into a level of a default-pool texture.
        /** @type {{ surface?: any }} */
        const plainSystem = {};
        await run.call('CreateOffscreenPlainSurface system', ()=>device.CreateOffscreenPlainSurface(
            size, size, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, plainSystem), [plainSystem]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect plain system', ()=>plainSystem.surface.LockRect(rect, null, 0),
            [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), size,
            size * 4, 13);
        await run.call('UnlockRect plain system', ()=>plainSystem.surface.UnlockRect());
        /** @type {{ texture?: any }} */
        const target = {};
        await run.call('CreateTexture updated', ()=>device.CreateTexture(size, size, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, target), [target]);
        /** @type {{ surface?: any }} */
        const targetLevel = {};
        await run.call('GetSurfaceLevel updated', ()=>target.texture.GetSurfaceLevel(0,
            targetLevel), [targetLevel]);
        await run.call('UpdateSurface', ()=>device.UpdateSurface(plainSystem.surface,
            { left: 1, top: 1, right: 5, bottom: 5 }, targetLevel.surface, { x: 2, y: 3 }));
        // A render-target texture, drawn into and copied about on the GPU.
        /** @type {{ texture?: any }} */
        const drawn = {};
        await run.call('CreateTexture render target', ()=>device.CreateTexture(32, 32, 1,
            D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, drawn), [drawn]);
        /** @type {{ surface?: any }} */
        const drawnLevel = {};
        await run.call('GetSurfaceLevel render target', ()=>drawn.texture.GetSurfaceLevel(0,
            drawnLevel), [drawnLevel]);
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, 0, back), [back]);
        /** @type {{ surface?: any }} */
        const plainVideo = {};
        await run.call('CreateOffscreenPlainSurface video', ()=>device.CreateOffscreenPlainSurface(
            32, 32, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, plainVideo), [plainVideo]);
        /** @type {{ surface?: any }} */
        const readBack = {};
        await run.call('CreateOffscreenPlainSurface read-back', ()=>device
            .CreateOffscreenPlainSurface(32, 32, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, readBack),
        [readBack]);
        // And a system-memory texture read back into, carried on by its texture.
        /** @type {{ texture?: any }} */
        const readTexture = {};
        await run.call('CreateTexture read-back', ()=>device.CreateTexture(32, 32, 1, 0,
            D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, readTexture), [readTexture]);
        /** @type {{ surface?: any }} */
        const readLevel = {};
        await run.call('GetSurfaceLevel read-back', ()=>readTexture.texture.GetSurfaceLevel(0,
            readLevel), [readLevel]);
        /** @type {{ texture?: any }} */
        const carried = {};
        await run.call('CreateTexture carried', ()=>device.CreateTexture(32, 32, 1,
            D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, carried), [carried]);
        /** @type {{ surface?: any }} */
        const carriedLevel = {};
        await run.call('GetSurfaceLevel carried', ()=>carried.texture.GetSurfaceLevel(0,
            carriedLevel), [carriedLevel]);
        /** @type {{ surface?: any }} */
        const front = {};
        await run.call('CreateOffscreenPlainSurface front', ()=>device.CreateOffscreenPlainSurface(
            32, 32, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, front), [front]);
        /** @type {{ swapChain?: any }} */
        const chain = {};
        await run.call('CreateAdditionalSwapChain', ()=>device.CreateAdditionalSwapChain({
            ...PARAMETERS, enableAutoDepthStencil: false, backBufferWidth: 16,
            backBufferHeight: 16, windowed: true, hDeviceWindow: 0x1234 }, chain), [chain]);
        /** @type {{ surface?: any }} */
        const chainBack = {};
        await run.call('GetBackBuffer chain', ()=>chain.swapChain.GetBackBuffer(0, 0, chainBack),
            [chainBack]);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('SetRenderTarget drawn', ()=>device.SetRenderTarget(0,
                drawnLevel.surface));
            await run.call('Clear drawn', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                0xff336699 + frame, 1, 0));
            await drawQuad9(run, device, `into drawn ${frame}`, video.texture, 0);
            await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(0, back.surface));
            await run.call('Clear back', ()=>device.Clear(0, null, D3DCLEAR.TARGET
                | D3DCLEAR.ZBUFFER, 0xff000000, 1, 0));
            await drawQuad9(run, device, `drawn ${frame}`, drawn.texture, 0.1);
            await drawQuad9(run, device, `updated ${frame}`, target.texture, 0.2);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('StretchRect back into drawn', ()=>device.StretchRect(back.surface,
                { left: 0, top: 0, right: 16, bottom: 16 }, drawnLevel.surface,
                { left: 16, top: 16, right: 32, bottom: 32 }, TEXF_POINT));
            // Scaled, which only the device that draws can do: the one that
            // records for it answers as that one will.
            await run.call('StretchRect back scaled into drawn', ()=>device.StretchRect(
                back.surface, { left: 0, top: 0, right: 32, bottom: 32 }, drawnLevel.surface,
                { left: 0, top: 0, right: 16, bottom: 16 }, TEXF_LINEAR));
            await run.call('StretchRect drawn into plain', ()=>device.StretchRect(
                drawnLevel.surface, null, plainVideo.surface, null, TEXF_POINT));
            await run.call('ColorFill plain', ()=>device.ColorFill(plainVideo.surface,
                { left: 0, top: 0, right: 4, bottom: 4 }, 0xff00ff00 + frame));
            await run.call('GetRenderTargetData', ()=>device.GetRenderTargetData(back.surface,
                readBack.surface));
            // The read-back surface copied on before anything locks it: the
            // copy is the device's, and carries the pixels the copy back put
            // there, not what the program's memory held while they travelled.
            await run.call('UpdateSurface read-back into plain', ()=>device.UpdateSurface(
                readBack.surface, { left: 0, top: 0, right: 8, bottom: 8 }, plainVideo.surface,
                { x: 8, y: 8 }));
            await run.call('GetRenderTargetData into a texture', ()=>device.GetRenderTargetData(
                back.surface, readLevel.surface));
            await run.call('UpdateTexture read-back', ()=>device.UpdateTexture(
                readTexture.texture, carried.texture));
            await run.call('StretchRect carried into plain', ()=>device.StretchRect(
                carriedLevel.surface, { left: 0, top: 0, right: 8, bottom: 8 },
                plainVideo.surface, { left: 16, top: 16, right: 24, bottom: 24 }, TEXF_POINT));
            /** @type {{ pBits?: number, Pitch?: number }} */
            const pixels = {};
            await run.call('LockRect read-back', ()=>readBack.surface.LockRect(pixels, null,
                D3DLOCK.READONLY), [pixels]);
            run.bytes('read-back pixels', /** @type {number} */ (pixels.pBits), 32 * 32 * 4);
            await run.call('UnlockRect read-back', ()=>readBack.surface.UnlockRect());
            // Read back into a texture's level and read through the texture.
            await run.call('GetRenderTargetData into a texture again', ()=>device
                .GetRenderTargetData(back.surface, readLevel.surface));
            /** @type {{ pBits?: number, Pitch?: number }} */
            const levelPixels = {};
            await run.call('LockRect read-back texture', ()=>readTexture.texture.LockRect(0,
                levelPixels, null, D3DLOCK.READONLY), [levelPixels]);
            run.bytes('read-back texture pixels', /** @type {number} */ (levelPixels.pBits),
                32 * 32 * 4);
            await run.call('UnlockRect read-back texture', ()=>readTexture.texture.UnlockRect(0));
            /** @type {{ pBits?: number, Pitch?: number }} */
            const plainBytes = {};
            await run.call('LockRect plain video', ()=>plainVideo.surface.LockRect(plainBytes,
                null, D3DLOCK.READONLY), [plainBytes]);
            run.bytes('plain video bytes', /** @type {number} */ (plainBytes.pBits), 32 * 32 * 4);
            await run.call('UnlockRect plain video', ()=>plainVideo.surface.UnlockRect());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.call('GetFrontBufferData', ()=>device.GetFrontBufferData(0, front.surface));
            /** @type {{ pBits?: number, Pitch?: number }} */
            const shown = {};
            await run.call('LockRect front', ()=>front.surface.LockRect(shown, null,
                D3DLOCK.READONLY), [shown]);
            run.bytes('front pixels', /** @type {number} */ (shown.pBits), 32 * 32 * 4);
            await run.call('UnlockRect front', ()=>front.surface.UnlockRect());
            // A swap chain of its own, drawn into and presented.
            await run.call('SetRenderTarget chain', ()=>device.SetRenderTarget(0,
                chainBack.surface));
            await run.call('BeginScene chain', ()=>device.BeginScene());
            await run.call('Clear chain', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff0000ff
                - frame, 1, 0));
            await drawQuad9(run, device, `chain ${frame}`, video.texture, 0);
            await run.call('EndScene chain', ()=>device.EndScene());
            await run.call('SetRenderTarget back again', ()=>device.SetRenderTarget(0,
                back.surface));
            await run.call('Present chain', ()=>chain.swapChain.Present(null, null, 0, null, 0));
            await run.call('idle chain', ()=>device.idle());
            await run.look(`frame ${frame}`);
            // The system texture written again, and carried again.
            await fillLevel(run, system, 'system again', 0, 20 + frame,
                { rect: { left: 0, top: 0, right: 4, bottom: 4 } });
            await run.call('UpdateTexture again', ()=>device.UpdateTexture(system, video.texture));
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([
            ['system', system], ['video', video.texture], ['plain system', plainSystem.surface],
            ['updated level', targetLevel.surface], ['updated', target.texture],
            ['drawn level', drawnLevel.surface], ['drawn', drawn.texture],
            ['back', back.surface], ['plain video', plainVideo.surface],
            ['read-back', readBack.surface], ['front', front.surface],
            ['read-back level', readLevel.surface], ['read-back texture', readTexture.texture],
            ['carried level', carriedLevel.surface], ['carried', carried.texture],
            ['chain back', chainBack.surface], ['chain', chain.swapChain],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: state, state blocks, draws from user memory, a run of the command ring,'
    + ' queries and the getters play what the device drew itself and answer the same',
async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const tex = await makeTexture(run, device, 'tex', { seed: 7 });
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('SetMaterial', ()=>device.SetMaterial({
            Diffuse: { r: 1, g: 0.5, b: 0.25, a: 1 }, Ambient: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
            Specular: { r: 0, g: 0, b: 0, a: 0 }, Emissive: { r: 0, g: 0, b: 0, a: 0 },
            Power: 0 }));
        await run.call('SetLight', ()=>device.SetLight(0, { Type: 3,
            Diffuse: { r: 1, g: 1, b: 1, a: 1 }, Specular: { r: 0, g: 0, b: 0, a: 0 },
            Ambient: { r: 0, g: 0, b: 0, a: 0 }, Position: { x: 0, y: 0, z: 0 },
            Direction: { x: 0, y: 0, z: 1 }, Range: 0, Falloff: 0, Attenuation0: 0,
            Attenuation1: 0, Attenuation2: 0, Theta: 0, Phi: 0 }));
        await run.call('LightEnable', ()=>device.LightEnable(0, 1));
        await run.call('SetTextureStageState', ()=>device.SetTextureStageState(0,
            D3DTSS.COLOROP, 4));
        await run.call('SetSamplerState', ()=>device.SetSamplerState(0, 5, 1));
        await run.call('SetViewport', ()=>device.SetViewport({ X: 2, Y: 2, Width: 28,
            Height: 28, MinZ: 0, MaxZ: 1 }));
        await run.call('SetScissorRect', ()=>device.SetScissorRect({ left: 1, top: 1, right: 30,
            bottom: 30 }));
        await run.call('SetRenderState SCISSORTESTENABLE', ()=>device.SetRenderState(174, 1));
        // A state block recorded, and one captured, each applied later.
        await run.call('BeginStateBlock', ()=>device.BeginStateBlock());
        await run.call('SetRenderState ZENABLE in block', ()=>device.SetRenderState(D3DRS.ZENABLE,
            0));
        await run.call('SetTransform in block', ()=>device.SetTransform(D3DTS.VIEW,
            identity(0.5)));
        /** @type {{ block?: any }} */
        const recordedBlock = {};
        await run.call('EndStateBlock', ()=>device.EndStateBlock(recordedBlock), [recordedBlock]);
        /** @type {{ block?: any }} */
        const captured = {};
        await run.call('CreateStateBlock', ()=>device.CreateStateBlock(SBT_ALL, captured),
            [captured]);
        /** @type {{ query?: any }} */
        const event = {};
        await run.call('CreateQuery event', ()=>device.CreateQuery(D3DQUERYTYPE.EVENT, event),
            [event]);
        /** @type {{ query?: any }} */
        const occlusion = {};
        await run.call('CreateQuery occlusion', ()=>device.CreateQuery(D3DQUERYTYPE.OCCLUSION,
            occlusion), [occlusion]);
        /** @type {{ buffer?: any }} */
        const processed = {};
        await run.call('CreateVertexBuffer processed', ()=>device.CreateVertexBuffer(
            4 * STRIDE_RHW, 0, FVF_RHW, D3DPOOL.SYSTEMMEM, processed), [processed]);
        const one = new Uint32Array(new Float32Array([1]).buffer)[0];
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff004000 + frame, 1, 0));
            await run.call('Issue occlusion BEGIN', ()=>occlusion.query.Issue(D3DISSUE.BEGIN));
            await drawQuad9(run, device, `lit ${frame}`, tex, 0);
            await run.call('Issue occlusion END', ()=>occlusion.query.Issue(D3DISSUE.END));
            await run.call('Apply recorded block', ()=>recordedBlock.block.Apply());
            await run.call('SetRenderState LIGHTING off', ()=>device.SetRenderState(
                D3DRS.LIGHTING, 0));
            await run.call('DrawPrimitiveUP', ()=>device.DrawPrimitiveUP(D3DPT.TRIANGLESTRIP, 2,
                screenQuad(16, 16, 0xff8080ff), STRIDE_RHW));
            await run.call('SetFVF rhw', ()=>device.SetFVF(FVF_RHW));
            await run.call('DrawIndexedPrimitiveUP', ()=>device.DrawIndexedPrimitiveUP(
                D3DPT.TRIANGLELIST, 0, 4, 2, new Uint8Array(new Uint16Array([0, 1, 2, 2, 1, 3])
                    .buffer), D3DFMT_INDEX.INDEX16, screenQuad(24, 8, 0xffff8040 + frame),
                STRIDE_RHW));
            // A draw from user memory leaves no stream and no indices bound.
            await run.call('SetFVF lit', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource again', ()=>device.SetStreamSource(0, vertices, 0,
                STRIDE));
            await run.call('SetIndices again', ()=>device.SetIndices(indices));
            // Two calls in one run of the ring, as the guest's routines write them.
            const records = new Uint32Array([
                commandSlot('SetViewport'), 36, 0, 1, 2, 24, 20, 0, one,
                commandSlot('LightEnable'), 16, 0, frame,
            ]);
            await run.call('commands', ()=>run.on.commands(device, new Uint8Array(records.buffer)));
            await drawQuad9(run, device, `after the ring ${frame}`, tex, 0.25);
            await run.call('Apply captured block', ()=>captured.block.Apply());
            await drawQuad9(run, device, `captured ${frame}`, tex, 0.5);
            await run.call('Capture captured block', ()=>captured.block.Capture());
            await run.call('ProcessVertices', ()=>device.ProcessVertices(0, 0, 4,
                processed.buffer, null, 0));
            /** @type {{ pBits?: number }} */
            const out = {};
            await run.call('Lock processed', ()=>processed.buffer.Lock(0, 0, out,
                D3DLOCK.READONLY), [out]);
            run.bytes('processed vertices', /** @type {number} */ (out.pBits), 4 * STRIDE_RHW);
            await run.call('Unlock processed', ()=>processed.buffer.Unlock());
            await run.call('SetFVF processed', ()=>device.SetFVF(FVF_RHW));
            await run.call('SetStreamSource processed', ()=>device.SetStreamSource(0,
                processed.buffer, 0, STRIDE_RHW));
            await run.call('DrawPrimitive processed', ()=>device.DrawPrimitive(
                D3DPT.TRIANGLESTRIP, 0, 2));
            await run.call('SetFVF back', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource back', ()=>device.SetStreamSource(0, vertices, 0,
                STRIDE));
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Issue event', ()=>event.query.Issue(D3DISSUE.END));
            /** @type {{ value?: number }} */
            const signalled = {};
            await run.call('GetData event', ()=>event.query.GetData(signalled, 4, GETDATA_FLUSH),
                [signalled]);
            /** @type {{ value?: number }} */
            const counted = {};
            // Polled until counted, as Wine's test_occlusion_query polls: a driver
            // answers S_FALSE until the GPU has counted, and so does the renderer
            // across the worker.
            await run.call('GetData occlusion', async()=>{
                let answer = await occlusion.query.GetData(counted, 4, GETDATA_FLUSH);
                while (answer === 1)
                {
                    await new Promise(resolve=>setTimeout(resolve, 1));
                    answer = await occlusion.query.GetData(counted, 4, GETDATA_FLUSH);
                }
                return answer;
            }, [counted]);
            // What the program reads back of the state it set.
            /** @type {Record<string, any>} */
            const outs = {};
            await run.call('GetRenderState', ()=>device.GetRenderState(D3DRS.ZENABLE,
                outs.state = {}), [outs.state]);
            await run.call('GetTransform', ()=>device.GetTransform(D3DTS.VIEW,
                outs.transform = {}), [outs.transform]);
            await run.call('GetViewport', ()=>device.GetViewport(outs.viewport = {}),
                [outs.viewport]);
            await run.call('GetLightEnable', ()=>device.GetLightEnable(0, outs.light = {}),
                [outs.light]);
            await run.call('GetAvailableTextureMem', ()=>device.GetAvailableTextureMem());
            await run.call('GetSurfaceLevel', ()=>tex.GetSurfaceLevel(1, outs.level = {}),
                [outs.level]);
            await run.call('GetDesc', ()=>outs.level.surface.GetDesc(outs.desc = {}),
                [outs.desc]);
            await run.call('Release level', ()=>outs.level.surface.release());
            await run.call('GetRenderTarget', ()=>device.GetRenderTarget(0, outs.target = {}),
                [outs.target]);
            await run.call('Release target', ()=>outs.target.surface.release());
            await run.call('GetDepthStencilSurface', ()=>device.GetDepthStencilSurface(
                outs.depth = {}), [outs.depth]);
            await run.call('Release depth', ()=>outs.depth.surface.release());
            await run.call('GetTexture', ()=>device.GetTexture(0, outs.texture = {}),
                [outs.texture]);
            await run.call('Release got texture', ()=>outs.texture.texture?.release());
            await run.call('TestCooperativeLevel', ()=>device.TestCooperativeLevel());
            await run.call('ValidateDevice', ()=>device.ValidateDevice(outs.passes = {}),
                [outs.passes]);
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([
            ['recorded block', recordedBlock.block], ['captured block', captured.block],
            ['event', event.query], ['occlusion', occlusion.query], ['tex', tex],
            ['processed', processed.buffer],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: a Reset with default-pool resources held is refused, and once they are'
    + ' released the device and what is made after it play what the device drew itself',
async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        /** @type {{ buffer?: any }} */
        const dynamic = {};
        await run.call('CreateVertexBuffer dynamic', ()=>device.CreateVertexBuffer(16 * STRIDE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
        const managed = await makeTexture(run, device, 'managed', { seed: 9 });
        await run.call('Reset refused', ()=>device.Reset({ ...PARAMETERS }));
        await run.call('TestCooperativeLevel', ()=>device.TestCooperativeLevel());
        await run.call('Release dynamic', ()=>dynamic.buffer.release());
        await run.call('Reset', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 48,
            backBufferHeight: 24 }));
        await run.call('CreateVertexBuffer dynamic again', ()=>device.CreateVertexBuffer(
            16 * STRIDE, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT,
            dynamic), [dynamic]);
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call('Lock dynamic', ()=>dynamic.buffer.Lock(0, 4 * STRIDE, locked,
            D3DLOCK.DISCARD), [locked]);
        writeVertices(run, /** @type {number} */ (locked.pBits), 30);
        await run.call('Unlock dynamic', ()=>dynamic.buffer.Unlock());
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff101010, 1, 0));
        await run.call('SetStreamSource managed', ()=>device.SetStreamSource(0, vertices, 0,
            STRIDE));
        await drawQuad9(run, device, 'managed', managed, 0);
        await run.call('SetStreamSource dynamic', ()=>device.SetStreamSource(0, dynamic.buffer,
            0, STRIDE));
        await drawQuad9(run, device, 'dynamic', managed, 0.5);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.call('idle', ()=>device.idle());
        await run.look('after the reset');
        for (const [name, object] of /** @type {[string, any][]} */ ([['dynamic', dynamic.buffer],
            ['managed', managed], ['vertices', vertices], ['indices', indices],
            ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: a texture locked and written again before the twin has played the draw that'
    + ' samples it, and one released and its memory written over, are drawn as they were at'
    + ' the draw', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const managed = await makeTexture(run, device, 'managed', { levels: 1, seed: 2 });
        const dynamic = await makeTexture(run, device, 'dynamic', { levels: 1, seed: 3,
            usage: D3DUSAGE.DYNAMIC, pool: D3DPOOL.DEFAULT });
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel managed', ()=>managed.GetSurfaceLevel(0, level), [level]);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff000000, 1, 0));
        for (let pass = 0; pass < 3; pass++)
        {
            await drawQuad9(run, device, `managed ${pass}`, managed, pass / 8);
            await drawQuad9(run, device, `dynamic ${pass}`, dynamic, pass / 8 + 0.5);
            // Written again at once, the draws above not yet played where
            // the twin plays late: once through the texture, once through its
            // level, and the dynamic one with DISCARD.
            if (pass === 1)
            {
                /** @type {{ pBits?: number, Pitch?: number }} */
                const rect = {};
                await run.call('LockRect level', ()=>level.surface.LockRect(rect, null, 0),
                    [rect]);
                fillRows(run, /** @type {number} */ (rect.pBits),
                    /** @type {number} */ (rect.Pitch), 8, 32, 100 + pass);
                await run.call('UnlockRect level', ()=>level.surface.UnlockRect());
            }
            else
            {
                await fillLevel(run, managed, `managed again ${pass}`, 0, 100 + pass);
            }
            await fillLevel(run, dynamic, `dynamic again ${pass}`, 0, 110 + pass,
                { flags: D3DLOCK.DISCARD });
        }
        // A texture drawn and let go of at once: the heap may hand its bytes
        // to the program, which writes them before the twin has drawn.
        const brief = await makeTexture(run, device, 'brief', { levels: 1, seed: 120 });
        /** @type {{ pBits?: number, Pitch?: number }} */
        const where = {};
        await run.call('LockRect brief', ()=>brief.LockRect(0, where, null, D3DLOCK.READONLY),
            [where]);
        await run.call('UnlockRect brief', ()=>brief.UnlockRect(0));
        await drawQuad9(run, device, 'brief', brief, 0.75);
        await run.call('SetTexture none', ()=>device.SetTexture(0, null));
        await run.call('Release brief', ()=>brief.release());
        run.on.memory.writing(/** @type {number} */ (where.pBits), 8 * 8 * 4);
        run.on.memory.ram.fill(0xcd, /** @type {number} */ (where.pBits) - RAM_BASE,
            /** @type {number} */ (where.pBits) - RAM_BASE + 8 * 8 * 4);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.call('idle', ()=>device.idle());
        await run.look('frame');
        for (const [name, object] of /** @type {[string, any][]} */ ([['level', level.surface],
            ['managed', managed], ['dynamic', dynamic], ['vertices', vertices],
            ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: a lockable back buffer and a render-target texture locked -- the pixels read'
    + ' back, written and unlocked -- play what the device drew itself and show the program'
    + ' the same pixels', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run, { lockableBackBuffer: true });
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 12 });
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, 0, back), [back]);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff445566 + frame, 1, 0));
            await drawQuad9(run, device, `frame ${frame}`, tex, 0);
            await run.call('EndScene', ()=>device.EndScene());
            /** @type {{ pBits?: number, Pitch?: number }} */
            const read = {};
            await run.call('LockRect back read-only', ()=>back.surface.LockRect(read, null,
                D3DLOCK.READONLY), [read]);
            run.bytes('back buffer as drawn', /** @type {number} */ (read.pBits), 32 * 32 * 4);
            await run.call('UnlockRect back read-only', ()=>back.surface.UnlockRect());
            /** @type {{ pBits?: number, Pitch?: number }} */
            const written = {};
            await run.call('LockRect back', ()=>back.surface.LockRect(written,
                { left: 4, top: 4, right: 12, bottom: 12 }, 0), [written]);
            fillRows(run, /** @type {number} */ (written.pBits),
                /** @type {number} */ (written.Pitch), 8, 32, 140 + frame);
            await run.call('UnlockRect back', ()=>back.surface.UnlockRect());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['back', back.surface],
            ['tex', tex], ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: a device context over a surface of every kind, drawn through and given back,'
    + ' plays what the device drew itself, and so do the objects made after it', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run, { lockableBackBuffer: true });
        const made = await makeTexture(run, device, 'before', { levels: 1, seed: 21 });
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>made.GetSurfaceLevel(0, level), [level]);
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, 0, back), [back]);
        /** @type {{ surface?: any }} */
        const video = {};
        await run.call('CreateOffscreenPlainSurface', ()=>device.CreateOffscreenPlainSurface(8, 8,
            D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, video), [video]);
        // The caller's service, asked on the program's side alone.
        let contexts = 0x100;
        let bits = 0;
        const gdi = {
            createSurfaceDc: (/** @type {{ bits: number }} */ section)=>{
                bits = section.bits;
                return ++contexts;
            },
            deleteSurfaceDc: ()=>true,
        };
        for (const [name, surface] of /** @type {[string, any][]} */ ([['video', video.surface],
            ['level', level.surface], ['back', back.surface]]))
        {
            /** @type {{ dc?: number }} */
            const held = {};
            await run.call(`GetDC ${name}`, ()=>surface.GetDC(gdi, held), [held]);
            fillRows(run, bits, 32, 4, 16, 31 + contexts);
            await run.call(`ReleaseDC ${name}`, ()=>surface.ReleaseDC(held.dc, gdi));
            // Two objects of kinds that share no method the next calls name.
            /** @type {{ query?: any }} */
            const query = {};
            await run.call(`CreateQuery ${name}`, ()=>device.CreateQuery(D3DQUERYTYPE.EVENT, query),
                [query]);
            const after = await makeTexture(run, device, `after ${name}`,
                { levels: 1, seed: contexts });
            await run.call(`Issue ${name}`, ()=>query.query.Issue(D3DISSUE.END));
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            await drawQuad9(run, device, name, after, 0);
            await drawQuad9(run, device, `${name}, before`, made, 0);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(name);
        }
    });
});

/**
 * One record of a command ring: the slot, the length, the arguments, and
 * what is copied after them.
 *
 * @param {number} slot @param {number[]} args @param {number[]} [copy]
 */
const record = (slot, args, copy = [])=>[slot, (2 + args.length + copy.length) * 4, ...args,
    ...copy];

test('seeded D3D8 rings retain vertices and refused texture writes through Rust', async()=>{
    for (let seed = 1; seed <= 8; seed++)
    {
        /** @param {ReturnType<typeof runner>} run */
        const scenario = async run=>{
            const stop = serveWhileWaiting(run.on.meanwhile);
            const pick = seeded(seed);
            const { device, vertices, indices } = await device8(run);
            const tex = await makeTexture(run, device, 'tex', { levels: 1, seed });
            const slot = D3D8_COMMANDS.commandSlot;
            for (let frame = 0; frame < 4; frame++)
            {
                const records = new Uint32Array([
                    ...record(slot('BeginScene'), []),
                    ...record(slot('SetTexture'), [0, 0x1000]),
                    ...record(slot('SetStreamSource'), [0, 0x2000, STRIDE]),
                    ...record(slot('SetIndices'), [0x3000, 0]),
                    ...record(slot('SetVertexShader'), [FVF_LIT]),
                    ...record(slot('SetRenderState'), [D3DRS.LIGHTING, pick(2)]),
                    ...record(slot('DrawIndexedPrimitive'), [4 + pick(3), 0, 4, 0, 2]),
                    ...record(slot('EndScene'), []),
                ]);
                await fillLevel(run, tex, 'tex', 0, pick(200));
                await run.call('commands', ()=>run.on.commands(device,
                    new Uint8Array(records.buffer),
                    [tex, vertices, indices]));
                await run.call('Present', ()=>device.Present(null, null, 0, null));
                await run.call('idle', ()=>device.idle());
                await run.look('frame ' + frame);
            }
            for (const object of [tex, vertices, indices, device])
            {
                await run.call('Release', ()=>object.release());
            }
            stop();
        };
        let played = 0;
        const refuses = 1 + seed % 4;
        const audit = (n = 0)=>{ played += n; };
        const js = runner(await rig(8, 'direct'));
        const rust = runner(await rig(8, 'ring', { rustTwin: true, audit, refuses }));
        try
        {
            await scenario(js);
            await scenario(rust);
            assert.deepEqual(rust.seen, js.seen, 'seed ' + seed);
            assert.deepEqual([...rust.on.losses, ...rust.on.memory.missed], []);
            assert.deepEqual(rust.on.gpu.errors, []);
            assert.equal(played, 32);
        }
        finally
        {
            js.on.close();
            rust.on.close();
        }
    }
});

test('Direct3D 9 and 8: runs of the command ring that bind objects and draw play what the'
    + ' device drew itself', async()=>{
    const one = new Uint32Array(new Float32Array([1]).buffer)[0];
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 33 });
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        /** @type {{ block?: any }} */
        const block = {};
        await run.call('CreateStateBlock', ()=>device.CreateStateBlock(SBT_ALL, block), [block]);
        for (let frame = 0; frame < 2; frame++)
        {
            const records = new Uint32Array([
                ...record(commandSlot('BeginScene'), []),
                ...record(commandSlot('SetTexture'), [0, 0x1000]),
                ...record(commandSlot('SetStreamSource'), [0, 0x2000, 0, STRIDE]),
                ...record(commandSlot('SetIndices'), [0x3000]),
                ...record(commandSlot('SetViewport'), [0], [0, 0, 30, 30, 0, one]),
                ...record(commandSlot('DrawIndexedPrimitive'), [D3DPT.TRIANGLELIST, 0, 0, 4, 0,
                    2]),
                ...record(commandSlot('StateBlock.Apply'), [0x4000]),
                ...record(commandSlot('SetRenderState'), [D3DRS.LIGHTING, 0]),
                ...record(commandSlot('SetStreamSource'), [0, 0x2000, 0, STRIDE]),
                ...record(commandSlot('SetIndices'), [0x3000]),
                ...record(commandSlot('SetTexture'), [0, 0x1000]),
                ...record(commandSlot('DrawIndexedPrimitive'), [D3DPT.TRIANGLESTRIP, 0, 0, 4, 0,
                    2]),
                ...record(commandSlot('EndScene'), []),
            ]);
            await fillLevel(run, tex, `tex ${frame}`, 0, 34 + frame);
            await run.call('commands', ()=>run.on.commands(device, new Uint8Array(records.buffer),
                [tex, vertices, indices, block.block, vertices, indices, tex]));
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['block', block.block],
            ['tex', tex], ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 36 });
        const slot = D3D8_COMMANDS.commandSlot;
        for (let frame = 0; frame < 2; frame++)
        {
            const records = new Uint32Array([
                ...record(slot('BeginScene'), []),
                ...record(slot('SetTexture'), [0, 0x1000]),
                ...record(slot('SetStreamSource'), [0, 0x2000, STRIDE]),
                ...record(slot('SetIndices'), [0x3000, 0]),
                ...record(slot('SetVertexShader'), [FVF_LIT]),
                ...record(slot('DrawIndexedPrimitive'), [D3DPT.TRIANGLELIST, 0, 4, 0, 2]),
                ...record(slot('DrawIndexedPrimitive'), [D3DPT.TRIANGLEFAN, 0, 4, 0, 2]),
                ...record(slot('EndScene'), []),
            ]);
            await fillLevel(run, tex, `tex ${frame}`, 0, 37 + frame);
            await run.call('commands', ()=>run.on.commands(device, new Uint8Array(records.buffer),
                [tex, vertices, indices]));
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['tex', tex],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

/** What it does between two draws: a lock of each kind, and a move to a storage nobody reads: by a
 * record of the ring, as the guest's routine makes it, or by a call between two runs, as the host
 * does. Or one of those storages is given back, and another had. */
const LOCKED = /** @type {const} */ (['append', 'append', 'append', 'discard', 'plain', 'move',
    'move', 'moved here', 'moved here', 'given back']);

/**
 * A dynamic buffer written and drawn from in the ring's runs, the twin playing nothing till it
 * must.
 *
 * @param {ReturnType<typeof runner>} run @param {8 | 9} version @param {number} seed
 * @returns {Promise<number[]>}  the quads drawn in their order, by their colour (`writeVertices`)
 */
async function lockedAndMoved(run, version, seed){
    /** @type {number[]} */
    const drawn = [];
    /** What lies at each quad of each storage, by its address. @type {Map<number, number>} */
    const there = new Map();
    const roll = seeded(seed);
    const { device } = version === 8 ? await device8(run) : await device9(run);
    const slot = version === 8 ? D3D8_COMMANDS.commandSlot : commandSlot;
    const quads = 8;
    /** @type {{ buffer?: any }} */
    const out = {};
    await run.call('CreateVertexBuffer', ()=>device.CreateVertexBuffer(
        4 * quads * STRIDE, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT,
        D3DPOOL.DEFAULT, out), [out]);
    const { buffer } = out;
    await run.call('SetFVF', ()=>(version === 8 ? device.SetVertexShader(FVF_LIT)
        : device.SetFVF(FVF_LIT)));
    await run.call('SetRenderState LIGHTING',
        ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    /** Storages it is not on, the one it left first. @type {number[]} */
    const spare = [];
    /** Those a draw the twin has to make may read. @type {Set<number>} */
    const read = new Set();
    buffer.renamed = (/** @type {number} */ left)=>{
        read.add(left);
        run.on.whenRead(left, ()=>void read.delete(left));
        spare.push(left);
    };
    for (const name of ['one', 'two'])
    {
        await run.call(`AddStorage ${name}`, ()=>spare.push(buffer.AddStorage()));
    }
    let colour = 3;
    let next = 0;
    for (let frame = 0; frame < 3; frame++)
    {
        // At one go: the twin plays nothing but what something here waits for.
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call(`frame ${frame}`, ()=>{
            for (let step = 0; step < 30; step++)
            {
                let how = LOCKED[roll(LOCKED.length)];
                how = how === 'append' && next === quads || step === 0 ? 'discard' : how;
                if (how === 'given back')
                {
                    const at = spare.findIndex(one=>!read.has(one));
                    if (at >= 0 && buffer.DropStorage(spare[at]))
                    {
                        spare.splice(at, 1, buffer.AddStorage());
                    }
                    continue;
                }
                /** @type {number[]} */
                const words = [];
                let { base } = buffer;
                if (how === 'move' || how === 'moved here')
                {
                    base = /** @type {number} */ (spare.shift());
                    // As the guest's routine finds it, or the host waits.
                    for (let n = 0; n < 50 && read.has(base); n++)
                    {
                        run.on.playAll();
                    }
                    assert.ok(!read.has(base));
                    how === 'move' ? words.push(...record(slot('Buffer.Rename'),
                        [0x1000, base])) : buffer.Rename(base);
                }
                if (how !== 'move')
                {
                    const first = how === 'append' ? next : 0;
                    buffer.Lock(4 * first * STRIDE, how === 'append' ? 4 * STRIDE : 0, {},
                        { append: D3DLOCK.NOOVERWRITE, discard: D3DLOCK.DISCARD,
                            plain: 0, 'moved here': D3DLOCK.DISCARD }[how]);
                }
                // One quad appended, or the whole buffer anew.
                const all = how !== 'append';
                for (let quad = all ? 0 : next; quad < (all ? quads : next + 1); quad++)
                {
                    writeVertices(run, base + 4 * quad * STRIDE, ++colour);
                    there.set(base + 4 * quad * STRIDE, colour);
                }
                words.length === 0 && buffer.Unlock();
                const draws = all ? 1 + roll(3) : 1;
                const from = all ? 0 : next;
                next = from + draws;
                words.push(...record(slot('SetStreamSource'), [0, 0x1000,
                    ...version === 8 ? [] : [0], STRIDE]));
                for (let quad = from; quad < next; quad++)
                {
                    drawn.push(/** @type {number} */ (there.get(base + 4 * quad * STRIDE)));
                    words.push(...record(slot('DrawPrimitive'),
                        [D3DPT.TRIANGLESTRIP, 4 * quad, 2]));
                }
                run.on.commands(device, new Uint8Array(new Uint32Array(words).buffer),
                    how === 'move' ? [buffer, buffer] : [buffer]);
            }
            return 0;
        });
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look(`frame ${frame}`);
    }
    await run.call('Release buffer', ()=>buffer.release());
    await run.call('Release', ()=>device.release());
    await run.look('end');
    return drawn;
}

/**
 * What the GPU's draws read of its buffers, those submitted since this was last asked: each buffer
 * with zeros where none of them reads. What no draw reads may wait to be sent: an unlock of a
 * dynamic buffer hands nothing on, each draw says what it needs.
 *
 * @param {any} gpu
 */
function readsOf(gpu){
    let seen = 0;
    /** @type {any[]} */
    const streams = [];
    /** @type {any} */
    let [indices, pipeline] = [null, null];
    const { reset } = gpu;
    gpu.reset = ()=>{
        seen = 0;
        reset();
    };
    return (/** @type {any[]} */ buffers)=>{
        const held = new Map(buffers.map(buffer=>[buffer, new Uint8Array(buffer.bytes.length)]));
        const take = (/** @type {any} */ buffer, /** @type {number} */ from,
            /** @type {number} */ length)=>
            // Past its end a draw reads nothing of it.
            from < buffer.bytes.length && held.get(buffer)?.set(
                buffer.bytes.subarray(from, from + length), from);
        const vertex = (/** @type {number} */ number, /** @type {number} */ instance)=>
            pipeline?.descriptor.vertex.buffers?.forEach((/** @type {any} */ layout,
                /** @type {number} */ slot)=>{
                const stream = streams[slot];
                layout && stream && take(stream.buffer, (stream.offset ?? 0)
                    + (layout.stepMode === 'instance' ? instance : number) * layout.arrayStride,
                layout.arrayStride);
            });
        for (; seen < gpu.calls.length; seen++)
        {
            const call = gpu.calls[seen];
            switch (call.op)
            {
                case 'setPipeline':
                    pipeline = call.pipeline;
                    break;
                case 'setVertexBuffer':
                    streams[call.slot] = call;
                    break;
                case 'setIndexBuffer':
                    indices = call;
                    break;
                case 'draw':
                {
                    const [count, instances = 1, first = 0, instance = 0] = call.args;
                    for (let k = 0; k < count * instances; k++)
                    {
                        vertex(first + k % count, instance + Math.floor(k / count));
                    }
                    break;
                }
                case 'drawIndexed':
                {
                    const [count, instances = 1, first = 0, base = 0, instance = 0] = call.args;
                    const size = indices.format === 'uint32' ? 4 : 2;
                    const { bytes } = indices.buffer;
                    const view = new DataView(bytes.buffer, bytes.byteOffset);
                    for (let k = 0; k < count; k++)
                    {
                        const at = (indices.offset ?? 0) + (first + k) * size;
                        if (at + size > bytes.length)
                        {
                            continue;
                        }
                        take(indices.buffer, at, size);
                        for (let of = 0; of < instances; of++)
                        {
                            vertex(base + (size === 4 ? view.getUint32(at, true)
                                : view.getUint16(at, true)), instance + of);
                        }
                    }
                }
            }
        }
        return [...held].map(([buffer, bytes])=>({ buffer, bytes }));
    };
}

/**
 * The quads the GPU draws, by the colour of the vertices it has as the draw is submitted: what it
 * draws from, whoever brought it there, and no more of a device than that.
 *
 * @param {any} gpu @returns {number[]}  filled as it goes, a quad drawn on from counted once
 */
function quadsOf(gpu){
    /** @type {number[]} */
    const quads = [];
    let seen = 0;
    /** @type {any} */
    let [vertices, indices] = [null, null];
    /** @param {number} vertex */
    const corner = vertex=>{
        const { bytes } = vertices.buffer;
        const word = new DataView(bytes.buffer, bytes.byteOffset).getUint32(
            (vertices.offset ?? 0) + vertex * STRIDE + 12, true);
        const quad = Math.floor((word - 0xff102030 >>> 0) / 0x010203);
        quads.at(-1) === quad || quads.push(quad);
    };
    const { reset } = gpu;
    gpu.reset = ()=>{
        seen = 0;
        reset();
    };
    const submit = gpu.queue.submit.bind(gpu.queue);
    gpu.queue.submit = (/** @type {any} */ buffers)=>{
        const answer = submit(buffers);
        for (; seen < gpu.calls.length; seen++)
        {
            const call = gpu.calls[seen];
            vertices = call.op === 'setVertexBuffer' && call.slot === 0 ? call : vertices;
            indices = call.op === 'setIndexBuffer' ? call : indices;
            const [count, , first = 0, from = 0] = call.args ?? [];
            for (let k = 0; k < count && call.op === 'draw'; k++)
            {
                corner(first + k);
            }
            for (let k = 0; k < count && call.op === 'drawIndexed'; k++)
            {
                const { bytes } = indices.buffer;
                const wide = indices.format === 'uint32';
                const view = new DataView(bytes.buffer, bytes.byteOffset + (indices.offset ?? 0));
                corner(from + (wide ? view.getUint32((first + k) * 4, true)
                    : view.getUint16((first + k) * 2, true)));
            }
        }
        return answer;
    };
    return quads;
}

for (const version of /** @type {const} */ ([8, 9]))
{
    for (const seed of [1, 2, 3, 4, 5, 6])
    {
        test(`Direct3D ${version}: a dynamic buffer locked with DISCARD, with NOOVERWRITE, with`
            + ' neither, and moved by the ring and by the host between the draws of its runs is'
            + ` drawn by the core in Rust as the program had it at each, seed ${seed}`, async()=>{
            for (const way of WAYS)
            {
                const run = runner(await rig(version, way, { rustTwin: true, reuse: true }));
                try
                {
                    const quads = quadsOf(run.on.gpu);
                    const drawn = await lockedAndMoved(run, version, seed);
                    const once = drawn.filter((quad, at)=>quad !== drawn[at - 1]);
                    assert.deepEqual([...run.on.losses, ...run.on.gpu.errors], []);
                    assert.deepEqual(quads, once, way);
                }
                finally
                {
                    run.on.close();
                }
            }
        });
    }
}

test('Direct3D 9: the filters StretchRect takes in the guest are those the device takes', async()=>{
    const { d3d, close } = await rig(9, 'held');
    try
    {
        /** @type {{ device?: any }} */
        const made = {};
        assert.equal(d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
        const targets = [{}, {}].map((/** @type {{ surface?: any }} */ out)=>{
            assert.equal(made.device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, false, out),
                D3D_OK);
            return out.surface;
        });
        const [{ ranges }] = COMMANDS.StretchRect.within ?? [];
        // D3DTEXF_NONE to D3DTEXF_CONVOLUTIONMONO, and what is none.
        for (const filter of [0, 1, 2, 3, 6, 7, 8, 0xbadf])
        {
            assert.equal(ranges.some(([from, to])=>filter >= from && filter <= to),
                made.device.StretchRect(targets[0], null, targets[1], null, filter) === D3D_OK,
                `filter ${filter}`);
        }
    }
    finally
    {
        close();
    }
});

test('Direct3D 9: a picture put into a target texture by UpdateSurface is what is stretched out of'
    + ' it, each time anew', async()=>{
    await same(9, async run=>{
        const { device } = await device9(run);
        /** @type {{ surface?: any }} */
        const system = {};
        await run.call('CreateOffscreenPlainSurface', ()=>device.CreateOffscreenPlainSurface(16, 16,
            D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, system), [system]);
        const level = async(/** @type {number} */ usage)=>{
            /** @type {{ texture?: any }} */
            const texture = {};
            await run.call('CreateTexture', ()=>device.CreateTexture(16, 16, 1, usage,
                D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, texture), [texture]);
            /** @type {{ surface?: any }} */
            const out = {};
            await run.call('GetSurfaceLevel', ()=>texture.texture.GetSurfaceLevel(0, out), [out]);
            return out.surface;
        };
        const sampled = await level(0);
        const from = await level(D3DUSAGE.RENDERTARGET);
        const into = await level(D3DUSAGE.RENDERTARGET);
        /** @type {{ surface?: any }} */
        const apart = {};
        await run.call('CreateOffscreenPlainSurface', ()=>device.CreateOffscreenPlainSurface(16, 16,
            D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, apart), [apart]);
        for (const [step, [source, rect]] of [[sampled, null], [from, null], [from, null],
            [apart.surface, null], [from, null], [from, null],
            [sampled, { left: 0, top: 0, right: 8, bottom: 8 }], [from, { left: 0, top: 0, right: 8,
                bottom: 8 }]].entries())
        {
            /** @type {{ pBits?: number, Pitch?: number }} */
            const written = {};
            await run.call('LockRect', ()=>system.surface.LockRect(written, null, 0), [written]);
            fillRows(run, /** @type {number} */ (written.pBits), /** @type {number} */ (
                written.Pitch), 16, 64, 50 + step);
            await run.call('UnlockRect', ()=>system.surface.UnlockRect());
            await run.call('UpdateSurface', ()=>device.UpdateSurface(system.surface, null, source,
                null));
            // By the call, and as the guest records it.
            await run.call('StretchRect', ()=>(step % 2 === 0 || rect || source !== from
                ? device.StretchRect(source, rect, into, null, 0)
                : run.on.commands(device, new Uint8Array(new Uint32Array(record(
                    commandSlot('StretchRect'), [0x1000, 0, 0x2000, 0, 0],
                    [0, 0, 0, 0, 0, 0, 0, 0])).buffer), [source, into])));
            await run.call('GetRenderTargetData', ()=>device.GetRenderTargetData(into,
                system.surface));
            /** @type {{ pBits?: number }} */
            const read = {};
            await run.call('LockRect', ()=>system.surface.LockRect(read, null, D3DLOCK.READONLY),
                [read]);
            run.bytes(`step ${step}`, /** @type {number} */ (read.pBits), 16 * 16 * 4);
            await run.call('UnlockRect', ()=>system.surface.UnlockRect());
            // A part of it, looked at by nobody.
            await run.call('StretchRect part', ()=>device.StretchRect(source,
                { left: 0, top: 0, right: 8, bottom: 8 }, into,
                { left: 8, top: 8, right: 16, bottom: 16 }, 0));
        }
        await run.look('end');
    });
});

test('Direct3D 8: a texture written, then bound by a state block applied by its token in a run of'
    + ' the command ring and drawn, is drawn as written', async()=>{
    // The run names neither the block nor the texture it binds: what waits to
    // be sent goes ahead of the run all the same.
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 190 });
        await run.call('BeginStateBlock', ()=>device.BeginStateBlock());
        await run.call('SetTexture in block', ()=>device.SetTexture(0, tex));
        /** @type {{ handle?: number }} */
        const block = {};
        await run.call('EndStateBlock', ()=>device.EndStateBlock(block), [block]);
        await run.call('SetTexture none', ()=>device.SetTexture(0, null));
        const slot = D3D8_COMMANDS.commandSlot;
        for (let frame = 0; frame < 2; frame++)
        {
            const records = new Uint32Array([
                ...record(slot('BeginScene'), []),
                ...record(slot('SetStreamSource'), [0, 0x2000, STRIDE]),
                ...record(slot('SetIndices'), [0x3000, 0]),
                ...record(slot('SetVertexShader'), [FVF_LIT]),
                ...record(slot('ApplyStateBlock'), [Number(block.handle)]),
                ...record(slot('DrawIndexedPrimitive'), [D3DPT.TRIANGLELIST, 0, 4, 0, 2]),
                ...record(slot('EndScene'), []),
            ]);
            await fillLevel(run, tex, `tex ${frame}`, 0, 191 + frame);
            await run.call('commands', ()=>run.on.commands(device, new Uint8Array(records.buffer),
                [vertices, indices]));
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
            await run.call('SetTexture none again', ()=>device.SetTexture(0, null));
        }
        await run.call('DeleteStateBlock', ()=>device.DeleteStateBlock(block.handle));
        for (const [name, object] of /** @type {[string, any][]} */ ([['tex', tex],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: a texture locked and written again before the twin has played the draw that'
    + ' samples it is drawn as it was at the draw', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        void vertices;
        void indices;
        const managed = await makeTexture(run, device, 'managed', { levels: 1, seed: 40 });
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff000000, 1, 0));
        for (let pass = 0; pass < 3; pass++)
        {
            await drawQuad8(run, device, `managed ${pass}`, managed, pass / 8);
            await fillLevel(run, managed, `managed again ${pass}`, 0, 41 + pass);
        }
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look('frame');
        await run.call('Release managed', ()=>managed.release());
        await run.call('Release device', ()=>device.release());
        await run.look('end');
    });
});

/** @param {number} type @param {number} index @param {number} [writeMask] */
const dst = (type, index, writeMask = 0xf)=>(0x80000000 | ((type & 7) << 28)
    | ((type & 0x18) << 8) | (writeMask << 16) | index) >>> 0;
/** @param {number} type @param {number} index @param {number} [swizzle] */
const src = (type, index, swizzle = 0xe4)=>(0x80000000 | ((type & 7) << 28)
    | ((type & 0x18) << 8) | (swizzle << 16) | index) >>> 0;
/** @param {number} opcode @param {number} length */
const op = (opcode, length)=>((length << 24) | opcode) >>> 0;
/** @param {number} usage @param {number} register */
const dclInput = (usage, register)=>[
    op(OPCODE.DCL, 2), (0x80000000 | usage) >>> 0, dst(REGISTER.INPUT, register),
];

/** vs_2_0: the position through c0..c3, the colour scaled by c5, the coordinates as they come. */
const VERTEX_SHADER = [
    versionToken(SHADER_KIND.VERTEX, 2, 0),
    ...dclInput(D3DDECLUSAGE.POSITION, 0),
    ...dclInput(D3DDECLUSAGE.COLOR, 1),
    ...dclInput(D3DDECLUSAGE.TEXCOORD, 2),
    op(OPCODE.M4x4, 3), dst(REGISTER.RASTOUT, 0), src(REGISTER.INPUT, 0), src(REGISTER.CONST, 0),
    op(OPCODE.MUL, 3), dst(REGISTER.ATTROUT, 0), src(REGISTER.INPUT, 1), src(REGISTER.CONST, 5),
    op(OPCODE.MOV, 2), dst(REGISTER.TEXCRDOUT, 0), src(REGISTER.INPUT, 2),
    END_TOKEN,
];

/** ps_2_0: a sample times the colour, offset by c2. */
const PIXEL_SHADER = [
    versionToken(SHADER_KIND.PIXEL, 2, 0),
    op(OPCODE.DCL, 2), (2 << 27) >>> 0, dst(REGISTER.SAMPLER, 0),
    op(OPCODE.DCL, 2), 0x80000000, dst(REGISTER.TEXTURE, 0),
    op(OPCODE.DCL, 2), 0x80000000, dst(REGISTER.INPUT, 0),
    op(OPCODE.TEX, 3), dst(REGISTER.TEMP, 0), src(REGISTER.TEXTURE, 0), src(REGISTER.SAMPLER, 0),
    op(OPCODE.MAD, 4), dst(REGISTER.COLOROUT, 0), src(REGISTER.TEMP, 0), src(REGISTER.INPUT, 0),
    src(REGISTER.CONST, 2),
    END_TOKEN,
];

test('Direct3D 9: shaders over a declaration of two streams, their constants set between the'
    + ' draws, play what the device drew itself', async()=>{
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        /** @type {{ buffer?: any }} */
        const coordinates = {};
        await run.call('CreateVertexBuffer coordinates', ()=>device.CreateVertexBuffer(32, 0, 0,
            D3DPOOL.MANAGED, coordinates), [coordinates]);
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call('Lock coordinates', ()=>coordinates.buffer.Lock(0, 0, locked, 0),
            [locked]);
        new Float32Array(run.on.memory.ram.buffer, byteAt(run, /** @type {number} */ (locked.pBits), 32),
            8).set([0, 0, 1, 0, 0, 1, 1, 1]);
        await run.call('Unlock coordinates', ()=>coordinates.buffer.Unlock());
        /** @type {{ declaration?: any }} */
        const declaration = {};
        await run.call('CreateVertexDeclaration', ()=>device.CreateVertexDeclaration([
            { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
                Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
            { Stream: 0, Offset: 12, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
                Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
            { Stream: 1, Offset: 0, Type: D3DDECLTYPE.FLOAT2, Method: 0,
                Usage: D3DDECLUSAGE.TEXCOORD, UsageIndex: 0 },
        ], declaration), [declaration]);
        /** @type {{ shader?: any }} */
        const vertexShader = {};
        await run.call('CreateVertexShader', ()=>device.CreateVertexShader(VERTEX_SHADER,
            vertexShader), [vertexShader]);
        /** @type {{ shader?: any }} */
        const pixelShader = {};
        await run.call('CreatePixelShader', ()=>device.CreatePixelShader(PIXEL_SHADER,
            pixelShader), [pixelShader]);
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 160 });
        await run.call('SetVertexDeclaration', ()=>device.SetVertexDeclaration(
            declaration.declaration));
        await run.call('SetVertexShader', ()=>device.SetVertexShader(vertexShader.shader));
        await run.call('SetPixelShader', ()=>device.SetPixelShader(pixelShader.shader));
        await run.call('SetStreamSource 0', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetStreamSource 1', ()=>device.SetStreamSource(1, coordinates.buffer, 0,
            8));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('SetTexture', ()=>device.SetTexture(0, tex));
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000000 + frame, 1, 0));
            for (let draw = 0; draw < 3; draw++)
            {
                await run.call(`SetVertexShaderConstantF ${draw}`, ()=>device
                    .SetVertexShaderConstantF(0, identity(draw / 4 - frame / 8), 4));
                await run.call(`SetVertexShaderConstantF colour ${draw}`, ()=>device
                    .SetVertexShaderConstantF(5, new Float32Array([1, 0.5, draw / 2, 1]), 1));
                await run.call(`SetPixelShaderConstantF ${draw}`, ()=>device
                    .SetPixelShaderConstantF(2, new Float32Array([0.1 * draw, 0, 0, 0]), 1));
                await run.call(`DrawIndexedPrimitive ${draw}`, ()=>device.DrawIndexedPrimitive(
                    D3DPT.TRIANGLELIST, 0, 0, 4, 0, 2));
            }
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([
            ['coordinates', coordinates.buffer], ['declaration', declaration.declaration],
            ['vertex shader', vertexShader.shader], ['pixel shader', pixelShader.shader],
            ['tex', tex], ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    }, WAYS, { vertexShaderVersion: { major: 2, minor: 0 },
        pixelShaderVersion: { major: 2, minor: 0 } });
});

test('Direct3D 9: a level locked through the texture and unlocked through its surface is drawn'
    + ' as written', async()=>{
    await same(9, run=>keptFrame(run, async({ device, tex })=>{
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>tex.GetSurfaceLevel(0, level), [level]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect texture', ()=>tex.LockRect(0, rect, null, 0), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), 8,
            32, 170);
        await run.call('UnlockRect surface', ()=>level.surface.UnlockRect());
        await drawQuad9(run, device, 'tex', tex, 0);
        await run.call('Release level', ()=>level.surface.release());
    }));
});

test('Direct3D 9: a level, a cube face and a volume locked through their own object and'
    + ' unlocked through the texture are drawn as written',
async()=>{
    await same(9, run=>keptFrame(run, async({ device, tex })=>{
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>tex.GetSurfaceLevel(0, level), [level]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect surface', ()=>level.surface.LockRect(rect, null, 0), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), 8,
            32, 171);
        await run.call('UnlockRect texture', ()=>tex.UnlockRect(0));
        await drawQuad9(run, device, 'tex', tex, 0);
        await run.call('Release level', ()=>level.surface.release());
        /** @type {{ texture?: any }} */
        const cube = {};
        await run.call('CreateCubeTexture', ()=>device.CreateCubeTexture(4, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, cube), [cube]);
        /** @type {{ surface?: any }} */
        const face = {};
        await run.call('GetCubeMapSurface', ()=>cube.texture.GetCubeMapSurface(FACE_NEGATIVE_X,
            0, face), [face]);
        await run.call('LockRect face', ()=>face.surface.LockRect(rect, null, 0), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), 4,
            16, 172);
        await run.call('UnlockCubeRect', ()=>cube.texture.UnlockCubeRect(FACE_NEGATIVE_X, 0));
        await drawQuad9(run, device, 'cube', cube.texture, 0.25);
        /** @type {{ texture?: any }} */
        const volume = {};
        await run.call('CreateVolumeTexture', ()=>device.CreateVolumeTexture(4, 4, 2, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, volume), [volume]);
        /** @type {{ volume?: any }} */
        const slice = {};
        await run.call('GetVolumeLevel', ()=>volume.texture.GetVolumeLevel(0, slice), [slice]);
        /** @type {{ pBits?: number }} */
        const box = {};
        await run.call('LockBox volume', ()=>slice.volume.LockBox(box, null, 0), [box]);
        fillRows(run, /** @type {number} */ (box.pBits), 16, 8, 16, 173);
        await run.call('UnlockBox texture', ()=>volume.texture.UnlockBox(0));
        await drawQuad9(run, device, 'volume', volume.texture, 0.5);
        await run.call('SetTexture none', ()=>device.SetTexture(0, null));
        for (const [name, object] of /** @type {[string, any][]} */ ([['face', face.surface],
            ['cube', cube.texture], ['slice', slice.volume], ['volume', volume.texture]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
    }));
});

// --- outside the contract: bytes written through a pointer after its unlock ---

/**
 * A frame of the static quad that samples `drawn`, with `between` run after
 * the setup and before the draws -- where a scenario writes through a pointer
 * it kept.
 *
 * @param {ReturnType<typeof runner>} run
 * @param {(parts: { device: any, vertices: any, indices: any, tex: any,
 *     texBits: number, indexBits: number, vertexBits: number }) => Promise<void>} between
 */
async function keptFrame(run, between){
    const { device, vertices, indices } = await device9(run);
    const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 150 });
    /** @type {{ pBits?: number, Pitch?: number }} */
    const where = {};
    await run.call('LockRect where', ()=>tex.LockRect(0, where, null, D3DLOCK.READONLY), [where]);
    await run.call('UnlockRect where', ()=>tex.UnlockRect(0));
    /** @type {{ pBits?: number }} */
    const indexWhere = {};
    await run.call('Lock indices where', ()=>indices.Lock(0, 0, indexWhere, D3DLOCK.READONLY),
        [indexWhere]);
    await run.call('Unlock indices where', ()=>indices.Unlock());
    /** @type {{ pBits?: number }} */
    const vertexWhere = {};
    await run.call('Lock vertices where', ()=>vertices.Lock(0, 0, vertexWhere, D3DLOCK.READONLY),
        [vertexWhere]);
    await run.call('Unlock vertices where', ()=>vertices.Unlock());
    await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
    await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
    await run.call('SetIndices', ()=>device.SetIndices(indices));
    await run.call('BeginScene', ()=>device.BeginScene());
    await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
        0xff000000, 1, 0));
    await between({ device, vertices, indices, tex,
        texBits: /** @type {number} */ (where.pBits),
        indexBits: /** @type {number} */ (indexWhere.pBits),
        vertexBits: /** @type {number} */ (vertexWhere.pBits) });
    await run.call('EndScene', ()=>device.EndScene());
    await run.call('Present', ()=>device.Present());
    await run.call('idle', ()=>device.idle());
    await run.look('frame');
    for (const [name, object] of /** @type {[string, any][]} */ ([['tex', tex],
        ['vertices', vertices], ['indices', indices], ['device', device]]))
    {
        await run.call(`Release ${name}`, ()=>object.release());
    }
}

test('outside the contract: a texture written after its unlock, before the draw that first'
    + ' samples it, is drawn as written', async()=>{
    await same(9, run=>keptFrame(run, async({ device, tex, texBits })=>{
        await fillLevel(run, tex, 'tex again', 0, 151);
        fillRows(run, texBits, 32, 8, 32, 152);
        await drawQuad9(run, device, 'tex', tex, 0);
    }));
});

test('outside the contract: a texture written after its unlock and after a call that reads no'
    + ' texture of its own, before the draw that first samples it, is drawn as written',
async()=>{
    await same(9, run=>keptFrame(run, async({ device, tex, texBits })=>{
        await fillLevel(run, tex, 'tex again', 0, 153);
        await run.call('Clear again', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff000001, 1,
            0));
        fillRows(run, texBits, 32, 8, 32, 154);
        await drawQuad9(run, device, 'tex', tex, 0);
    }));
});

test('outside the contract: a vertex buffer written after its unlock is drawn as it was at the'
    + ' unlock', async()=>{
    await same(9, run=>keptFrame(run, async({ device, vertices, tex, vertexBits })=>{
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call('Lock vertices', ()=>vertices.Lock(0, 0, locked, 0), [locked]);
        writeVertices(run, /** @type {number} */ (locked.pBits), 155);
        await run.call('Unlock vertices', ()=>vertices.Unlock());
        writeVertices(run, vertexBits, 156);
        await drawQuad9(run, device, 'list', tex, 0);
    }));
});

test('outside the contract: an index buffer written after its unlock, drawn as a strip the'
    + ' renderer reads out of guest memory at the draw, is drawn as written',
async()=>{
    await same(9, run=>keptFrame(run, async({ device, indices, tex, indexBits })=>{
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call('Lock indices', ()=>indices.Lock(0, 0, locked, 0), [locked]);
        new Uint16Array(run.on.memory.ram.buffer, byteAt(run, /** @type {number} */ (locked.pBits), 8),
            4).set([0, 1, 2, 3]);
        await run.call('Unlock indices', ()=>indices.Unlock());
        new Uint16Array(run.on.memory.ram.buffer, byteAt(run, indexBits, 8), 4).set([3, 2, 1, 0]);
        await run.call('SetTexture', ()=>device.SetTexture(0, tex));
        await run.call('DrawIndexedPrimitive strip', ()=>device.DrawIndexedPrimitive(
            D3DPT.TRIANGLESTRIP, 0, 0, 4, 0, 2));
    }));
});

// --- Direct3D 8 ---

/**
 * A Direct3D 8 device, with a static vertex and index buffer of one quad.
 *
 * @param {ReturnType<typeof runner>} run @param {object} [parameters]
 */
async function device8(run, parameters = {}){
    /** @type {{ device?: any }} */
    const out = {};
    await run.call('CreateDevice', ()=>run.on.d3d.CreateDevice({ ...PARAMETERS, ...parameters },
        out), [out]);
    const device = out.device;
    /** @type {{ buffer?: any }} */
    const vertices = {};
    /** @type {{ buffer?: any }} */
    const indices = {};
    await run.call('CreateVertexBuffer', ()=>device.CreateVertexBuffer(4 * STRIDE, 0, FVF_LIT,
        D3DPOOL.MANAGED, vertices), [vertices]);
    await run.call('CreateIndexBuffer', ()=>device.CreateIndexBuffer(12, 0, D3DFMT_INDEX.INDEX16,
        D3DPOOL.MANAGED, indices), [indices]);
    /** @type {{ pBits?: number }} */
    const locked = {};
    await run.call('Lock vertices', ()=>vertices.buffer.Lock(0, 0, locked, 0), [locked]);
    writeVertices(run, /** @type {number} */ (locked.pBits), 2);
    await run.call('Unlock vertices', ()=>vertices.buffer.Unlock());
    await run.call('Lock indices', ()=>indices.buffer.Lock(0, 0, locked, 0), [locked]);
    new Uint16Array(run.on.memory.ram.buffer, byteAt(run, /** @type {number} */ (locked.pBits), 12), 6)
        .set([0, 1, 2, 2, 1, 3]);
    await run.call('Unlock indices', ()=>indices.buffer.Unlock());
    await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
    await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices.buffer, STRIDE));
    await run.call('SetIndices', ()=>device.SetIndices(indices.buffer, 0));
    return { device, vertices: vertices.buffer, indices: indices.buffer };
}

/**
 * @param {ReturnType<typeof runner>} run @param {any} device @param {string} label
 * @param {any} texture @param {number} shift
 */
async function drawQuad8(run, device, label, texture, shift){
    await run.call(`SetTexture ${label}`, ()=>device.SetTexture(0, texture));
    await run.call(`SetTransform ${label}`, ()=>device.SetTransform(D3DTS.WORLD, identity(shift)));
    await run.call(`DrawIndexedPrimitive ${label}`, ()=>device.DrawIndexedPrimitive(
        D3DPT.TRIANGLELIST, 0, 4, 0, 2));
}

// --- the program's memory read where it lies, never copied on the played side ---

/**
 * The owner's rule (07.12): program data reaches the GPU with one copy, the upload.
 * The twin reads the run's memory in place (`in-place.js`) and the batches carry
 * where the bytes lie, so nothing of guest memory is copied on either side
 * however much the program unlocked and drew.
 */
test('the played Direct3D 9 root reads what was unlocked only through the run\'s memory:'
    + ' nothing of guest memory is copied on either side', async()=>{
    for (const way of ['held', 'ring'])
    {
        const run = runner(await rig(9, way));
        try
        {
            const { device, vertices, indices } = await device9(run);
            /** @type {{ buffer?: any }} */
            const large = {};
            await run.call('CreateVertexBuffer large', ()=>device.CreateVertexBuffer(256 << 10, 0,
                FVF_LIT, D3DPOOL.MANAGED, large), [large]);
            /** @type {{ pBits?: number }} */
            const locked = {};
            await run.call('Lock large', ()=>large.buffer.Lock(0, 0, locked, 0), [locked]);
            writeVertices(run, /** @type {number} */ (locked.pBits), 7);
            await run.call('Unlock large', ()=>large.buffer.Unlock());
            const tex = await makeTexture(run, device, 'tex', { size: 128, levels: 1, seed: 9 });
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            await run.call('BeginScene', ()=>device.BeginScene());
            for (const [label, buffer] of /** @type {[string, any][]} */ ([['small', vertices],
                ['large', large.buffer]]))
            {
                await run.call(`SetStreamSource ${label}`, ()=>device.SetStreamSource(0, buffer, 0,
                    STRIDE));
                await drawQuad9(run, device, label, tex, 0);
            }
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.look('frame');
            // The batches carry where the bytes lie (the wire has no way to carry them).
            const lent = /** @type {Record<string, number>} */ (run.on.lent());
            assert.ok((lent.unlocked ?? 0) >= 256 << 10, `${way}: what was unlocked was lent`);
            for (const object of [tex, large.buffer, vertices, indices, device])
            {
                await run.call('Release', ()=>object.release());
            }
        }
        finally
        {
            run.on.close();
        }
    }
});

test('a range that cannot be lent is read before the call that reads it returns: the'
    + ' program\'s next write over it is not what the played side draws', async()=>{
    await same(9, async run=>{
        const { device, indices } = await device9(run);
        // The memory layer can hold no page from here on, so nothing is lent.
        if (run.on.memory.holds)
        {
            /** @type {any} */ (run.on.memory.holds).hold = ()=>null;
        }
        // The played side plays while the program's thread waits, as its own thread would.
        const stop = serveWhileWaiting(run.on.meanwhile);
        try
        {
            const tex = await makeTexture(run, device, 'refused', { levels: 1, seed: 4 });
            /** @type {{ buffer?: any }} */
            const made = {};
            await run.call('CreateVertexBuffer refused', ()=>device.CreateVertexBuffer(4 * STRIDE,
                0, FVF_LIT, D3DPOOL.MANAGED, made), [made]);
            /** @type {{ pBits?: number }} */
            const locked = {};
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, made.buffer, 0,
                STRIDE));
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000010, 1, 0));
            for (const seed of [3, 9])
            {
                await run.call(`Lock ${seed}`, ()=>made.buffer.Lock(0, 0, locked, 0), [locked]);
                writeVertices(run, /** @type {number} */ (locked.pBits), seed);
                await run.call(`Unlock ${seed}`, ()=>made.buffer.Unlock());
                await drawQuad9(run, device, `${seed}`, tex, seed);
            }
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.call('idle', ()=>device.idle());
            await run.look('frame');
            assert.deepEqual(run.on.losses, [], `${run.on.way}: nothing lost`);
        }
        finally
        {
            stop();
        }
    }, ['held', 'ring']);
});

test('Direct3D 8: buffers and textures locked every way, drawn, play what the device drew'
    + ' itself', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ buffer?: any }} */
        const dynamic = {};
        await run.call('CreateVertexBuffer dynamic', ()=>device.CreateVertexBuffer(64 * STRIDE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
        const managed = await makeTexture(run, device, 'managed', { levels: 2, seed: 4 });
        const dynamicTexture = await makeTexture(run, device, 'dynamic texture', { levels: 1,
            seed: 6, usage: D3DUSAGE.DYNAMIC, pool: D3DPOOL.DEFAULT });
        for (let frame = 0; frame < 3; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000020 + frame, 1, 0));
            await run.call('SetStreamSource static', ()=>device.SetStreamSource(0, vertices,
                STRIDE));
            await drawQuad8(run, device, `managed ${frame}`, managed, 0);
            await drawQuad8(run, device, `dynamic texture ${frame}`, dynamicTexture, 0.2);
            await run.call('SetStreamSource dynamic', ()=>device.SetStreamSource(0,
                dynamic.buffer, STRIDE));
            for (let quad = 0; quad < 3; quad++)
            {
                const flags = quad === 0 ? D3DLOCK.DISCARD : quad === 2 ? 0 : D3DLOCK.NOOVERWRITE;
                /** @type {{ pBits?: number }} */
                const locked = {};
                await run.call(`Lock dynamic ${frame}/${quad}`, ()=>dynamic.buffer.Lock(
                    quad * 4 * STRIDE, 4 * STRIDE, locked, flags), [locked]);
                writeVertices(run, /** @type {number} */ (locked.pBits), 5 * frame + quad + 3);
                await run.call(`Unlock dynamic ${frame}/${quad}`, ()=>dynamic.buffer.Unlock());
                await run.call(`SetIndices base ${frame}/${quad}`, ()=>device.SetIndices(indices,
                    quad * 4));
                await run.call(`DrawIndexedPrimitive dynamic ${frame}/${quad}`,
                    ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 4, 0, 2));
            }
            await run.call('DrawPrimitiveUP', ()=>device.DrawPrimitiveUP(D3DPT.TRIANGLESTRIP, 2,
                screenQuad(8, 8, 0xff40ff40), STRIDE_RHW));
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
            await fillLevel(run, managed, 'managed rect', 0, 50 + frame,
                { rect: { left: 1, top: 2, right: 7, bottom: 6 } });
            await fillLevel(run, dynamicTexture, 'dynamic discard', 0, 60 + frame,
                { flags: D3DLOCK.DISCARD });
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['dynamic', dynamic.buffer],
            ['managed', managed], ['dynamic texture', dynamicTexture], ['vertices', vertices],
            ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: CopyRects, UpdateTexture and GetFrontBuffer, the moves made by the caller,'
    + ' play what the device drew itself and leave the program the same bytes', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        void vertices;
        void indices;
        const system = await makeTexture(run, device, 'system', { pool: D3DPOOL.SYSTEMMEM,
            levels: 2, seed: 21 });
        /** @type {{ texture?: any }} */
        const video = {};
        await run.call('CreateTexture video', ()=>device.CreateTexture(8, 8, 2, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, video), [video]);
        /** @type {{ moves?: any[] }} */
        let held = {};
        await run.call('UpdateTexture', ()=>device.UpdateTexture(system, video.texture, held));
        applyMoves(run, held);
        /** @type {{ surface?: any }} */
        const image = {};
        await run.call('CreateImageSurface', ()=>device.CreateImageSurface(8, 8, D3DFMT.A8R8G8B8,
            image), [image]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect image', ()=>image.surface.LockRect(rect, null, 0), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), 8,
            32, 23);
        await run.call('UnlockRect image', ()=>image.surface.UnlockRect());
        /** @type {{ texture?: any }} */
        const managed = {};
        await run.call('CreateTexture managed', ()=>device.CreateTexture(8, 8, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, managed), [managed]);
        /** @type {{ surface?: any }} */
        const managedLevel = {};
        await run.call('GetSurfaceLevel managed', ()=>managed.texture.GetSurfaceLevel(0,
            managedLevel), [managedLevel]);
        held = {};
        await run.call('CopyRects image into managed', ()=>device.CopyRects(image.surface,
            [{ left: 0, top: 0, right: 4, bottom: 4 }], 1, managedLevel.surface, [{ x: 4, y: 4 }],
            held));
        applyMoves(run, held);
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, back), [back]);
        /** @type {{ surface?: any }} */
        const readBack = {};
        await run.call('CreateImageSurface read-back', ()=>device.CreateImageSurface(32, 32,
            D3DFMT.X8R8G8B8, readBack), [readBack]);
        /** @type {{ surface?: any }} */
        const front = {};
        await run.call('CreateImageSurface front', ()=>device.CreateImageSurface(32, 32,
            D3DFMT.A8R8G8B8, front), [front]);
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff302010 + frame, 1, 0));
            await drawQuad8(run, device, `video ${frame}`, video.texture, 0);
            await drawQuad8(run, device, `managed ${frame}`, managed.texture, 0.3);
            await run.call('EndScene', ()=>device.EndScene());
            held = {};
            await run.call('CopyRects back into read-back', ()=>device.CopyRects(back.surface,
                null, 0, readBack.surface, null, held));
            applyMoves(run, held);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const pixels = {};
            await run.call('LockRect read-back', ()=>readBack.surface.LockRect(pixels, null,
                D3DLOCK.READONLY), [pixels]);
            run.bytes('read-back pixels', /** @type {number} */ (pixels.pBits), 32 * 32 * 4);
            await run.call('UnlockRect read-back', ()=>readBack.surface.UnlockRect());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.call('GetFrontBuffer', ()=>device.GetFrontBuffer(front.surface));
            /** @type {{ pBits?: number, Pitch?: number }} */
            const shown = {};
            await run.call('LockRect front', ()=>front.surface.LockRect(shown, null,
                D3DLOCK.READONLY), [shown]);
            run.bytes('front pixels', /** @type {number} */ (shown.pBits), 32 * 32 * 4);
            await run.call('UnlockRect front', ()=>front.surface.UnlockRect());
            await run.look(`frame ${frame}`);
            await fillLevel(run, system, 'system again', 1, 30 + frame);
            held = {};
            await run.call('UpdateTexture again', ()=>device.UpdateTexture(system, video.texture,
                held));
            applyMoves(run, held);
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([['system', system],
            ['video', video.texture], ['image', image.surface],
            ['managed level', managedLevel.surface], ['managed', managed.texture],
            ['back', back.surface], ['read-back', readBack.surface], ['front', front.surface],
            ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: state blocks, a Reset and the getters play what the device drew itself and'
    + ' answer the same', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        const tex = await makeTexture(run, device, 'tex', { seed: 8 });
        await run.call('BeginStateBlock', ()=>device.BeginStateBlock());
        await run.call('SetRenderState in block', ()=>device.SetRenderState(D3DRS.ZENABLE, 0));
        /** @type {{ handle?: number }} */
        const block = {};
        await run.call('EndStateBlock', ()=>device.EndStateBlock(block), [block]);
        /** @type {{ handle?: number }} */
        const all = {};
        await run.call('CreateStateBlock', ()=>device.CreateStateBlock(SBT_ALL, all), [all]);
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff0a0b0c, 1, 0));
        await run.call('ApplyStateBlock', ()=>device.ApplyStateBlock(block.handle));
        await drawQuad8(run, device, 'with the block', tex, 0);
        await run.call('ApplyStateBlock all', ()=>device.ApplyStateBlock(all.handle));
        await drawQuad8(run, device, 'with all', tex, 0.4);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        /** @type {Record<string, any>} */
        const outs = {};
        await run.call('GetRenderState', ()=>device.GetRenderState(D3DRS.ZENABLE,
            outs.state = {}), [outs.state]);
        await run.call('GetViewport', ()=>device.GetViewport(outs.viewport = {}),
            [outs.viewport]);
        await run.call('GetAvailableTextureMem', ()=>device.GetAvailableTextureMem());
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(outs.target = {}),
            [outs.target]);
        await run.call('Release target', ()=>outs.target.surface.release());
        await run.look('frame');
        await run.call('DeleteStateBlock', ()=>device.DeleteStateBlock(block.handle));
        await run.call('DeleteStateBlock all', ()=>device.DeleteStateBlock(all.handle));
        await run.call('Reset', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 16,
            backBufferHeight: 16 }));
        await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices, 0));
        await run.call('BeginScene again', ()=>device.BeginScene());
        await run.call('Clear again', ()=>device.Clear(0, null, D3DCLEAR.TARGET
            | D3DCLEAR.ZBUFFER, 0xff0c0b0a, 1, 0));
        await drawQuad8(run, device, 'after the reset', tex, 0);
        await run.call('EndScene again', ()=>device.EndScene());
        await run.call('Present again', ()=>device.Present(null, null, 0, null));
        await run.call('idle again', ()=>device.idle());
        await run.look('after the reset');
        for (const [name, object] of /** @type {[string, any][]} */ ([['tex', tex],
            ['vertices', vertices], ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

/** D3DVSD_STREAM(index). */
const vsdStream = (/** @type {number} */ index)=>(0x20000000 | index) >>> 0;
/** D3DVSD_REG(register, type). */
const vsdRegister = (/** @type {number} */ register, /** @type {number} */ type)=>
    (0x40000000 | (type << 16) | register) >>> 0;

/** Position and colour from stream zero, c4 loaded by the declaration. */
const DECLARATION_8 = [
    vsdStream(0), vsdRegister(0, 2), vsdRegister(5, 4),
    0x82000004, 0x3f000000, 0x3f000000, 0x3f000000, 0x3f800000,
    0xffffffff,
];

/** vs_1_1: m4x4 oPos, v0, c0; mul oD0, v5, c4. */
const SHADER_8 = [
    0xfffe0101,
    0x00000014, 0xc00f0000, 0x90e40000, 0xa0e40000,
    0x00000005, 0xd00f0000, 0x90e40005, 0xa0e40004,
    0x0000ffff,
];

test('Direct3D 8: a vertex shader by its handle, its constants set between the draws, plays'
    + ' what the device drew itself', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ handle?: number }} */
        const shader = {};
        await run.call('CreateVertexShader', ()=>device.CreateVertexShader(DECLARATION_8,
            SHADER_8, shader), [shader]);
        await run.call('SetVertexShader handle', ()=>device.SetVertexShader(shader.handle));
        await run.call('SetTextureStageState COLOROP', ()=>device.SetTextureStageState(0,
            D3DTSS.COLOROP, 3));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, STRIDE));
        for (let frame = 0; frame < 2; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
                0xff000000 + frame, 1, 0));
            for (let draw = 0; draw < 2; draw++)
            {
                await run.call(`SetVertexShaderConstant ${draw}`, ()=>device
                    .SetVertexShaderConstant(0, identity(draw / 4 + frame / 8), 4));
                await run.call(`DrawIndexedPrimitive ${draw}`, ()=>device.DrawIndexedPrimitive(
                    D3DPT.TRIANGLELIST, 0, 4, 0, 2));
            }
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
            await run.look(`frame ${frame}`);
        }
        await run.call('SetVertexShader fixed', ()=>device.SetVertexShader(FVF_LIT));
        await run.call('DeleteVertexShader', ()=>device.DeleteVertexShader(shader.handle));
        for (const [name, object] of /** @type {[string, any][]} */ ([['vertices', vertices],
            ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: a texture unlocked, then bound by a state block\'s Apply and drawn, is drawn as'
    + ' written', async()=>{
    // The bytes wait for the first draw that samples the texture; Apply binds
    // it without naming it, and the draw after must still find them sent.
    await same(9, run=>keptFrame(run, async({ device, tex })=>{
        const other = await makeTexture(run, device, 'other', { levels: 1, seed: 160 });
        await run.call('BeginStateBlock', ()=>device.BeginStateBlock());
        await run.call('SetTexture other in block', ()=>device.SetTexture(0, other));
        /** @type {{ block?: any }} */
        const recorded = {};
        await run.call('EndStateBlock', ()=>device.EndStateBlock(recorded), [recorded]);
        await drawQuad9(run, device, 'tex', tex, 0);
        await fillLevel(run, other, 'other again', 0, 161);
        await run.call('Clear again', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff000002, 1,
            0));
        await run.call('Apply', ()=>recorded.block.Apply());
        await run.call('DrawIndexedPrimitive other', ()=>device.DrawIndexedPrimitive(
            D3DPT.TRIANGLELIST, 0, 0, 4, 0, 2));
        await run.call('Release block', ()=>recorded.block.release());
        await run.call('Release other', ()=>other.release());
    }));
});

test('Direct3D 9: a texture unlocked and copied from through its level is copied as written',
    async()=>{
        // A copy names the level, not the texture the bytes wait on.
        await same(9, run=>keptFrame(run, async({ device, tex })=>{
            const source = await makeTexture(run, device, 'source', { levels: 1, seed: 170,
                pool: D3DPOOL.SYSTEMMEM });
            /** @type {{ surface?: any }} */
            const level = {};
            await run.call('GetSurfaceLevel source', ()=>source.GetSurfaceLevel(0, level),
                [level]);
            await fillLevel(run, source, 'source again', 0, 171);
            await run.call('Clear again', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff000003,
                1, 0));
            /** @type {{ surface?: any }} */
            const into = {};
            await run.call('GetSurfaceLevel tex', ()=>tex.GetSurfaceLevel(0, into), [into]);
            await run.call('UpdateSurface', ()=>device.UpdateSurface(level.surface, null,
                into.surface, null));
            await drawQuad9(run, device, 'tex', tex, 0);
            await run.call('Release into', ()=>into.surface.release());
            await run.call('Release level', ()=>level.surface.release());
            await run.call('Release source', ()=>source.release());
        }));
    });

test('outside the contract: a texture written after its unlock and after a draw that does not'
    + ' sample it, before the draw that does, is drawn as written', async()=>{
    await same(9, run=>keptFrame(run, async({ device, tex, texBits })=>{
        await fillLevel(run, tex, 'tex again', 0, 180);
        await run.call('SetTexture none', ()=>device.SetTexture(0, null));
        await run.call('DrawIndexedPrimitive untextured', ()=>device.DrawIndexedPrimitive(
            D3DPT.TRIANGLELIST, 0, 0, 4, 0, 2));
        fillRows(run, texBits, 32, 8, 32, 181);
        await drawQuad9(run, device, 'tex', tex, 0);
    }));
});

test('outside the contract: a level written after its surface\'s unlock and after a call that'
    + ' reads no texture, before the draw that samples it, is drawn as written', async()=>{
    // Unlocked through its own surface, the level's bytes are the texture's
    // all the same, and wait for the draw as the texture's do.
    await same(9, run=>keptFrame(run, async({ device, tex, texBits })=>{
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>tex.GetSurfaceLevel(0, level), [level]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect level', ()=>level.surface.LockRect(rect, null, 0), [rect]);
        fillRows(run, texBits, 32, 8, 32, 190);
        await run.call('UnlockRect level', ()=>level.surface.UnlockRect());
        await run.call('Clear again', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff000004, 1,
            0));
        fillRows(run, texBits, 32, 8, 32, 191);
        await drawQuad9(run, device, 'tex', tex, 0);
        await run.call('Release level', ()=>level.surface.release());
    }));
});

test('Direct3D 8: a Reset across a large change of size, with default-pool resources bound,'
    + ' released and held, answers the same on both sides', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ buffer?: any }} */
        const dynamic = {};
        await run.call('CreateVertexBuffer default', ()=>device.CreateVertexBuffer(4 * STRIDE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
        /** @type {{ texture?: any }} */
        const target = {};
        await run.call('CreateTexture target', ()=>device.CreateTexture(16, 16, 1,
            D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, target), [target]);
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>target.texture.GetSurfaceLevel(0, level), [level]);
        await run.call('SetStreamSource default', ()=>device.SetStreamSource(0, dynamic.buffer,
            STRIDE));
        await run.call('SetTexture target', ()=>device.SetTexture(0, target.texture));
        /** @type {Record<string, any>} */
        const implicit = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, implicit.back = {}),
            [implicit.back]);
        await run.call('GetDepthStencilSurface', ()=>device.GetDepthStencilSurface(
            implicit.depth = {}), [implicit.depth]);
        // Held: refused alike.
        await run.call('Reset held', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 640,
            backBufferHeight: 480 }));
        await run.call('TestCooperativeLevel held', ()=>device.TestCooperativeLevel());
        await run.call('Release back', ()=>implicit.back.surface.release());
        await run.call('Release depth', ()=>implicit.depth.surface.release());
        await run.call('Release level', ()=>level.surface.release());
        await run.call('Release target', ()=>target.texture.release());
        await run.call('Release default', ()=>dynamic.buffer.release());
        // Released but still bound.
        await run.call('Reset bound', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 1600,
            backBufferHeight: 1200 }));
        await run.call('TestCooperativeLevel bound', ()=>device.TestCooperativeLevel());
        await run.call('SetStreamSource managed', ()=>device.SetStreamSource(0, vertices, STRIDE));
        await run.call('SetTexture none', ()=>device.SetTexture(0, null));
        await run.call('Reset unbound', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 1600,
            backBufferHeight: 1200 }));
        await run.call('TestCooperativeLevel', ()=>device.TestCooperativeLevel());
        await run.call('SetIndices', ()=>device.SetIndices(indices, 0));
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff0a0b0c, 1, 0));
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look('after the reset');
        for (const [name, object] of /** @type {[string, any][]} */ ([['vertices', vertices],
            ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: a Reset after render targets, a state block and surfaces of its own were made,'
    + ' bound and released answers the same on both sides', async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ texture?: any }} */
        const target = {};
        await run.call('CreateTexture target', ()=>device.CreateTexture(16, 16, 1,
            D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, target), [target]);
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>target.texture.GetSurfaceLevel(0, level), [level]);
        /** @type {{ surface?: any }} */
        const depth = {};
        await run.call('CreateDepthStencilSurface', ()=>device.CreateDepthStencilSurface(16, 16,
            D3DFMT.D24S8, depth), [depth]);
        /** @type {{ surface?: any }} */
        const lone = {};
        await run.call('CreateRenderTarget', ()=>device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8,
            0, lone), [lone]);
        /** @type {Record<string, any>} */
        const old = {};
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(old.target = {}),
            [old.target]);
        await run.call('GetDepthStencilSurface', ()=>device.GetDepthStencilSurface(
            old.depth = {}), [old.depth]);
        await run.call('SetRenderTarget level', ()=>device.SetRenderTarget(level.surface,
            depth.surface));
        await run.call('SetTexture target', ()=>device.SetTexture(1, target.texture));
        /** @type {{ handle?: number }} */
        const all = {};
        await run.call('CreateStateBlock', ()=>device.CreateStateBlock(SBT_ALL, all), [all]);
        await run.call('Clear target', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff203040,
            1, 0));
        await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(old.target.surface,
            old.depth.surface));
        await run.call('SetTexture none', ()=>device.SetTexture(1, null));
        await run.call('Release old target', ()=>old.target.surface.release());
        await run.call('Release old depth', ()=>old.depth.surface.release());
        await run.call('Reset with a state block', ()=>device.Reset({ ...PARAMETERS,
            backBufferWidth: 1280, backBufferHeight: 1024 }));
        await run.call('DeleteStateBlock', ()=>device.DeleteStateBlock(all.handle));
        await run.call('Reset without', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 1280,
            backBufferHeight: 1024 }));
        for (const [name, object] of /** @type {[string, any][]} */ ([['level', level.surface],
            ['target', target.texture], ['depth', depth.surface], ['lone', lone.surface]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.call('Reset released', ()=>device.Reset({ ...PARAMETERS, backBufferWidth: 1280,
            backBufferHeight: 1024 }));
        await run.call('TestCooperativeLevel', ()=>device.TestCooperativeLevel());
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER,
            0xff0a0b0c, 1, 0));
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look('after the reset');
        for (const [name, object] of /** @type {[string, any][]} */ ([['vertices', vertices],
            ['indices', indices], ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: a target copied out of again undrawn is read back once, and what it held can be'
    + ' given back before the copies are played', async()=>{
    for (const way of WAYS)
    {
        const { d3d, memory, gpu, settle, close, losses } = await rig(8, way);
        try
        {
            /** @type {{ device?: any }} */
            const made = {};
            assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
            const { device } = made;
            /** @type {{ surface?: any }} */
            const target = {};
            assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, 0, target), D3D_OK);
            /** @type {{ surface?: any }} */
            const image = {};
            assert.equal(device.CreateImageSurface(16, 16, D3DFMT.X8R8G8B8, image), D3D_OK);
            const copied = ()=>device.CopyRects(target.surface, null, 0, image.surface, null, {});
            assert.equal(copied(), D3D_OK);
            await settle();
            gpu.reset();
            // As a program reads pixel by pixel (Wine's d3d8 visual, getPixelColor).
            for (let again = 0; again < 3; again++)
            {
                assert.equal(await copied(), D3D_OK);
            }
            const { base } = target.surface;
            target.surface.release();
            device.release();
            assert.ok(memory.gone(base), `${way}: nobody waits for pixels of it`);
            await settle();
            assert.deepEqual(losses, [], way);
            assert.equal(gpu.calls.filter((/** @type {any} */ call)=>
                call.op === 'copyTextureToBuffer').length, 0, `${way}: read back again`);
        }
        finally
        {
            close();
        }
    }
});
test('Direct3D 8: a target copied into two surfaces with nothing waited on in between leaves its'
    + ' pixels in both', async()=>{
    for (const way of ['direct', ...WAYS])
    {
        const { d3d, memory, release, settle, close, losses } = await rig(8, way);
        try
        {
            /** @type {{ device?: any }} */
            const made = {};
            assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
            const { device } = made;
            /** @type {{ surface?: any }} */
            const target = {};
            assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, 0, target), D3D_OK);
            // What its memory held before is not what the GPU has in it.
            memory.writing(target.surface.base, 16 * 16 * 4);
            memory.guest.fill(target.surface.base, 0xee, 16 * 16 * 4);
            const images = [{}, {}].map((/** @type {{ surface?: any }} */ out)=>{
                assert.equal(device.CreateImageSurface(16, 16, D3DFMT.X8R8G8B8, out), D3D_OK);
                return out.surface;
            });
            // As two threads of the program would: the second before the first is answered.
            const copies = images.map(image=>{
                /** @type {{ moves?: any[] }} */
                const held = {};
                return { held, answer: device.CopyRects(target.surface, null, 0, image, null,
                    held) };
            });
            await Promise.all(copies.map(async({ held, answer })=>{
                assert.equal(await answer, D3D_OK);
                applyMoves(/** @type {any} */ ({ on: { memory } }), held);
            }));
            const read = await Promise.all(images.map(async image=>{
                /** @type {{ pBits?: number }} */
                const pixels = {};
                const locked = image.LockRect(pixels, null, D3DLOCK.READONLY);
                release();
                await settle();
                assert.equal(await locked, D3D_OK);
                return memory.guest.snapshot(/** @type {number} */ (pixels.pBits), 16 * 16 * 4);
            }));
            assert.ok(!read[0].includes(0xee), `${way}: the first holds what the GPU had`);
            assert.deepEqual(read[1], read[0], `${way}: and the second`);
            assert.deepEqual(losses, [], way);
        }
        finally
        {
            close();
        }
    }
});
test('a target locked is read back once after each call that may write it on the GPU, and not again'
    + ' until the next', async()=>{
    const QUAD = new Uint8Array(4 * STRIDE);
    const INDICES = new Uint8Array(new Uint16Array([0, 1, 2, 3]).buffer);
    const { TRIANGLESTRIP } = D3DPT;
    const clear = (/** @type {any} */ { device })=>
        device.Clear(0, null, D3DCLEAR.TARGET, 0xff102030, 1, 0);
    /**
     * The calls of each version that write a target, `on` the one locked: bound first, or
     * second, or named; and those that leave it as it is.
     *
     * @type {Record<8 | 9, { writes: Record<string, (it: any) => any>,
     *     leaves: Record<string, (it: any) => any> }>}
     */
    const calls = {
        9: {
            writes: {
                Clear: clear,
                DrawPrimitive: ({ device })=>device.DrawPrimitive(TRIANGLESTRIP, 0, 2),
                DrawIndexedPrimitive: ({ device })=>device.DrawIndexedPrimitive(TRIANGLESTRIP, 0,
                    0, 4, 0, 2),
                DrawPrimitiveUP: ({ device })=>device.DrawPrimitiveUP(TRIANGLESTRIP, 2, QUAD,
                    STRIDE),
                DrawIndexedPrimitiveUP: ({ device })=>device.DrawIndexedPrimitiveUP(TRIANGLESTRIP,
                    0, 4, 2, INDICES, D3DFMT_INDEX.INDEX16, QUAD, STRIDE),
                'Clear of a second target': async it=>{
                    await it.device.SetRenderTarget(0, it.other);
                    await it.device.SetRenderTarget(1, it.on);
                    await clear(it);
                    await it.device.SetRenderTarget(1, null);
                    return it.device.SetRenderTarget(0, it.on);
                },
                StretchRect: ({ device, on, other })=>device.StretchRect(other, null, on, null, 0),
                'StretchRect at another size': ({ device, on, other })=>device.StretchRect(other,
                    { left: 0, top: 0, right: 8, bottom: 8 }, on, null, 0),
                ColorFill: ({ device, on })=>device.ColorFill(on, null, 0xff405060),
                UpdateSurface: ({ device, on, image })=>device.UpdateSurface(image, null, on,
                    null, {}),
            },
            leaves: {
                'Clear of the depth': ({ device })=>device.Clear(0, null, D3DCLEAR.ZBUFFER, 0,
                    1, 0),
                'StretchRect out of it': ({ device, on, other })=>device.StretchRect(on, null,
                    other, null, 0),
                Present: ({ device })=>device.Present(),
            },
        },
        8: {
            writes: {
                Clear: clear,
                DrawPrimitive: ({ device })=>device.DrawPrimitive(TRIANGLESTRIP, 0, 2),
                DrawIndexedPrimitive: ({ device })=>device.DrawIndexedPrimitive(TRIANGLESTRIP, 0,
                    4, 0, 2),
                DrawPrimitiveUP: ({ device })=>device.DrawPrimitiveUP(TRIANGLESTRIP, 2, QUAD,
                    STRIDE),
                DrawIndexedPrimitiveUP: ({ device })=>device.DrawIndexedPrimitiveUP(TRIANGLESTRIP,
                    0, 4, 2, INDICES, D3DFMT_INDEX.INDEX16, QUAD, STRIDE),
                CopyRects: ({ device, on, image })=>device.CopyRects(image, null, 0, on, null, {}),
            },
            leaves: {
                'Clear of the depth': ({ device })=>device.Clear(0, null, D3DCLEAR.ZBUFFER, 0,
                    1, 0),
                Present: ({ device })=>device.Present(),
            },
        },
    };
    for (const version of /** @type {const} */ ([9, 8]))
    {
        for (const way of ['direct', ...WAYS])
        {
            const { d3d, gpu, settle, close } = await rig(version, way);
            try
            {
                /** @type {{ device?: any }} */
                const made = {};
                assert.equal(await d3d.CreateDevice({ ...PARAMETERS, backBufferCount: 2,
                    lockableBackBuffer: true, flags: D3DPRESENTFLAG.LOCKABLE_BACKBUFFER }, made),
                D3D_OK);
                const { device } = made;
                /** @param {(out: { surface?: any, buffer?: any }) => any} create */
                const of = async create=>{
                    /** @type {{ surface?: any, buffer?: any }} */
                    const out = {};
                    assert.equal(await create(out), D3D_OK);
                    return out.surface ?? out.buffer;
                };
                const format = D3DFMT.X8R8G8B8;
                const target = ()=>of(out=>device.CreateRenderTarget(32, 32, format, true, out));
                const it = { device, on: await target(), other: await target(),
                    image: await of(out=>(version === 9 ? device.CreateOffscreenPlainSurface(32,
                        32, format, D3DPOOL.SYSTEMMEM, out)
                        : device.CreateImageSurface(32, 32, format, out))) };
                const vertices = await of(out=>device.CreateVertexBuffer(4 * STRIDE, 0, FVF_LIT,
                    D3DPOOL.MANAGED, out));
                const indices = await of(out=>device.CreateIndexBuffer(8, 0,
                    D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, out));
                await (version === 9 ? device.SetFVF(FVF_LIT) : device.SetVertexShader(FVF_LIT));
                const depth = await of(out=>device.GetDepthStencilSurface(out));
                await (version === 9 ? device.SetRenderTarget(0, it.on)
                    : device.SetRenderTarget(it.on, depth));
                /** The worker plays while the program waits. @param {any} answer @param {string} [said] */
                const done = async(answer, said)=>{
                    await settle();
                    assert.equal(await answer, D3D_OK, said);
                };
                /** How many times a lock has a target read back. @param {number} flags @param {any} [surface] */
                const locked = async(flags, surface = it.on)=>{
                    await settle();
                    gpu.reset();
                    await done(surface.LockRect({}, null, flags), `Direct3D ${version}, ${way}`);
                    await done(surface.UnlockRect());
                    return gpu.calls.filter((/** @type {any} */ call)=>
                        call.op === 'copyTextureToBuffer').length;
                };
                await done(device.BeginScene());
                await locked(D3DLOCK.READONLY);
                const { writes, leaves } = calls[version];
                for (const [name, call] of [...Object.entries(leaves), ...Object.entries(writes)])
                {
                    const reads = name in writes ? 1 : 0;
                    const said = `Direct3D ${version}, ${way}: ${name}`;
                    // As each call leaves them: a draw from memory unbinds both.
                    await (version === 9 ? device.SetStreamSource(0, vertices, 0, STRIDE)
                        : device.SetStreamSource(0, vertices, STRIDE));
                    await (version === 9 ? device.SetIndices(indices)
                        : device.SetIndices(indices, 0));
                    await done(call(it), said);
                    assert.equal(await locked(D3DLOCK.READONLY), reads, `${said}, then a lock`);
                    assert.equal(await locked(0), 0, `${said}, then another`);
                    assert.equal(await locked(D3DLOCK.READONLY), 0, `${said}, after one that`
                        + ' wrote');
                }
                // Two back buffers turn at a present: another picture, which nobody drew.
                const back = await of(out=>(version === 9 ? device.GetBackBuffer(0, 0, 0, out)
                    : device.GetBackBuffer(0, 0, out)));
                for (let shown = 0; shown < 2; shown++)
                {
                    assert.equal(await locked(0, back), 1, `Direct3D ${version}, ${way}`);
                    assert.equal(await locked(0, back), 0, `Direct3D ${version}, ${way}`);
                    await done(device.Present());
                }
            }
            finally
            {
                close();
            }
        }
    }
});

test('Direct3D 8: a target locked while the pixels a copy asked for are on their way is handed out'
    + ' once they are there', async()=>{
    for (const way of ['direct', ...WAYS])
    {
        const { d3d, memory, settle, close } = await rig(8, way);
        try
        {
            /** @type {{ device?: any }} */
            const made = {};
            assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
            const { device } = made;
            /** @type {{ surface?: any }} */
            const target = {};
            assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, true, target),
                D3D_OK);
            /** @type {{ surface?: any }} */
            const image = {};
            assert.equal(device.CreateImageSurface(16, 16, D3DFMT.X8R8G8B8, image), D3D_OK);
            // What its memory held before is not what the GPU has in it.
            const { base } = target.surface;
            memory.writing(base, 16 * 16 * 4);
            memory.guest.fill(base, 0xee, 16 * 16 * 4);
            const copied = device.CopyRects(target.surface, null, 0, image.surface, null, {});
            const locked = Promise.resolve(target.surface.LockRect({}, null, D3DLOCK.READONLY))
                .then(hr=>[hr, memory.guest.snapshot(base, 1)[0]]);
            await settle();
            assert.equal(await copied, D3D_OK, way);
            assert.deepEqual(await locked, [D3D_OK, 0], way);
        }
        finally
        {
            close();
        }
    }
});

test('Direct3D 9: a NULL target locked, drawn into beside a depth buffer and as a texture\'s level,'
    + ' plays what the device drew itself, and a small target is stretched onto the screen after',
async()=>{
    // Wine's d3d9 device.c test_surface_format_null and visual.c test_null_format.
    await same(9, async run=>{
        const { device, vertices, indices } = await device9(run);
        const tex = await makeTexture(run, device, 'tex', { levels: 1, seed: 31 });
        /** @type {{ surface?: any }[]} */
        const [back, none, small, depth, level] = [{}, {}, {}, {}, {}];
        /** @type {{ texture?: any }} */
        const texture = {};
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(0, back), [back]);
        await run.call('CreateRenderTarget NULL', ()=>device.CreateRenderTarget(32, 32,
            D3DFMT.NULL, true, none), [none]);
        await run.call('CreateRenderTarget', ()=>device.CreateRenderTarget(16, 16,
            D3DFMT.A8R8G8B8, false, small), [small]);
        await run.call('CreateDepthStencilSurface', ()=>device.CreateDepthStencilSurface(32, 32,
            D3DFMT.D24S8, depth), [depth]);
        await run.call('CreateTexture NULL', ()=>device.CreateTexture(32, 32, 0,
            D3DUSAGE.RENDERTARGET, D3DFMT.NULL, D3DPOOL.DEFAULT, texture), [texture]);
        await run.call('GetSurfaceLevel', ()=>texture.texture.GetSurfaceLevel(1, level), [level]);
        /** @type {{ pBits?: number, Pitch?: number }} */
        const bits = {};
        await run.call('LockRect', ()=>none.surface.LockRect(bits, null, 0), [bits]);
        assert.ok(bits.pBits && bits.Pitch === 32 * 4);
        fillRows(run, /** @type {number} */ (bits.pBits), 128, 32, 128, 7);
        await run.call('UnlockRect', ()=>none.surface.UnlockRect());
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('BeginScene', ()=>device.BeginScene());
        for (const [name, target] of /** @type {[string, any][]} */ ([['none', none.surface],
            ['level', level.surface], ['small', small.surface], ['none', none.surface]]))
        {
            await run.call(`SetRenderTarget ${name}`, ()=>device.SetRenderTarget(0, target));
            await run.call('SetDepthStencilSurface', ()=>device.SetDepthStencilSurface(
                name === 'small' ? null : depth.surface));
            await run.call('Clear', ()=>device.Clear(0, null, name === 'small' ? D3DCLEAR.TARGET
                : D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff102030, 1, 0));
            await drawQuad9(run, device, name, tex, 0);
        }
        await run.call('EndScene', ()=>device.EndScene());
        assert.equal(await run.call('StretchRect', ()=>device.StretchRect(small.surface, null,
            back.surface, null, 1)), D3D_OK);
        assert.equal(await run.call('StretchRect of none', ()=>device.StretchRect(none.surface,
            null, back.surface, null, 1)), D3DERR_INVALIDCALL);
        await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(0, back.surface));
        await run.call('Present', ()=>device.Present());
        await run.call('idle', ()=>device.idle());
        await run.look('end');
    });
});

test('pixels on their way back to surfaces the program has let go of are written before the memory'
    + ' is given back, whatever asked for them', async()=>{
    /**
     * What asks, of which version, and how.
     *
     * @type {[string, 8 | 9, (device: any, from: any, into: any) => any][]}
     */
    const reads = [
        ['CopyRects', 8, (device, from, into)=>device.CopyRects(from, null, 0, into, null, {})],
        ['LockRect of a target', 8, (device, from)=>from.LockRect({}, null, D3DLOCK.READONLY)],
        ['GetFrontBuffer', 8, (device, from, into)=>device.GetFrontBuffer(into, {})],
        ['GetRenderTargetData', 9, (device, from, into)=>device.GetRenderTargetData(from, into)],
        ['LockRect of a target', 9, (device, from)=>from.LockRect({}, null, D3DLOCK.READONLY)],
        ['GetFrontBufferData', 9, (device, from, into)=>device.GetFrontBufferData(0, into)],
        ['GetDC of a target', 9, (device, from)=>from.GetDC({ createSurfaceDc: ()=>7 }, {})],
    ];
    for (const [name, version, read] of reads)
    {
        for (const way of WAYS)
        {
            const { d3d, memory, settle, close, losses } = await rig(version, way);
            try
            {
                /** @type {{ device?: any }} */
                const made = {};
                assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
                const { device } = made;
                /** @type {{ surface?: any }} */
                const from = {};
                /** @type {{ surface?: any }} */
                const into = {};
                const format = name.startsWith('GetFront') ? D3DFMT.A8R8G8B8 : D3DFMT.X8R8G8B8;
                assert.equal(device.CreateRenderTarget(32, 32, D3DFMT.X8R8G8B8, true, from),
                    D3D_OK);
                assert.equal(version === 8 ? device.CreateImageSurface(32, 32, format, into)
                    : device.CreateOffscreenPlainSurface(32, 32, format, D3DPOOL.SYSTEMMEM, into),
                D3D_OK);
                const bases = [from.surface.base, into.surface.base];
                const answer = read(device, from.surface, into.surface);
                assert.ok(answer === D3D_OK || answer instanceof Promise,
                    `${version} ${name}: ${answer}`);
                from.surface.release();
                into.surface.release();
                device.release();
                await settle();
                assert.equal(await answer, D3D_OK, `${version} ${name}, ${way}`);
                await settle();
                assert.ok(bases.every(memory.gone), `${version} ${name}, ${way}: given back`);
                assert.deepEqual(losses, [], `${version} ${name}, ${way}`);
            }
            finally
            {
                close();
            }
        }
    }
});

test('Direct3D 8: a target cleared between two copies out of it, with nothing waited on, leaves'
    + ' each surface the picture of its own copy, and a texture drawn after its copy that one',
async()=>{
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ surface?: any }} */
        const target = {};
        await run.call('CreateRenderTarget', ()=>device.CreateRenderTarget(16, 16,
            D3DFMT.X8R8G8B8, false, target), [target]);
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(back), [back]);
        const images = [];
        for (let index = 0; index < 3; index++)
        {
            /** @type {{ surface?: any }} */
            const image = {};
            await run.call('CreateImageSurface', ()=>device.CreateImageSurface(16, 16,
                D3DFMT.X8R8G8B8, image), [image]);
            images.push(image.surface);
        }
        /** @type {{ texture?: any }} */
        const texture = {};
        await run.call('CreateTexture', ()=>device.CreateTexture(16, 16, 1, 0, D3DFMT.X8R8G8B8,
            D3DPOOL.MANAGED, texture), [texture]);
        /** @type {{ surface?: any }} */
        const level = {};
        await run.call('GetSurfaceLevel', ()=>texture.texture.GetSurfaceLevel(0, level), [level]);
        await run.call('BeginScene', ()=>device.BeginScene());
        for (const [index, into] of [...images, level.surface].entries())
        {
            await run.call('SetRenderTarget', ()=>device.SetRenderTarget(target.surface, null));
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                0xff102030 + index * 0x202020, 1, 0));
            await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(back.surface, null));
            /** @type {{ moves?: any[] }} */
            const held = {};
            await run.call(`Copy ${index}`, ()=>device.CopyRects(target.surface, null, 0, into,
                null, held));
            applyMoves(run, held);
        }
        await run.call('SetTexture', ()=>device.SetTexture(0, texture.texture));
        await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices, 0));
        await run.call('Draw', ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 4, 0, 2));
        await run.call('EndScene', ()=>device.EndScene());
        for (const [index, image] of images.entries())
        {
            /** @type {{ pBits?: number }} */
            const pixels = {};
            await run.call(`LockRect ${index}`,
                ()=>image.LockRect(pixels, null, D3DLOCK.READONLY), [pixels]);
            run.bytes(`image ${index}`, /** @type {number} */ (pixels.pBits), 16 * 16 * 4);
            await run.call('UnlockRect', ()=>image.UnlockRect());
        }
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await run.call('idle', ()=>device.idle());
        await run.look('end');
    });
});

test('Direct3D 8: of two back buffers a copy after the flip holds what was behind, and one asked'
    + ' before it the picture presented', async()=>{
    await same(8, async run=>{
        const { device } = await device8(run, { backBufferCount: 2, lockableBackBuffer: true,
            swapEffect: D3DSWAPEFFECT.FLIP });
        /** @type {{ surface?: any }} */
        const back = {};
        await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, back), [back]);
        /** @type {any[]} */
        const images = [];
        for (let index = 0; index < 4; index++)
        {
            /** @type {{ surface?: any }} */
            const image = {};
            await run.call('CreateImageSurface', ()=>device.CreateImageSurface(32, 32,
                D3DFMT.X8R8G8B8, image), [image]);
            images.push(image.surface);
        }
        const copied = async(/** @type {number} */ index)=>{
            /** @type {{ moves?: any[] }} */
            const held = {};
            await run.call(`CopyRects ${index}`, ()=>device.CopyRects(back.surface, null, 0,
                images[index], null, held));
            applyMoves(run, held);
        };
        // Red, then blue; the copies are not waited for but by the lock that reads them.
        for (const [frame, colour] of [0xffff0000, 0xff0000ff].entries())
        {
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET, colour, 1, 0));
            await copied(frame);
            await run.call('Present', ()=>device.Present(null, null, 0, null));
        }
        await copied(2);
        await run.call('Present', ()=>device.Present(null, null, 0, null));
        await copied(3);
        const colours = [];
        for (const image of images)
        {
            /** @type {{ pBits?: number }} */
            const pixels = {};
            await run.call('LockRect', ()=>image.LockRect(pixels, null, D3DLOCK.READONLY),
                [pixels]);
            colours.push(run.on.memory.guest.u32(/** @type {number} */ (pixels.pBits)) & 0xffffff);
            await run.call('UnlockRect', ()=>image.UnlockRect());
        }
        assert.deepEqual(colours.map(colour=>colour.toString(16)),
            ['ff0000', 'ff', 'ff0000', 'ff'], run.on.way);
        await run.look('end');
    });
});

test('Direct3D 8: a read back the GPU fails leaves the target\'s memory no picture: the next copy'
    + ' asks again', async()=>{
    const { d3d, gpu, close } = await rig(8, 'direct');
    try
    {
        /** @type {{ device?: any }} */
        const made = {};
        assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
        const { device } = made;
        /** @type {{ surface?: any }} */
        const target = {};
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, 0, target), D3D_OK);
        /** @type {{ surface?: any }} */
        const image = {};
        assert.equal(device.CreateImageSurface(16, 16, D3DFMT.X8R8G8B8, image), D3D_OK);
        const copied = async()=>{
            /** @type {{ moves?: any[], readBack?: boolean }} */
            const held = {};
            await device.CopyRects(target.surface, null, 0, image.surface, null, held);
            return held.readBack;
        };
        const submit = gpu.queue.submit;
        gpu.queue.submit = ()=>{
            throw new Error('the device is gone');
        };
        await assert.rejects(copied(), /the device is gone/);
        gpu.queue.submit = submit;
        assert.equal(await copied(), true, 'asked again');
        assert.equal(await copied(), false, 'and held then');
    }
    finally
    {
        close();
    }
});

test('Direct3D 8: a surface copied into while the pixels of an earlier copy are coming ends with'
    + ' the later one', async()=>{
    await same(8, async run=>{
        const { device } = await device8(run);
        /** @type {any[]} */
        const targets = [];
        for (const colour of [0xff112233, 0xff445566])
        {
            /** @type {{ surface?: any }} */
            const target = {};
            await run.call('CreateRenderTarget', ()=>device.CreateRenderTarget(16, 16,
                D3DFMT.X8R8G8B8, false, target), [target]);
            await run.call('SetRenderTarget', ()=>device.SetRenderTarget(target.surface, null));
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET, colour, 1, 0));
            targets.push(target.surface);
        }
        /** @type {any[]} */
        const images = [];
        for (let index = 0; index < 2; index++)
        {
            /** @type {{ surface?: any }} */
            const image = {};
            await run.call('CreateImageSurface', ()=>device.CreateImageSurface(16, 16,
                D3DFMT.X8R8G8B8, image), [image]);
            images.push(image.surface);
        }
        const [first, second] = targets;
        const [written, into] = images;
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        await run.call('LockRect', ()=>written.LockRect(rect, null, 0), [rect]);
        fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (rect.Pitch), 16,
            64, 77);
        await run.call('UnlockRect', ()=>written.UnlockRect());
        const part = [{ left: 0, top: 0, right: 16, bottom: 5 }];
        // The last into the surface: from memory, whole and in part, and out of a target whose
        // pixels an earlier copy asked for, after one that asked later.
        for (const copies of /** @type {[any, typeof part | null][][]} */ ([
            [[first, null], [written, null]], [[first, null], [written, part]],
            [[first, null], [second, null], [first, part]], [[written, null], [second, part]]]))
        {
            await run.call('SetRenderTarget', ()=>device.SetRenderTarget(first, null));
            await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET, 0xff778899, 1, 0));
            for (const [from, rects] of copies)
            {
                /** @type {{ moves?: any[] }} */
                const held = {};
                await run.call('CopyRects', ()=>device.CopyRects(from, rects, rects ? 1 : 0, into,
                    rects && [{ x: 0, y: 0 }], held));
                applyMoves(run, held);
            }
            /** @type {{ pBits?: number }} */
            const pixels = {};
            await run.call('LockRect', ()=>into.LockRect(pixels, null, D3DLOCK.READONLY),
                [pixels]);
            run.bytes('into', /** @type {number} */ (pixels.pBits), 16 * 16 * 4);
            await run.call('UnlockRect', ()=>into.UnlockRect());
        }
    });
});

test('Direct3D 8: textures over memory others were in are drawn with their own bytes: updated,'
    + ' copied into, or never written, whether played at once or late', async()=>{
    /** @param {ReturnType<typeof runner>} run @param {boolean} late */
    const scenario = async(run, late)=>{
        const { device, vertices, indices } = await device8(run);
        await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices, 0));
        /** @param {number} side @param {number} levels @param {number} pool */
        const texture = async(side, levels, pool)=>{
            /** @type {{ texture?: any }} */
            const out = {};
            await run.call('CreateTexture', ()=>device.CreateTexture(side, side, levels, 0,
                D3DFMT.A8R8G8B8, pool, out), [out]);
            return out.texture;
        };
        // The later ones start at a smaller level of their source, or are never written.
        for (const [step, [side, levels, updated]] of /** @type {const} */ ([[8, 4, true],
            [2, 2, true], [4, 1, false], [4, 2, true]]).entries())
        {
            // What a texture never written holds once its memory is another's is no one's.
            if (late && !updated)
            {
                continue;
            }
            // One never written takes the block of an earlier source, which nobody read.
            const source = updated ? await texture(8, 4, D3DPOOL.SYSTEMMEM) : null;
            const into = await texture(side, levels, D3DPOOL.DEFAULT);
            for (const level of source ? [0, 1, 2, 3] : [])
            {
                /** @type {{ pBits?: number, Pitch?: number }} */
                const rect = {};
                await run.call('LockRect', ()=>source.LockRect(level, rect, null, 0), [rect]);
                fillRows(run, /** @type {number} */ (rect.pBits), /** @type {number} */ (
                    rect.Pitch), 8 >> level, (8 >> level) * 4, 40 + level + 10 * step);
                await run.call('UnlockRect', ()=>source.UnlockRect(level));
            }
            /** @type {{ moves?: any[] }} */
            const held = {};
            if (source)
            {
                await run.call('UpdateTexture', ()=>device.UpdateTexture(source, into, held));
                applyMoves(run, held);
            }
            await run.call('SetTexture', ()=>device.SetTexture(0, into));
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('Draw', ()=>device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 4, 0,
                2));
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('SetTexture none', ()=>device.SetTexture(0, null));
            await run.call('Release source', ()=>source?.release());
            await run.call('Release into', ()=>into.release());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            if (!late)
            {
                await run.call('idle', ()=>device.idle());
                await run.look(`${side}, ${levels} levels`);
            }
        }
        await run.call('idle', ()=>device.idle());
        await run.look('end');
    };
    await same(8, run=>scenario(run, false), WAYS, { reuse: true });
    // Played late the frames' own calls fall in another order: the texels are compared.
    const uploads = async(/** @type {string} */ way)=>{
        const run = runner(await rig(8, way, { reuse: true }));
        try
        {
            await scenario(run, true);
        }
        finally
        {
            run.on.close();
        }
        return run.looks.flatMap(look=>look.stream).map(line=>JSON.parse(line))
            .filter(call=>call.op === 'writeTexture').map(call=>call.bytes);
    };
    const direct = await uploads('direct');
    assert.ok(direct.length >= 8, `${direct.length} levels uploaded`);
    for (const way of WAYS)
    {
        assert.deepEqual(await uploads(way), direct, way);
    }
});

test('Direct3D 8: a small target read back every frame, drawn into only now and then, leaves'
    + ' the program the same bytes on both sides', async()=>{
    // A GPU fence as a program makes one: a render target nothing draws into
    // most frames, copied into an image surface and locked to read each frame.
    // The recording answers the copy from the target's own memory while
    // nothing has touched the target since the last read-back; the bytes have
    // to be what the renderer would have answered.
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ surface?: any }} */
        const fence = {};
        await run.call('CreateRenderTarget fence', ()=>device.CreateRenderTarget(16, 16,
            D3DFMT.X8R8G8B8, 0, fence), [fence]);
        /** @type {{ surface?: any }} */
        const image = {};
        await run.call('CreateImageSurface', ()=>device.CreateImageSurface(16, 16,
            D3DFMT.X8R8G8B8, image), [image]);
        /** @type {Record<string, any>} */
        const old = {};
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(old.target = {}),
            [old.target]);
        for (let frame = 0; frame < 5; frame++)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            // Frames 0 and 3 clear the fence, each in its own colour; the
            // rest only name it and name the back buffer again.
            await run.call('SetRenderTarget fence', ()=>device.SetRenderTarget(fence.surface,
                null));
            if (frame === 0 || frame === 3)
            {
                await run.call('Clear fence', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                    0xff102030 + frame * 0x010101, 1, 0));
            }
            await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(old.target.surface,
                null));
            await run.call('Clear back', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                0xff405060 + frame, 1, 0));
            await run.call('EndScene', ()=>device.EndScene());
            /** @type {{ moves?: any[] }} */
            const held = {};
            await run.call('CopyRects fence', ()=>device.CopyRects(fence.surface, null, 0,
                image.surface, null, held));
            applyMoves(run, held);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const pixels = {};
            await run.call('LockRect image', ()=>image.surface.LockRect(pixels, null,
                D3DLOCK.READONLY), [pixels]);
            run.bytes(`fence ${frame}`, /** @type {number} */ (pixels.pBits), 16 * 16 * 4);
            await run.call('UnlockRect image', ()=>image.surface.UnlockRect());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([
            ['old target', old.target.surface], ['image', image.surface],
            ['fence', fence.surface], ['vertices', vertices], ['indices', indices],
            ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 8: a target drawn into every frame and read back the frame after leaves the'
    + ' program the same bytes on both sides', async()=>{
    // The order a fence keeps: the copy of what the frame before drew, then
    // the frame's own drawing into it -- every copy the renderer's to answer.
    await same(8, async run=>{
        const { device, vertices, indices } = await device8(run);
        /** @type {{ surface?: any }} */
        const fence = {};
        await run.call('CreateRenderTarget fence', ()=>device.CreateRenderTarget(16, 16,
            D3DFMT.X8R8G8B8, 0, fence), [fence]);
        /** @type {{ surface?: any }} */
        const image = {};
        await run.call('CreateImageSurface', ()=>device.CreateImageSurface(16, 16,
            D3DFMT.X8R8G8B8, image), [image]);
        /** @type {Record<string, any>} */
        const old = {};
        await run.call('GetRenderTarget', ()=>device.GetRenderTarget(old.target = {}),
            [old.target]);
        for (let frame = 0; frame < 6; frame++)
        {
            /** @type {{ moves?: any[] }} */
            const held = {};
            await run.call('CopyRects fence', ()=>device.CopyRects(fence.surface, null, 0,
                image.surface, null, held));
            applyMoves(run, held);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const pixels = {};
            await run.call('LockRect image', ()=>image.surface.LockRect(pixels, null,
                D3DLOCK.READONLY), [pixels]);
            run.bytes(`fence ${frame}`, /** @type {number} */ (pixels.pBits), 16 * 16 * 4);
            await run.call('UnlockRect image', ()=>image.surface.UnlockRect());
            await run.call('BeginScene', ()=>device.BeginScene());
            await run.call('SetRenderTarget fence', ()=>device.SetRenderTarget(fence.surface,
                null));
            await run.call('Clear fence', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                0xff000000 + frame * 0x030507, 1, 0));
            await run.call('SetRenderTarget back', ()=>device.SetRenderTarget(old.target.surface,
                null));
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present(null, null, 0, null));
            await run.call('idle', ()=>device.idle());
        }
        for (const [name, object] of /** @type {[string, any][]} */ ([
            ['old target', old.target.surface], ['image', image.surface],
            ['fence', fence.surface], ['vertices', vertices], ['indices', indices],
            ['device', device]]))
        {
            await run.call(`Release ${name}`, ()=>object.release());
        }
        await run.look('end');
    });
});

test('Direct3D 9: an occlusion count the GPU has given reaches the recording unasked, and the'
    + ' program\'s first poll after it is answered with the count, not S_FALSE', async()=>{
    for (const way of /** @type {const} */ (['held', 'ring']))
    {
        const { d3d, settle, close } = await rig(9, way);
        try
        {
            /** @type {{ device?: any }} */
            const made = {};
            assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK, way);
            const device = made.device;
            /** @type {{ query?: any }} */
            const query = {};
            assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, query), D3D_OK, way);
            device.BeginScene();
            query.query.Issue(D3DISSUE.BEGIN);
            device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0);
            query.query.Issue(D3DISSUE.END);
            device.EndScene();
            await device.Present(null, null, 0, null);
            // Long enough for the twin to play the frame and the GPU to count,
            // with no poll in between: nothing has asked for the count.
            await settle();
            /** @type {{ value?: number }} */
            const out = {};
            assert.equal(await query.query.GetData(out, 4, 0), D3D_OK,
                `${way}: the first poll finds the count already sent`);
            assert.equal(typeof out.value, 'number', way);
        }
        finally
        {
            close();
        }
    }
});

test('Direct3D 8: a render target copied into an image surface answers the program at once, and'
    + ' a lock of the surface waits for the pixels and reads what the target holds', async()=>{
    const { d3d, release, close } = await rig(8, 'held');
    try
    {
        /** @type {{ device?: any }} */
        const made = {};
        assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
        const device = made.device;
        /** @type {{ surface?: any }} */
        const target = {};
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, 0, target), D3D_OK);
        /** @type {{ surface?: any }} */
        const image = {};
        assert.equal(device.CreateImageSurface(16, 16, D3DFMT.X8R8G8B8, image), D3D_OK);
        /** @type {Record<string, any>} */
        const old = {};
        device.GetRenderTarget(old.target = {});
        device.SetRenderTarget(target.surface, null);
        device.Clear(0, null, D3DCLEAR.TARGET, 0xff336699, 1, 0);
        device.SetRenderTarget(old.target.surface, null);
        /** @type {{ moves?: any[] }} */
        const held = {};
        // Nothing is played until released: a copy that waited would be a promise.
        const answer = device.CopyRects(target.surface, null, 0, image.surface, null, held);
        assert.equal(answer, D3D_OK, 'answered without waiting for the twin');
        assert.deepEqual(held.moves, [], 'the copies are made when the pixels come, not now');
        /** @type {{ pBits?: number }} */
        const pixels = {};
        assert.ok(image.surface.filling instanceof Promise, 'told to who locks it in the guest');
        const locked = image.surface.LockRect(pixels, null, D3DLOCK.READONLY);
        assert.ok(locked instanceof Promise, 'the lock waits for the copy back');
        release();
        assert.equal(await locked, D3D_OK);
        assert.equal(image.surface.filling, null);
        assert.ok(typeof pixels.pBits === 'number');
        image.surface.UnlockRect();
    }
    finally
    {
        close();
    }
});

test('Direct3D 8: a texture updated while a picture is on its way into it is given its own bytes,'
    + ' whatever other texture is updated meanwhile', async()=>{
    const { d3d, memory, release, close } = await rig(8, 'held');
    try
    {
        /** @type {any} */
        const made = {};
        assert.equal(await d3d.CreateDevice({ ...PARAMETERS }, made), D3D_OK);
        const { device } = made;
        /** @param {number} usage @param {number} pool */
        const texture = (usage, pool)=>{
            assert.equal(device.CreateTexture(16, 16, 1, usage, D3DFMT.X8R8G8B8, pool, made),
                D3D_OK);
            return made.texture;
        };
        /** @param {any} from */
        const bitsOf = from=>{
            assert.equal(from.LockRect(0, made, null, 0), D3D_OK);
            return /** @type {number} */ (made.pBits);
        };
        const [first, second] = [0x11, 0x22].map(byte=>{
            const source = texture(0, D3DPOOL.SYSTEMMEM);
            memory.guest.fill(bitsOf(source), byte, 16 * 16 * 4);
            assert.equal(source.UnlockRect(0), D3D_OK);
            return source;
        });
        // One the program can lock: what is copied into it comes back to its memory.
        const awaited = texture(D3DUSAGE.DYNAMIC, D3DPOOL.DEFAULT);
        const other = texture(D3DUSAGE.DYNAMIC, D3DPOOL.DEFAULT);
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.X8R8G8B8, 0, made), D3D_OK);
        const target = made.surface;
        assert.equal(awaited.GetSurfaceLevel(0, made), D3D_OK);
        const copied = device.CopyRects(target, null, 0, made.surface, null, {});
        assert.ok(copied instanceof Promise);
        const updated = device.UpdateTexture(first, awaited, {});
        assert.ok(updated instanceof Promise, 'after the picture');
        assert.equal(await device.UpdateTexture(second, other, {}), D3D_OK);
        release();
        assert.equal(await copied, D3D_OK);
        assert.equal(await updated, D3D_OK);
        for (const [into, byte] of /** @type {[any, number][]} */ ([[awaited, 0x11],
            [other, 0x22]]))
        {
            const bits = bitsOf(into);
            assert.deepEqual([...memory.guest.snapshot(bits, 1024)], new Array(1024).fill(byte));
            into.UnlockRect(0);
        }
    }
    finally
    {
        close();
    }
});

test('Direct3D 9 and 8: a device let go of with its textures and buffers leaves nothing on the'
    + ' GPU, made directly and played in the worker', async()=>{
    for (const [version, way] of [9, 8].flatMap(one=>['direct', 'held', 'ring']
        .map(each=>/** @type {[9 | 8, string]} */ ([one, each]))))
    {
        const on = await rig(version, way);
        /** Every texture the GPU made, in order. @type {any[]} */
        const textures = [];
        /** Every buffer the GPU made, in order. @type {any[]} */
        const buffers = [];
        const { createTexture, createBuffer } = on.gpu.device;
        on.gpu.device.createTexture = (/** @type {any} */ descriptor)=>{
            const one = createTexture(descriptor);
            textures.push(one);
            return one;
        };
        on.gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
            const one = createBuffer(descriptor);
            buffers.push(one);
            return one;
        };
        /** @param {any[]} made */
        const left = made=>made.filter(one=>!one.destroyed)
            .map(one=>String(one.descriptor?.label ?? ''));
        const run = runner(on);
        /** One device's frame of four textures, the device let go of after it or kept. @param {string} label @param {boolean} keep */
        const round = async(label, keep)=>{
            const { device, vertices, indices } = version === 9 ? await device9(run)
                : await device8(run);
            const held = [];
            for (let index = 0; index < 4; index++)
            {
                held.push(await makeTexture(run, device, `${label}.${index}`,
                    { size: 64, levels: 3 }));
            }
            if (version === 9)
            {
                await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0,
                    STRIDE));
                await run.call('SetIndices', ()=>device.SetIndices(indices));
                await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            }
            const draw = version === 9 ? drawQuad9 : drawQuad8;
            for (let frame = 0; frame < (keep ? 2 : 1); frame++)
            {
                await run.call('BeginScene', ()=>device.BeginScene());
                for (const [index, texture] of held.entries())
                {
                    await draw(run, device, `${label}.${index}`, texture, index);
                }
                await run.call('EndScene', ()=>device.EndScene());
                await run.call('Present', ()=>device.Present(null, null, 0, null));
                await run.look(`${label} frame ${frame}`);
            }
            if (keep)
            {
                return;
            }
            // Released while still bound: the device lets go of what it holds.
            for (const texture of held)
            {
                await run.call('Release texture', ()=>texture.release());
            }
            await run.call('Release vertices', ()=>vertices.release());
            await run.call('Release indices', ()=>indices.release());
            await run.call('Release device', ()=>device.release());
            await run.look(`${label} let go`);
            assert.deepEqual(left(textures), [], `${version} ${way}, ${label}: no texture left`);
        };
        for (let index = 0; index < 3; index++)
        {
            await round(`device ${index}`, false);
        }
        const before = buffers.length;
        await round('kept', true);
        // The pool of uniform blocks is the backend's, shared by every device.
        const kept = left(buffers.slice(0, before)).filter(label=>!label.startsWith('uniforms'));
        assert.deepEqual(kept, [],
            `${version} ${way}: no buffer of a device let go of, once the next drew`);
        on.close();
    }
});

/**
 * A seeded stream of numbers (mulberry32): the same programs every run.
 *
 * @param {number} seed
 */
const seeded = seed=>{
    let state = seed >>> 0;
    /** @param {number} below @returns {number} */
    return below=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return (((mixed ^ (mixed >>> 14)) >>> 0) % below);
    };
};

/**
 * A program made of a seed: buffers written through every kind of lock,
 * textures of sizes from a few bytes to past what one record of a small
 * ring holds, draws from buffers and from user memory, state set between
 * them, occlusion counts waited for, render targets read back, presents and
 * looks, in an order and with bytes the seed decides.
 *
 * @param {number} seed @param {number} steps
 * @returns {(run: ReturnType<typeof runner>) => Promise<void>}
 */
const randomProgram = (seed, steps)=>async run=>{
    const pick = seeded(seed);
    const { device, vertices, indices } = await device9(run);
    /** @type {{ buffer?: any }} */
    const dynamic = {};
    await run.call('CreateVertexBuffer dynamic', ()=>device.CreateVertexBuffer(16 * STRIDE,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, dynamic), [dynamic]);
    /** @type {{ query?: any }} */
    const occlusion = {};
    await run.call('CreateQuery occlusion', ()=>device.CreateQuery(D3DQUERYTYPE.OCCLUSION,
        occlusion), [occlusion]);
    /** @type {{ surface?: any }} */
    const back = {};
    await run.call('GetBackBuffer', ()=>device.GetBackBuffer(0, 0, 0, back), [back]);
    /** @type {{ surface?: any }} */
    const readBack = {};
    await run.call('CreateOffscreenPlainSurface read-back', ()=>device.CreateOffscreenPlainSurface(
        32, 32, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, readBack), [readBack]);
    await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
    await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
    await run.call('SetIndices', ()=>device.SetIndices(indices));
    /** @type {any[]} */
    const textures = [await makeTexture(run, device, 'first', { seed })];
    let inScene = false;
    let frame = 0;
    const scene = async()=>{
        if (!inScene)
        {
            await run.call('BeginScene', ()=>device.BeginScene());
            inScene = true;
        }
    };
    const unscene = async()=>{
        if (inScene)
        {
            await run.call('EndScene', ()=>device.EndScene());
            inScene = false;
        }
    };
    for (let step = 0; step < steps; step++)
    {
        const label = `${step}`;
        switch (pick(9))
        {
            case 0:
            {
                // A texture of 4 to 256 texels a side: the largest is 256 KiB a level.
                const size = 4 << pick(7);
                textures.push(await makeTexture(run, device, `t${label}`,
                    { size, levels: 1 + pick(2), seed: pick(200) }));
                break;
            }
            case 1:
            {
                await scene();
                await drawQuad9(run, device, label, textures[pick(textures.length)],
                    pick(8) / 8);
                break;
            }
            case 2:
            {
                // Written through the lock a dynamic buffer's draws take.
                const flags = [D3DLOCK.DISCARD, D3DLOCK.NOOVERWRITE, 0][pick(3)];
                const first = pick(4) * 4;
                /** @type {{ pBits?: number }} */
                const locked = {};
                await run.call(`Lock dynamic ${label}`, ()=>dynamic.buffer.Lock(first * STRIDE,
                    4 * STRIDE, locked, flags), [locked]);
                writeVertices(run, /** @type {number} */ (locked.pBits), pick(64));
                await run.call(`Unlock dynamic ${label}`, ()=>dynamic.buffer.Unlock());
                await scene();
                await run.call(`SetStreamSource dynamic ${label}`, ()=>device.SetStreamSource(0,
                    dynamic.buffer, 0, STRIDE));
                await run.call(`DrawPrimitive dynamic ${label}`, ()=>device.DrawPrimitive(
                    D3DPT.TRIANGLESTRIP, first, 2));
                await run.call(`SetStreamSource back ${label}`, ()=>device.SetStreamSource(0,
                    vertices, 0, STRIDE));
                break;
            }
            case 3:
            {
                await scene();
                await run.call(`SetFVF rhw ${label}`, ()=>device.SetFVF(FVF_RHW));
                await run.call(`DrawPrimitiveUP ${label}`, ()=>device.DrawPrimitiveUP(
                    D3DPT.TRIANGLESTRIP, 2, screenQuad(1 + pick(32), 1 + pick(32),
                        0xff000000 | pick(0xffffff)), STRIDE_RHW));
                await run.call(`SetFVF lit ${label}`, ()=>device.SetFVF(FVF_LIT));
                break;
            }
            case 4:
            {
                const [state, values] = /** @type {[number, number[]]} */ ([
                    [D3DRS.ZENABLE, [0, 1]], [D3DRS.ALPHABLENDENABLE, [0, 1]],
                    [D3DRS.TEXTUREFACTOR, [pick(0x7fffffff), 0xffffffff]],
                    [D3DRS.CULLMODE, [1, 2, 3]]][pick(4)]);
                await run.call(`SetRenderState ${state} ${label}`, ()=>device.SetRenderState(state,
                    values[pick(values.length)]));
                break;
            }
            case 5:
            {
                // A count the program waits for, polled as Wine's test polls it.
                await scene();
                await run.call(`Issue BEGIN ${label}`, ()=>occlusion.query.Issue(D3DISSUE.BEGIN));
                await drawQuad9(run, device, `counted ${label}`, textures[0], 0);
                await run.call(`Issue END ${label}`, ()=>occlusion.query.Issue(D3DISSUE.END));
                /** @type {{ value?: number }} */
                const counted = {};
                await run.call(`GetData ${label}`, async()=>{
                    let answer = await occlusion.query.GetData(counted, 4, GETDATA_FLUSH);
                    while (answer === 1)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 1));
                        answer = await occlusion.query.GetData(counted, 4, GETDATA_FLUSH);
                    }
                    return answer;
                }, [counted]);
                break;
            }
            case 6:
            {
                // The back buffer's pixels, read back for the program to look at.
                await unscene();
                await run.call(`GetRenderTargetData ${label}`, ()=>device.GetRenderTargetData(
                    back.surface, readBack.surface));
                /** @type {{ pBits?: number, Pitch?: number }} */
                const read = {};
                await run.call(`LockRect read-back ${label}`, ()=>readBack.surface.LockRect(read,
                    null, D3DLOCK.READONLY), [read]);
                run.bytes(`read back ${label}`, /** @type {number} */ (read.pBits), 32 * 32 * 4);
                await run.call(`UnlockRect read-back ${label}`, ()=>readBack.surface.UnlockRect());
                break;
            }
            case 7:
            {
                await unscene();
                await run.call(`Clear ${label}`, ()=>device.Clear(0, null,
                    D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000 | pick(0xffffff), 1, 0));
                break;
            }
            default:
            {
                await unscene();
                await run.call(`Present ${label}`, ()=>device.Present());
                if (pick(2) === 0)
                {
                    await run.call(`idle ${label}`, ()=>device.idle());
                    await run.look(`frame ${frame++}`);
                }
                break;
            }
        }
    }
    await unscene();
    await run.call('Present last', ()=>device.Present());
    await run.call('idle', ()=>device.idle());
    await run.look('last');
    for (const [index, texture] of textures.entries())
    {
        await run.call(`Release texture ${index}`, ()=>texture.release());
    }
    for (const [name, object] of /** @type {[string, any][]} */ ([['dynamic', dynamic.buffer],
        ['occlusion', occlusion.query], ['back', back.surface], ['read-back', readBack.surface],
        ['vertices', vertices], ['indices', indices], ['device', device]]))
    {
        await run.call(`Release ${name}`, ()=>object.release());
    }
    await run.look('end');
};

/**
 * A program made of a seed whose textures and vertex buffers come and go over
 * many pages of guest memory, each made at an address none had before: each
 * drawn from batches after it was written, a texture written again only in a
 * rectangle long after its first unlock - the rest of it the twin's from
 * then - and calls that read none of them between, each a batch of its own
 * where every call is played as it is made. What the twin's mirror lets go of
 * between batches (`createMirror`) is what nothing it holds lies on: a page it
 * let go of too soon draws zeros here.
 *
 * @param {8 | 9} version @param {number} seed @param {number} steps
 * @returns {(run: ReturnType<typeof runner>) => Promise<void>}
 */
const comingAndGoing = (version, seed, steps)=>async run=>{
    const pick = seeded(seed);
    const { device } = version === 9 ? await device9(run) : await device8(run);
    const draw = version === 9 ? drawQuad9 : drawQuad8;
    if (version === 9)
    {
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetRenderState LIGHTING', ()=>device.SetRenderState(D3DRS.LIGHTING, 0));
    }
    /** @param {any} buffer */
    const stream = buffer=>(version === 9 ? device.SetStreamSource(0, buffer, 0, STRIDE)
        : device.SetStreamSource(0, buffer, STRIDE));
    /** `touched`: how many presents came before it was written last.
     * @type {{ texture: any, size: number, touched: number }[]} */
    const textures = [{ texture: await makeTexture(run, device, 'first', { size: 32, seed }),
        size: 32, touched: 0 }];
    let presents = 0;
    /** A texture let be for two presents goes up by itself where it is played (`sendQuiet`): the
     * device that draws itself is asked for it then. @param {string} label */
    const present = async label=>{
        await run.call(`Present ${label}`, ()=>device.Present(null, null, 0, null));
        presents++;
        for (const { texture } of textures.filter(({ touched })=>presents - touched === 3
            && run.on.early && run.on.way === 'direct'))
        {
            texture.PreLoad();
        }
    };
    /** @type {{ buffer: any, first: number }[]} */
    const buffers = [];
    /** @type {{ buffer?: any }} */
    const bound = {};
    let made = 0;
    for (let step = 0; step < steps; step++)
    {
        const label = `${step}`;
        switch (pick(7))
        {
            case 0:
            {
                // 4 KiB to 64 KiB a level.
                const size = 32 << pick(4);
                textures.push({ texture: await makeTexture(run, device, `t${label}`,
                    { size, levels: 1 + pick(2), seed: pick(200) }), size,
                touched: presents });
                break;
            }
            case 1:
            {
                // 16 KiB to 96 KiB, a quad somewhere in it.
                const length = (1 + pick(6)) * 16384 - (16384 % STRIDE);
                /** @type {{ buffer?: any }} */
                const out = {};
                await run.call(`CreateVertexBuffer ${label}`, ()=>device.CreateVertexBuffer(length,
                    0, FVF_LIT, D3DPOOL.MANAGED, out), [out]);
                const first = pick(Math.floor(length / STRIDE) - 4);
                /** @type {{ pBits?: number }} */
                const locked = {};
                await run.call(`Lock ${label}`, ()=>out.buffer.Lock(0, 0, locked, 0), [locked]);
                writeVertices(run, /** @type {number} */ (locked.pBits) + first * STRIDE,
                    made++ % 60);
                await run.call(`Unlock ${label}`, ()=>out.buffer.Unlock());
                buffers.push({ buffer: out.buffer, first });
                break;
            }
            case 2:
            {
                const named = textures[pick(textures.length)];
                const { texture } = named;
                // A draw hands over what it names, one that draws nothing too.
                named.touched = NaN;
                await run.call(`BeginScene ${label}`, ()=>device.BeginScene());
                if (buffers.length > 0 && pick(2) === 0)
                {
                    const { buffer, first } = buffers[pick(buffers.length)];
                    bound.buffer = buffer;
                    await run.call(`SetStreamSource ${label}`, ()=>stream(buffer));
                    await run.call(`SetTexture ${label}`, ()=>device.SetTexture(0, texture));
                    await run.call(`DrawPrimitive ${label}`, ()=>device.DrawPrimitive(
                        D3DPT.TRIANGLESTRIP, first, 2));
                }
                else
                {
                    await draw(run, device, label, texture, pick(8) / 8);
                }
                await run.call(`EndScene ${label}`, ()=>device.EndScene());
                break;
            }
            case 3:
            {
                // Let go of while unbound, the last texture kept.
                await run.call(`SetTexture none ${label}`, ()=>device.SetTexture(0, null));
                if (buffers.length > 0 && pick(2) === 0)
                {
                    const [{ buffer }] = buffers.splice(pick(buffers.length), 1);
                    if (bound.buffer === buffer)
                    {
                        bound.buffer = null;
                        await run.call(`SetStreamSource none ${label}`, ()=>stream(null));
                    }
                    await run.call(`Release buffer ${label}`, ()=>buffer.release());
                }
                else if (textures.length > 1)
                {
                    const [{ texture }] = textures.splice(pick(textures.length), 1);
                    await run.call(`Release texture ${label}`, ()=>texture.release());
                }
                break;
            }
            case 4:
            {
                const written = textures[pick(textures.length)];
                const { texture, size } = written;
                written.touched = presents;
                const left = pick(size / 2);
                const top = pick(size / 2);
                await fillLevel(run, texture, `rect ${label}`, 0, pick(200), { size,
                    rect: { left, top, right: left + 1 + pick(size / 2),
                        bottom: top + 1 + pick(size / 2) } });
                break;
            }
            case 5:
            {
                for (let call = 0; call < 1 + pick(4); call++)
                {
                    await run.call(`SetRenderState ${label}.${call}`, ()=>device.SetRenderState(
                        D3DRS.TEXTUREFACTOR, pick(0x7fffffff)));
                }
                break;
            }
            default:
            {
                await present(label);
                await run.call(`idle ${label}`, ()=>device.idle());
                await run.look(`step ${label}`);
                break;
            }
        }
    }
    await present('last');
    await run.call('idle', ()=>device.idle());
    await run.look('last');
    await run.call('SetTexture none', ()=>device.SetTexture(0, null));
    await run.call('SetStreamSource none', ()=>stream(null));
    for (const [index, { texture }] of textures.entries())
    {
        await run.call(`Release texture ${index}`, ()=>texture.release());
    }
    for (const [index, { buffer }] of buffers.entries())
    {
        await run.call(`Release buffer ${index}`, ()=>buffer.release());
    }
    await run.look('end');
};

test('seeded Direct3D 9 and 8 programs whose textures and buffers come and go over many pages,'
    + ' drawn batches after they were written, play what the device drew itself', async()=>{
    for (const version of /** @type {const} */ ([9, 8]))
    {
        for (let seed = 1; seed <= 4; seed++)
        {
            for (const early of [false, true])
            {
                const found = await divergences(version, comingAndGoing(version, seed, 60),
                    ['held', 'ring'], { early });
                assert.deepEqual(found, [], `Direct3D ${version}, seed ${seed}, ${early ? 'some'
                    : 'none'} sent before a draw asks:\n${found.join('\n')}`);
            }
        }
    }
});

/** Where a program of `ringed` names an object in its records: no address of the RAM's. */
const NAMED_AT = 0x1000;
const FVF_DARK = FVF.XYZ | FVF.DIFFUSE;

/** Of a program that appends and then draws again (`ringed`): the draws of each, and how often. */
const APPENDED = 40;
const REPEATED = 64;
const TURNS = 3;

/**
 * A program made of a seed whose calls come by the ring, in runs of guest memory as the routines
 * write them: draws from static buffers and from dynamic ones, the same and others after them, with
 * states, constants, textures, targets and queries between, and between the runs what may have
 * bytes wait - a lock of every kind, a store with no lock, a storage given for another - and what
 * asks for what was drawn: a target locked, copied out of, updated.
 *
 * @param {8 | 9} version @param {number} seed @param {number} entries
 * @returns {(run: ReturnType<typeof runner>) => Promise<void>}
 */
const ringed = (version, seed, entries, turnings = 0, rounds = 0)=>async run=>{
    const pick = seeded(seed);
    const nine = version === 9;
    const { device, vertices, indices } = nine ? await device9(run) : await device8(run);
    const slot = nine ? commandSlot : D3D8_COMMANDS.commandSlot;
    const SIZE = 3 * 4096;
    /** @param {string} name @param {(out: any) => number} make */
    const made = async(name, make)=>{
        /** @type {Record<string, any>} */
        const out = {};
        await run.call(name, ()=>make(out), [out]);
        return Object.values(out)[0];
    };
    /** @type {any[]} */
    const dynamic = [];
    for (const kind of ['vertices', 'more vertices'])
    {
        dynamic.push(await made(kind, out=>device.CreateVertexBuffer(SIZE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_LIT, D3DPOOL.DEFAULT, out)));
    }
    const order = await made('indices', out=>device.CreateIndexBuffer(4096,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT, out));
    const texture = await makeTexture(run, device, 'texture', { levels: 1, seed });
    const other = await makeTexture(run, device, 'other', { levels: 1, seed: seed + 1 });
    /** @type {any[]} */
    const targets = [];
    for (let k = 0; k < 2; k++)
    {
        // Lockable, as a program that reads what it drew has them.
        targets.push(await made(`target ${k}`, out=>device.CreateRenderTarget(32, 32,
            D3DFMT.X8R8G8B8, true, out)));
    }
    const image = await made('image', out=>(nine
        ? device.CreateOffscreenPlainSurface(32, 32, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, out)
        : device.CreateImageSurface(32, 32, D3DFMT.X8R8G8B8, out)));
    // What the program writes into a target from its own memory.
    const own = await made('own', out=>(nine
        ? device.CreateOffscreenPlainSurface(32, 32, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, out)
        : device.CreateImageSurface(32, 32, D3DFMT.X8R8G8B8, out)));
    const query = nine ? await made('query', out=>device.CreateQuery(D3DQUERYTYPE.EVENT, out))
        : null;
    const objects = [vertices, indices, ...dynamic, order, texture, other, ...targets];
    const named = (/** @type {any} */ object)=>(object === null ? 0
        : NAMED_AT + 16 * objects.indexOf(object));
    const ring = run.on.memory.allocate(1 << 16);
    /** What a buffer's block holds, filled whole once. @param {any} buffer */
    const filled = async buffer=>{
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call('Lock whole', ()=>buffer.Lock(0, 0, locked, 0), [locked]);
        write(buffer, /** @type {number} */ (locked.pBits), 0, buffer === order ? 1024 : 128);
        await run.call('Unlock whole', ()=>buffer.Unlock());
    };
    /** Vertices or indices from `first` on. @param {any} buffer @param {number} at
     * @param {number} first @param {number} count */
    const write = (buffer, at, first, count)=>{
        if (buffer !== order)
        {
            writeVertices(run, at + first * STRIDE, pick(60), count);
            return;
        }
        const into = new Uint16Array(run.on.memory.ram.buffer,
            byteAt(run, at + first * 2, count * 2), count);
        into.forEach((_, k)=>{
            into[k] = pick(100);
        });
    };
    for (const buffer of [...dynamic, order])
    {
        await filled(buffer);
    }
    const index = nine ? 5 : 4;
    /** What the next draw has for its indices: a start is within them. */
    let inOrder = false;
    /** @returns {{ words: number[], objects?: any[] }} */
    const command = ()=>{
        const kind = pick(40);
        if (kind < 9 || kind > 23)
        {
            const type = [4, 4, 4, 5, 2, 6, 1][pick(7)];
            const first = pick(3) === 0 ? pick(90) : 0;
            const start = inOrder ? pick(40) : 0;
            return { words: pick(3) === 0
                ? record(slot('DrawPrimitive'), [type, first, 1 + pick(2)])
                : record(slot('DrawIndexedPrimitive'), nine
                    ? [type, first, 0, 4, start, 1 + pick(2)]
                    : [type, first, 4, start, 1 + pick(2)]) };
        }
        switch (kind)
        {
            case 9:
            case 10:
            {
                const buffer = [vertices, ...dynamic, null][pick(4)];
                const offset = pick(4) * STRIDE;
                return { words: record(slot('SetStreamSource'), nine
                    ? [0, named(buffer), offset, STRIDE] : [0, named(buffer), STRIDE]),
                objects: [buffer] };
            }
            case 11:
            {
                const buffer = [indices, order, null][pick(3)];
                inOrder = buffer === order;
                return { words: record(slot('SetIndices'), nine ? [named(buffer)]
                    : [named(buffer), pick(3)]), objects: [buffer] };
            }
            case 12:
                return { words: record(slot(nine ? 'SetFVF' : 'SetVertexShader'),
                    [[FVF_LIT, FVF_DARK][pick(2)]]) };
            case 13:
            {
                const surface = targets[pick(2)];
                return { words: record(slot('SetRenderTarget'), nine ? [0, named(surface)]
                    : [named(surface), 0]), objects: nine ? [surface] : [surface, null] };
            }
            case 14:
                return { words: record(slot('Clear'), [0, 0, 1, 0xff000000 + pick(256),
                    0x3f800000, 0]) };
            case 15:
                return { words: record(slot('SetRenderState'),
                    [D3DRS.FILLMODE, [3, 3, 3, 3, 2, 1][pick(6)]]) };
            case 16:
                return { words: record(slot('SetRenderState'),
                    [D3DRS.SHADEMODE, pick(4) ? 2 : 1]) };
            case 17:
            case 18:
            {
                const bound = [texture, other, null][pick(3)];
                // The last stage Direct3D 9 has, past the first word of places.
                return { words: record(slot('SetTexture'), [[0, 1, nine ? 15 : 7][pick(3)],
                    named(bound)]),
                objects: [bound] };
            }
            case 19:
                return { words: record(slot('SetTransform'), [[2, 3, 256, 300][pick(4)], 0],
                    [...new Int32Array(identity(pick(8)).buffer)]) };
            case 20:
                return { words: record(slot('SetTextureStageState'), [pick(3), 1 + pick(5),
                    1 + pick(4)]) };
            case 21:
            {
                const count = 1 + pick(3);
                return { words: record(slot(nine ? 'SetVertexShaderConstantF'
                    : 'SetVertexShaderConstant'), [pick(90), 0, count],
                Array.from({ length: count * 4 }, ()=>pick(1 << 20))) };
            }
            case 22:
                return { words: record(slot(pick(2) ? 'BeginScene' : 'EndScene'), []) };
            default:
                return { words: record(slot('SetRenderState'),
                    [[D3DRS.LIGHTING, D3DRS.TEXTUREFACTOR, 400][pick(3)], pick(2)]) };
        }
    };
    /** @param {{ words: number[], objects?: any[] }[]} commands @param {string} label */
    const play = async(commands, label)=>{
        const words = commands.flatMap(one=>one.words);
        const at = ring + 4 * pick(64);
        const lies = byteAt(run, at, words.length * 4);
        const records = new Uint8Array(run.on.memory.ram.buffer, lies, words.length * 4);
        new Int32Array(run.on.memory.ram.buffer, lies, words.length).set(words);
        await run.call(`commands ${label}`, ()=>run.on.commands(device, records,
            commands.flatMap(one=>one.objects ?? [])));
    };
    await play([
        { words: record(slot('BeginScene'), []) },
        { words: record(slot(nine ? 'SetFVF' : 'SetVertexShader'), [FVF_LIT]) },
        { words: record(slot('SetStreamSource'), nine ? [0, named(vertices), 0, STRIDE]
            : [0, named(vertices), STRIDE]), objects: [vertices] },
        { words: record(slot('SetIndices'), nine ? [named(indices)] : [named(indices), 0]),
            objects: [indices] },
    ], 'first');
    assert.ok(index > 0);
    /** @param {any} surface @returns {{ words: number[], objects: any[] }} */
    const drawInto = surface=>({ words: record(slot('SetRenderTarget'), nine ? [0, named(surface)]
        : [named(surface), 0]), objects: nine ? [surface] : [surface, null] });
    /** @param {any} buffer @returns {{ words: number[], objects: any[] }} */
    const indexed = buffer=>({ words: record(slot('SetIndices'), nine ? [named(buffer)]
        : [named(buffer), 0]), objects: [buffer] });
    const byVertex = { words: record(slot('DrawPrimitive'), [4, 0, 1]) };
    const byIndex = { words: record(slot('DrawIndexedPrimitive'), nine ? [4, 0, 0, 4, 0, 2]
        : [4, 0, 4, 0, 2]) };
    /** @param {any} surface @param {string} label */
    const look = async(surface, label)=>{
        /** @type {any} */
        const locked = {};
        await run.call(`LockRect ${label}`, ()=>surface.LockRect(locked, null, 0x10), [locked]);
        await run.call(`UnlockRect ${label}`, ()=>surface.UnlockRect());
    };
    /** A target written from the program's memory. @param {any} surface @param {string} label */
    const updated = async(surface, label)=>{
        if (nine)
        {
            await run.call(`UpdateSurface ${label}`, ()=>device.UpdateSurface(own, null, surface,
                null));
            return;
        }
        const held = {};
        await run.call(`CopyRects into ${label}`, ()=>device.CopyRects(own, null, 0, surface, null,
            held));
        applyMoves(run, held);
    };
    /**
     * Of two targets read back, what each has next is known by what was drawn into it alone: by
     * draws passed over, or by one that drew nothing.
     *
     * @param {string} label
     */
    const drawnInto = async label=>{
        await play([{ words: record(slot('SetRenderState'), [D3DRS.FILLMODE, 3]) },
            { words: record(slot('SetRenderState'), [D3DRS.SHADEMODE, 2]) },
            { words: record(slot('SetStreamSource'), nine ? [0, named(vertices), 0, STRIDE]
                : [0, named(vertices), STRIDE]), objects: [vertices] }], `${label} plain`);
        const [one, two] = pick(2) ? targets : [...targets].reverse();
        await look(one, `${label} one`);
        await look(two, `${label} two`);
        await play([drawInto(one), byVertex, byVertex, drawInto(two), byVertex, byVertex],
            `${label} both`);
        await look(two, `${label} two drawn`);
        await look(one, `${label} one drawn`);
        await play([drawInto(one), byVertex, drawInto(two), byVertex, byVertex],
            `${label} under an update`);
        await updated(two, label);
        await look(two, `${label} two updated`);
        await look(one, `${label} one not updated`);
        await play([drawInto(one), indexed(null), byIndex, ...pick(2) ? [byVertex] : []],
            `${label} none`);
        await look(one, `${label} none drawn`);
        await play([drawInto(two), indexed(indices), byIndex, byIndex, byVertex], `${label} last`);
        inOrder = false;
        await look(two, `${label} last`);
    };
    /** A program that draws what it appends, a draw each, and then the last of it again and again.
     * @param {string} label */
    const turned = async label=>{
        const [buffer] = dynamic;
        // Through a pointer it kept: a draw sends what it reads alone, and the rest waits.
        write(buffer, buffer.base, 0, 3 * APPENDED);
        const bound = { words: record(slot('SetStreamSource'), nine
            ? [0, named(buffer), 0, STRIDE] : [0, named(buffer), STRIDE]), objects: [buffer] };
        /** @param {number} k */
        const drawn = k=>[bound, { words: record(slot('DrawPrimitive'), [4, 3 * k, 1]) }];
        await play([...Array.from({ length: APPENDED }, (_, k)=>drawn(k)).flat(),
            ...Array.from({ length: REPEATED }, ()=>drawn(APPENDED - 1)).flat()], label);
    };
    /** @param {any} buffer @returns {{ words: number[], objects: any[] }} */
    const from = buffer=>({ words: record(slot('SetStreamSource'), nine
        ? [0, named(buffer), 0, STRIDE] : [0, named(buffer), STRIDE]), objects: [buffer] });
    /**
     * What is known of a buffer stands no more once it is changed, whatever was drawn from
     * another since: each way it changes, and a draw from the other before it is drawn from again.
     *
     * @param {string} label
     */
    const changed = async label=>{
        const [one, two] = dynamic;
        await play([{ words: record(slot('SetRenderState'), [D3DRS.FILLMODE, 3]) },
            { words: record(slot('SetRenderState'), [D3DRS.SHADEMODE, 2]) },
            drawInto(targets[0])], `${label} plain`);
        // A storage given for another within the run.
        const spare = { at: 0 };
        await run.call(`AddStorage ${label}`, ()=>{
            spare.at = one.AddStorage();
            return spare.at;
        });
        if (spare.at !== 0)
        {
            write(one, spare.at, 0, 12);
            await play([from(one), byVertex, from(two), byVertex,
                { words: record(slot('Buffer.Rename'), [named(one), spare.at]), objects: [one] },
                from(two), byVertex, byVertex, from(one), byVertex], `${label} another storage`);
        }
        // And between two draws from it, bound once: the second reads the new one.
        const third = { at: 0 };
        await run.call(`AddStorage again ${label}`, ()=>{
            third.at = two.AddStorage();
            return third.at;
        });
        if (third.at !== 0)
        {
            write(two, third.at, 0, 12);
            await play([from(two), byVertex, byVertex, byVertex,
                { words: record(slot('Buffer.Rename'), [named(two), third.at]), objects: [two] },
                byVertex, byVertex], `${label} another storage, bound once`);
        }
        // One written only under a lock, locked between two runs.
        await play([from(vertices), byVertex, byVertex], `${label} still`);
        await filled(vertices);
        await play([from(two), byVertex, from(vertices), byVertex], `${label} still, written`);
        // Found unchanged among draws that are not asked about, and written at once after.
        write(one, one.base, 0, 90);
        await play([from(one), ...Array.from({ length: 24 }, (_, k)=>({
            words: record(slot('DrawPrimitive'), [4, 3 * k, 1]) })), from(vertices), byVertex,
        byVertex], `${label} unchanged`);
        await filled(vertices);
        await play([from(one), byVertex, from(vertices), byVertex], `${label} written at once`);
        // A layout first met where draws are not asked about, which reads a second stream.
        if (nine)
        {
            /** @type {{ declaration?: any }} */
            const layout = {};
            await run.call(`CreateVertexDeclaration ${label}`, ()=>device.CreateVertexDeclaration([
                { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
                    Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
                { Stream: 0, Offset: 12, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
                    Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
                { Stream: 1, Offset: 16, Type: D3DDECLTYPE.FLOAT2, Method: 0,
                    Usage: D3DDECLUSAGE.TEXCOORD, UsageIndex: 0 },
            ], layout), [layout]);
            write(one, one.base, 0, 90);
            write(two, two.base, 0, 90);
            const draw = (/** @type {number} */ k)=>({ words: record(slot('DrawPrimitive'),
                [4, 3 * k, 1]) });
            await play([from(vertices), byVertex, from(one),
                ...Array.from({ length: 24 }, (_, k)=>draw(k)),
                { words: record(slot('SetVertexDeclaration'), [NAMED_AT - 32]),
                    objects: [layout.declaration] },
                { words: record(slot('SetStreamSource'), [1, named(two), 0, STRIDE]),
                    objects: [two] },
                draw(25), from(vertices), draw(0), draw(1),
                { words: record(slot('SetStreamSource'), [1, 0, 0, 0]), objects: [null] },
                { words: record(slot('SetFVF'), [FVF_LIT]) }], `${label} a layout of two streams`);
        }
        // Drawn from while it is locked, written since.
        /** @type {{ pBits?: number }} */
        const locked = {};
        await run.call(`Lock ${label}`, ()=>vertices.Lock(0, 0, locked, 0), [locked]);
        write(vertices, /** @type {number} */ (locked.pBits), 0, 12);
        await play([from(two), byVertex, from(vertices), byVertex], `${label} still, locked`);
        await run.call(`Unlock ${label}`, ()=>vertices.Unlock());
        // Another bound by a state block the ring applies, and bytes of the first not sent yet.
        /** @type {{ stateBlock?: any, handle?: number }} */
        const block = {};
        await run.call(`BeginStateBlock ${label}`, ()=>device.BeginStateBlock());
        await run.call(`SetStreamSource into ${label}`, ()=>(nine
            ? device.SetStreamSource(0, vertices, 0, STRIDE)
            : device.SetStreamSource(0, vertices, STRIDE)));
        await run.call(`EndStateBlock ${label}`, ()=>device.EndStateBlock(block), [block]);
        write(one, one.base, 0, 60);
        await play([from(one), byVertex, nine
            ? { words: record(slot('StateBlock.Apply'), [NAMED_AT - 16]),
                objects: [Object.values(block)[0]] }
            : { words: record(slot('ApplyStateBlock'), [Number(block.handle)]) },
        byVertex, from(one), { words: record(slot('DrawPrimitive'), [4, 30, 1]) }],
        `${label} by a state block`);
        // Another bound by a call of its own, after which the ring draws with none bound in it.
        await play([from(one), byVertex], `${label} bound`);
        await run.call(`SetStreamSource ${label}`, ()=>(nine
            ? device.SetStreamSource(0, vertices, 0, STRIDE)
            : device.SetStreamSource(0, vertices, STRIDE)));
        write(one, one.base, 0, 9);
        await play([byVertex, from(one), byVertex], `${label} bound apart`);
    };
    for (let turn = 0; turn < rounds; turn++)
    {
        await changed(`changed ${turn}`);
    }
    for (let turn = 0; turn < turnings; turn++)
    {
        await turned(`turn ${turn}`);
        await run.call(`Present turn ${turn}`, ()=>device.Present(null, null, 0, null));
    }
    for (let entry = 0; entry < entries; entry++)
    {
        const label = `${entry}`;
        if (pick(8) === 0)
        {
            await drawnInto(label);
        }
        await play(Array.from({ length: 1 + pick(40) }, command), label);
        /** @type {{ texture?: any }} */
        const bound = {};
        await run.call(`GetTexture ${label}`, ()=>device.GetTexture(nine ? 15 : 7, bound), [bound]);
        bound.texture && await run.call(`Release ${label}`, ()=>bound.texture.release());
        const buffer = [...dynamic, order][pick(3)];
        const surface = targets[pick(2)];
        switch (pick(9))
        {
            case 0:
            case 1:
            {
                const [flags, first] = [[0, 0], [D3DLOCK.DISCARD, 0],
                    [D3DLOCK.NOOVERWRITE, 8]][pick(3)];
                const unit = buffer === order ? 2 : STRIDE;
                /** @type {{ pBits?: number }} */
                const locked = {};
                const count = 4 + pick(8);
                await run.call(`Lock ${label}`, ()=>buffer.Lock(first * unit, count * unit, locked,
                    flags), [locked]);
                write(buffer, /** @type {number} */ (locked.pBits), 0, count);
                await run.call(`Unlock ${label}`, ()=>buffer.Unlock());
                break;
            }
            case 2:
                // Through a pointer it kept from a lock long over.
                write(buffer, buffer.base, pick(30), 1 + pick(8));
                break;
            case 3:
            {
                const held = { desc: null };
                /** @type {any} */
                const locked = {};
                await run.call(`LockRect target ${label}`, ()=>surface.LockRect(locked, null, 0x10),
                    [locked]);
                await run.call(`UnlockRect target ${label}`, ()=>surface.UnlockRect());
                await run.call(`GetDesc ${label}`, ()=>surface.GetDesc(held), [held]);
                break;
            }
            case 4:
                if (nine)
                {
                    await run.call(`StretchRect ${label}`, ()=>device.StretchRect(surface, null,
                        image, null, 0));
                }
                else
                {
                    const held = {};
                    await run.call(`CopyRects ${label}`, ()=>device.CopyRects(surface, null, 0,
                        image, null, held));
                    applyMoves(run, held);
                }
                break;
            case 5:
                if (query)
                {
                    await run.call(`Issue ${label}`, ()=>query.Issue(D3DISSUE.END));
                    await play(Array.from({ length: 1 + pick(6) }, command), `${label} in a query`);
                    const signalled = new Uint8Array(4);
                    await run.call(`GetData ${label}`, ()=>query.GetData(signalled, 4, 1),
                        [signalled]);
                }
                break;
            default:
                await run.call(`Present ${label}`, ()=>device.Present(null, null, 0, null));
                if (pick(3) === 0)
                {
                    await run.call(`idle ${label}`, ()=>device.idle());
                    await run.look(`entry ${label}`);
                }
        }
    }
    await run.call('Present last', ()=>device.Present(null, null, 0, null));
    await run.call('idle', ()=>device.idle());
    await run.look('last');
};

test('a ring walked in Rust tells the played side, and the program, what one played whole does',
    async()=>{
        for (const version of /** @type {const} */ ([9, 8]))
        {
            /** What the walks took, and the draws they passed over. */
            const sum = { taken: 0, passed: 0, made: [0, 0, 0, 0] };
            for (let seed = 1; seed <= 16; seed++)
            {
                for (const given of [true, false])
                {
                    const walked = (/** @type {Int32Array} */ words)=>{
                        sum.taken += words[1];
                        sum.passed += words[2];
                        sum.made.forEach((was, why)=>{
                            sum.made[why] = was + words[ROOM.CHANGED + why];
                        });
                    };
                    const found = await divergences(version, ringed(version, seed, 30), ['ring'],
                        { walked, reference: { walks: false } }, 'ring', given);
                    assert.deepEqual(found, [], `Direct3D ${version}, seed ${seed}:\n${
                        found.join('\n')}`);
                }
            }
            assert.ok(sum.taken > 2000 && sum.passed > 300 && sum.made.every(one=>one > 10),
                JSON.stringify(sum));
        }
    });

test('what a ring walked in Rust knows of a buffer ends as the buffer changes', async()=>{
    for (const version of /** @type {const} */ ([9, 8]))
    {
        for (const given of [true, false])
        {
            const found = await divergences(version, ringed(version, 3, 0, 0, 3), ['ring'],
                { reference: { walks: false } }, 'ring', given);
            assert.deepEqual(found, [], `Direct3D ${version}:\n${found.join('\n')}`);
        }
    }
});

test('the draws of a program that appends are passed over, as are those after it stops', async()=>{
    for (const version of /** @type {const} */ ([9, 8]))
    {
        for (const given of [true, false])
        {
            let passed = 0;
            const found = await divergences(version, ringed(version, 1, 0, TURNS), ['ring'],
                { walked: (/** @type {Int32Array} */ words)=>{
                    passed += words[2];
                }, reference: { walks: false } }, 'ring', given);
            assert.deepEqual(found, [], `Direct3D ${version}:\n${found.join('\n')}`);
            assert.ok(passed >= TURNS * REPEATED, `Direct3D ${version}: ${passed} passed over, of`
                + ` ${TURNS * REPEATED} after it stopped`);
        }
    }
});

/** What a texture on the GPU holds, a level and layer a line, those of zeros left out. @param {any} texture */
const heldBy = texture=>[...texture.levels ?? texture.blocks ?? []]
    .map(([place, held])=>[place, held.bytes ?? held])
    .filter(([, bytes])=>bytes.some((/** @type {number} */ byte)=>byte !== 0))
    .map(([place, bytes])=>{
        if (texture.format === 'rgba8unorm')
        {
            bytes = bytes.slice();
            for (let i = 0; i < bytes.length; i += 4)
            {
                [bytes[i], bytes[i + 2]] = [bytes[i + 2], bytes[i]];
            }
        }
        return [place, bytes];
    })
    .map(([place, bytes])=>`${place} ${createHash('sha1').update(bytes).digest('hex')
        .slice(0, 12)}`).sort();

/** D3DLOCK_READONLY. */
const READONLY = 0x10;

/**
 * A program that writes textures in every way there is, whole and in parts, and draws with them.
 *
 * @param {number} seed @param {number} steps
 */
const texturing = (seed, steps)=>async(/** @type {any} */ run)=>{
    const pick = seeded(seed);
    const { device, vertices, indices } = await device9(run);
    await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
    await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
    await run.call('SetIndices', ()=>device.SetIndices(indices));
    await run.call('BeginScene', ()=>device.BeginScene());
    const size = 128;
    const levels = 2;
    const rect = ()=>{
        const left = 4 * pick(24);
        const top = 4 * pick(24);
        return { left, top, right: left + 4 + 4 * pick(8), bottom: top + 4 + 4 * pick(8) };
    };
    /** @type {{ texture: any, kind: string, bytes: number, deep: number }[]} */
    const made = [];
    /** @param {string} kind @param {number} format @param {number} pool */
    const make = async(kind, format, pool)=>{
        /** @type {{ texture?: any }} */
        const out = {};
        await run.call(`Create ${kind}`, ()=>(kind === 'cube'
            ? device.CreateCubeTexture(size, levels, 0, format, pool, out)
            : kind === 'volume' ? device.CreateVolumeTexture(32, 32, 8, 1, 0, format, pool, out)
                : device.CreateTexture(size, size, levels, 0, format, pool, out)), [out]);
        const blocks = format === D3DFMT.DXT1 || format === D3DFMT.DXT5;
        made.push({ texture: out.texture, kind, deep: blocks ? 4 : 1,
            bytes: format === D3DFMT.DXT1 ? 2 : format === D3DFMT.R5G6B5 ? 2 : 4 });
        return made[made.length - 1];
    };
    const carried = [D3DFMT.A8R8G8B8, D3DFMT.DXT1, D3DFMT.R5G6B5][seed % 3];
    const system = await make('system', carried, D3DPOOL.SYSTEMMEM);
    const drawn = await make('default', carried, D3DPOOL.DEFAULT);
    /** @param {typeof made[number]} one @param {boolean} whole @param {number} flags */
    const write = async(one, whole, flags)=>{
        const { texture, kind, bytes, deep } = one;
        const level = kind === 'volume' ? 0 : pick(levels);
        const part = whole ? null : rect();
        if (part && level > 0)
        {
            part.left = part.top = 0;
            part.right = part.bottom = 32;
        }
        /** @type {any} */
        const out = {};
        if (kind === 'volume')
        {
            const box = whole ? null : { left: 4, top: 4, front: pick(4), right: 20, bottom: 12,
                back: 6 };
            const hr = await run.call('LockBox', ()=>texture.LockBox(0, out, box, flags), [out]);
            if (hr === D3D_OK)
            {
                flags === READONLY || fillRows(run, out.pBits, out.RowPitch, box ? 8 : 32,
                    (box ? 16 : 32) * 4, pick(200));
                await run.call('UnlockBox', ()=>texture.UnlockBox(0));
            }
            return;
        }
        const face = pick(6);
        const lock = kind === 'cube' ? ()=>texture.LockCubeRect(face, level, out, part, flags)
            : ()=>texture.LockRect(level, out, part, flags);
        if (await run.call(`LockRect ${kind}`, lock, [out]) !== D3D_OK)
        {
            return;
        }
        const wide = part ? part.right - part.left : size >> level;
        const high = part ? part.bottom - part.top : size >> level;
        flags === READONLY || fillRows(run, out.pBits, out.Pitch, high / deep, wide * bytes,
            1 + pick(200));
        await run.call(`UnlockRect ${kind}`, ()=>(kind === 'cube'
            ? texture.UnlockCubeRect(face, level)
            : texture.UnlockRect(level)));
    };
    for (let step = 0; step < steps; step++)
    {
        const managed = made.filter(({ kind })=>kind !== 'system' && kind !== 'default');
        const one = managed[pick(Math.max(managed.length, 1))];
        const what = pick(14);
        if (one && what >= 12)
        {
            // Bound beside the texture a draw samples, by a stage that is off or past it: it is
            // taken up at a later draw, whichever call its bytes were lent to.
            const stage = pick(3);
            await run.call('SetTexture unsampled', ()=>device.SetTexture(stage, one.texture));
            if (stage === 0)
            {
                await run.call('SetTexture back', ()=>device.SetTexture(0, null));
            }
            await drawQuad9(run, device, `unsampled ${step}`,
                stage === 0 ? null : drawn.texture, 0);
        }
        else if (!one || what === 0)
        {
            await make(...(/** @type {[string, number, number][]} */ ([
                ['plain', D3DFMT.A8R8G8B8, D3DPOOL.MANAGED],
                ['plain', D3DFMT.DXT1, D3DPOOL.MANAGED],
                ['plain', D3DFMT.DXT5, D3DPOOL.MANAGED],
                ['plain', D3DFMT.X8R8G8B8, D3DPOOL.MANAGED],
                ['plain', D3DFMT.R5G6B5, D3DPOOL.MANAGED],
                ['cube', D3DFMT.A8R8G8B8, D3DPOOL.MANAGED],
                ['volume', D3DFMT.A8R8G8B8, D3DPOOL.MANAGED]]))[pick(7)]);
        }
        else if (what < 5)
        {
            await write(one, pick(4) === 0, [0, 0, 0, NO_DIRTY_UPDATE, READONLY][pick(5)]);
        }
        else if (what === 5)
        {
            const part = one.kind === 'volume' || pick(2) === 0 ? null : rect();
            await run.call('AddDirty', ()=>(one.kind === 'volume' ? one.texture.AddDirtyBox(null)
                : one.texture.AddDirtyRect(part, one.kind === 'cube' ? pick(6) : undefined)));
        }
        else if (what === 6)
        {
            await run.call('Evict', ()=>device.EvictManagedResources());
        }
        else if (what === 7)
        {
            await write(system, pick(3) === 0, 0);
            if (pick(2) === 0)
            {
                await run.call('UpdateTexture', ()=>device.UpdateTexture(system.texture,
                    drawn.texture));
                continue;
            }
            /** @type {any[]} */
            const ends = [{}, {}];
            const level = pick(levels);
            await run.call('GetSurfaceLevel', ()=>system.texture.GetSurfaceLevel(level, ends[0]),
                [ends[0]]);
            await run.call('GetSurfaceLevel', ()=>drawn.texture.GetSurfaceLevel(level, ends[1]),
                [ends[1]]);
            const part = level > 0 ? { left: 4, top: 8, right: 24, bottom: 20 } : rect();
            await run.call('UpdateSurface', ()=>device.UpdateSurface(ends[0].surface, part,
                ends[1].surface, { x: 4 * pick(8), y: 4 * pick(8) }));
            await run.call('Release level', ()=>ends[0].surface.release());
            await run.call('Release level', ()=>ends[1].surface.release());
        }
        else
        {
            await drawQuad9(run, device, `${step}`, what === 8 ? drawn.texture : one.texture, 0);
        }
    }
    // Each sampled once more: what was written of it is on the GPU then.
    for (const { texture, kind } of made)
    {
        kind === 'system' || await drawQuad9(run, device, `last ${kind}`, texture, 0);
    }
    await run.call('EndScene', ()=>device.EndScene());
    await run.call('Present', ()=>device.Present());
    await run.look('end');
};

/**
 * A seed's program on the program's thread and through each transport: every texture holds the
 * same, and nothing was read that was not there.
 *
 * @param {number} seed @param {object} caps
 */
async function sameTextures(seed, caps){
    /** @type {string[] | null} */
    let direct = null;
    // First with every texture in the program's memory: what one with no storage is held to.
    for (const [way, keepsTexels] of /** @type {[string, boolean][]} */ ([['direct', true],
        ['direct', false], ['held', false], ['ring', false]]))
    {
        const run = runner(await rig(9, way, { ...caps, takesSources: !keepsTexels }));
        // Both sides are this thread: a call that waits for the played one has it play.
        const stop = serveWhileWaiting(run.on.meanwhile);
        try
        {
            await texturing(seed, 30)(run);
        }
        finally
        {
            stop();
        }
        // The last frame's own commands reach the queue a turn or two on.
        await turns(12);
        // In no order: one taken up as its lend is refused is made before the draw that would.
        const held = run.on.textures.map(texture=>heldBy(texture).join(' ')).sort();
        run.on.close();
        assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [],
            `seed ${seed}, ${way}`);
        direct ??= held;
        assert.ok(direct.some(lines=>lines.length > 0), 'something was drawn with');
        assert.deepEqual(held, direct, `seed ${seed}, ${way}`);
    }
}

/**
 * The gate of what a texture is handed over with. The bottle full, a page goes to the disk as soon
 * as nothing lent holds it, and the drawing side cannot bring one back: whatever it reads has to
 * have been lent, and what it was not lent it leaves as the GPU has it. Every texture then holds
 * what it would with the device drawing on the program's thread.
 */
test('Direct3D 9: textures written whole and in parts hold the same with every page not lent out'
    + ' on the disk, by seeds', async()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        await sameTextures(seed, { putOut: true });
    }
});

test('Direct3D 9: textures hold the same whichever lends were refused, by seeds', async()=>{
    // Nothing is out on the disk then: a range that could not be lent is read where it lies.
    for (let seed = 1; seed <= 40; seed++)
    {
        await sameTextures(seed, { refuses: 1 + seed % 4, packed: seed % 2 === 0 });
    }
});

test('a refused lend takes up what it is of alone: a texture right before it in memory waits for'
    + ' its own draw, and is not said to be lost', async()=>{
    for (const way of ['held', 'ring'])
    {
        const run = runner(await rig(9, way, { refuses: 1, packed: true }));
        const stop = serveWhileWaiting(run.on.meanwhile);
        try
        {
            const { device, vertices, indices } = await device9(run);
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            const options = { size: 256, levels: 1, format: D3DFMT.A8R8G8B8 };
            const made = [];
            for (let k = 0; k < 4; k++)
            {
                made.push(await makeTexture(run, device, `t${k}`, { ...options, seed: k + 1 }));
            }
            const drawn = ()=>run.on.textures.filter(texture=>heldBy(texture).length > 0).length;
            await run.call('BeginScene', ()=>device.BeginScene());
            for (const [at, k] of [3, 2, 0, 1].entries())
            {
                await drawQuad9(run, device, `draw ${k}`, made[k], 0);
                await turns(4);
                assert.equal(drawn(), at + 1, `${way}: ${k} alone went up`);
            }
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
        }
        finally
        {
            stop();
        }
        await turns(12);
        run.on.close();
        assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    }
});

/**
 * A texture written, drawn with, written over behind its device's back and drawn with again, every
 * lend refused: what each texture then holds and what was said to be lost.
 *
 * @param {string} way @param {object} [caps]
 */
async function writtenOn(way, caps = {}){
    const run = runner(await rig(9, way, { refuses: 1, ...caps }));
    const stop = serveWhileWaiting(run.on.meanwhile);
    try
    {
        const { device, vertices, indices } = await device9(run);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        const written = await makeTexture(run, device, 'written', { levels: 1, seed: 4 });
        await run.call('BeginScene', ()=>device.BeginScene());
        await drawQuad9(run, device, 'first', written, 0);
        await fillLevel(run, written, 'unsaid', 0, 90, { flags: NO_DIRTY_UPDATE });
        await drawQuad9(run, device, 'second', written, 0);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.look('end');
    }
    finally
    {
        stop();
    }
    await turns(12);
    const held = run.on.textures.map(texture=>heldBy(texture).join(' '));
    run.on.close();
    return { held, lost: [...run.on.losses, ...run.on.memory.missed] };
}

test('the program writes on after a refused lend, and what was drawn before is what it wrote'
    + ' before', async()=>{
    const direct = await writtenOn('direct');
    assert.ok(direct.held.some(lines=>lines.length > 0), 'something was drawn with');
    for (const way of ['held', 'ring'])
    {
        assert.deepEqual(await writtenOn(way), { held: direct.held, lost: [] }, way);
    }
});

test('Rust consumes refused D3D9 texture writes before the next unreported store', async()=>{
    const expected = await writtenOn('direct');
    for (const way of ['held', 'ring'])
    {
        const actual = await writtenOn(way, { rustTwin: true });
        assert.deepEqual(actual, expected, way);
    }
});

/**
 * Pictures shown one after another, each in a texture made for it and released once it was drawn
 * with, and a state block made meanwhile, which holds what is bound. Then the first one's block is
 * applied and drawn with. Answers what its texture held then.
 *
 * @param {string} way @param {number} pool @param {object} [caps]
 */
async function heldByBlocks(way, pool, caps = {}){
    const EDGE = 64, PICTURES = 3;
    const run = runner(await rig(9, way, { takesSources: true, ...caps }));
    const stop = serveWhileWaiting(run.on.meanwhile);
    /** @type {string[]} */
    let first;
    try
    {
        const { device, vertices, indices } = await device9(run);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        const draw = async(/** @type {string} */ name, /** @type {any} */ texture)=>{
            await run.call('BeginScene', ()=>device.BeginScene());
            await drawQuad9(run, device, name, texture, 0);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
        };
        /** @type {any[]} */
        const blocks = [], pictures = [];
        for (let picture = 0; picture < PICTURES; picture++)
        {
            const /** @type {any} */ made = {}, /** @type {any} */ kept = {};
            await run.call('CreateTexture', ()=>device.CreateTexture(EDGE, EDGE, 1,
                pool === D3DPOOL.DEFAULT ? D3DUSAGE.DYNAMIC : 0, D3DFMT.A8R8G8B8, pool,
                made), [made]);
            await fillLevel(run, made.texture, 'picture', 0, picture + 1);
            await draw('shown', made.texture);
            await run.call('CreateStateBlock', ()=>device.CreateStateBlock(1, kept), [kept]);
            await run.call('SetTexture', ()=>device.SetTexture(0, null));
            await run.call('Release', ()=>made.texture.release());
            blocks.push(kept.block);
            pictures.push(made.texture);
            for (let frame = 0; frame < 3; frame++)
            {
                await run.call('Present', ()=>device.Present());
            }
        }
        await run.call('Apply', ()=>blocks[0].Apply());
        await draw('again', pictures[0]);
        await run.look('end');
        await turns(12);
        const alive = run.on.textures.filter(texture=>!texture.destroyed
            && (texture.descriptor.size.width ?? texture.descriptor.size[0]) === EDGE);
        assert.equal(alive.length, PICTURES, 'each block keeps its own');
        first = heldBy(alive[0]);
        for (const block of blocks)
        {
            await run.call('Release', ()=>block.release());
        }
    }
    finally
    {
        stop();
    }
    run.on.close();
    assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    return first;
}

test('a texture the program let go of is drawn with again by the state block that holds it',
    async()=>{
        for (const pool of [D3DPOOL.MANAGED, D3DPOOL.DEFAULT])
        {
            const direct = await heldByBlocks('direct', pool);
            assert.ok(direct.length > 0, 'the picture was drawn with');
            for (const inRust of [false, true])
            {
                for (const [way, refuses] of /** @type {[string, number][]} */ ([['held', 0],
                    ['held', 1], ['ring', 0], ['ring', 1]]))
                {
                    const drawn = await heldByBlocks(way, pool, { rustTwin: inRust, refuses });
                    assert.deepEqual(drawn, direct,
                        `pool ${pool}, ${way}, refuses ${refuses}, Rust ${inRust}`);
                }
            }
        }
    });

test('a texture of the system\'s memory, which nothing samples, has none of the GPU\'s', async()=>{
    const EDGE = 64, FRAMES = 6;
    /** @param {string} way @param {number} pool @param {number} usage @param {object} caps */
    const played = async(way, pool, usage, caps)=>{
        const run = runner(await rig(9, way, { takesSources: true, ...caps }));
        const stop = serveWhileWaiting(run.on.meanwhile);
        try
        {
            const { device, vertices, indices } = await device9(run);
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            const make = async(/** @type {number} */ where, /** @type {number} */ how)=>{
                /** @type {any} */
                const made = {};
                await run.call('CreateTexture', ()=>device.CreateTexture(EDGE, EDGE, 1, how,
                    D3DFMT.L8, where, made), [made]);
                return made.texture;
            };
            // A movie's: two pictures filled by turns, each copied into the one drawn with.
            const shown = await make(D3DPOOL.DEFAULT, usage);
            const filled = [await make(pool, 0), await make(pool, 0)];
            for (let frame = 0; frame < FRAMES; frame++)
            {
                await fillLevel(run, filled[frame % 2], 'picture', 0, frame + 1);
                // By the ring, as a program's goes: the command names the texture.
                await run.call('AddDirtyRect', ()=>run.on.commands(device,
                    new Uint8Array(Uint32Array.of(
                        commandSlot('Texture.AddDirtyRect'), 32, 0, 1, 0, 0, EDGE, EDGE).buffer),
                    [filled[frame % 2]]));
                await run.call('UpdateTexture', ()=>device.UpdateTexture(filled[frame % 2], shown));
                await run.call('BeginScene', ()=>device.BeginScene());
                await drawQuad9(run, device, 'shown', shown, 0);
                await run.call('EndScene', ()=>device.EndScene());
                await run.call('Present', ()=>device.Present());
            }
            await run.look('end');
        }
        finally
        {
            stop();
        }
        await turns(12);
        const made = run.on.textures.filter(texture=>
            (texture.descriptor.size.width ?? texture.descriptor.size[0]) === EDGE);
        const held = made.map(texture=>heldBy(texture).join(' ')).filter(Boolean);
        run.on.close();
        assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
        return { made: made.length, held };
    };
    for (const usage of [0, D3DUSAGE.DYNAMIC])
    {
        const expected = await played('direct', D3DPOOL.SYSTEMMEM, usage, {});
        assert.deepEqual([expected.made, expected.held.length], [1, 1]);
        for (const way of ['held', 'ring'])
        {
            for (const refuses of [0, 1])
            {
                assert.deepEqual(await played(way, D3DPOOL.SYSTEMMEM, usage,
                    { rustTwin: true, refuses }), expected, `usage ${usage} ${way} ${refuses}`);
            }
        }
    }
});

test('a refused lend whose page is out on the disk is said to be lost', async()=>{
    for (const way of ['held', 'ring'])
    {
        const { lost } = await writtenOn(way, { putOut: true });
        assert.ok(lost.length > 0, `${way}: nothing said`);
    }
});

/**
 * A copy into a part of a texture of several levels, each way a program makes one: the bytes the
 * drawing side was lent for it, and what every texture then holds.
 *
 * @param {string} way @param {number} format @param {'surface' | 'texture'} by
 * @param {boolean} [keepsTexels]  with a copy of the texture in the program's memory
 */
async function copiedPart(way, format, by, keepsTexels = false){
    const run = runner(await rig(9, way, { putOut: true, takesSources: !keepsTexels }));
    const stop = serveWhileWaiting(run.on.meanwhile);
    /** @type {number} */
    let bytes;
    try
    {
        const { device, vertices, indices } = await device9(run);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        /** @type {any[]} */
        const made = [];
        for (const pool of [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT])
        {
            /** @type {{ texture?: any }} */
            const out = {};
            await run.call('CreateTexture', ()=>device.CreateTexture(256, 256, 3, 0, format, pool,
                out), [out]);
            made.push(out.texture);
        }
        const [from, into] = made;
        const blocks = format === D3DFMT.DXT1;
        const fill = async(/** @type {any} */ rect, /** @type {number} */ seed)=>{
            /** @type {{ pBits?: any, Pitch?: any }} */
            const locked = {};
            await run.call('LockRect', ()=>from.LockRect(0, locked, rect, 0), [locked]);
            const rows = rect ? rect.bottom - rect.top : 256;
            fillRows(run, locked.pBits, locked.Pitch, blocks ? rows / 4 : rows,
                (rect ? rect.right - rect.left : 256) * (blocks ? 0.5 : 4), seed);
            await run.call('UnlockRect', ()=>from.UnlockRect(0));
        };
        await fill(null, 3);
        await run.call('BeginScene', ()=>device.BeginScene());
        await run.call('UpdateTexture', ()=>device.UpdateTexture(from, into));
        await drawQuad9(run, device, 'whole', into, 0);
        await run.on.settle();
        const before = run.on.lent()?.writes ?? 0;
        for (let k = 0; k < 4; k++)
        {
            // Beside each other in the same rows, and further down.
            const top = 64 * (k >> 1);
            const rect = { left: 16 + 32 * k, top, right: 32 + 32 * k, bottom: top + 16 };
            await fill(rect, 40 + k);
            if (by === 'texture')
            {
                await run.call('UpdateTexture', ()=>device.UpdateTexture(from, into));
                continue;
            }
            /** @type {any[]} */
            const levels = [{}, {}];
            await run.call('GetSurfaceLevel', ()=>from.GetSurfaceLevel(0, levels[0]), [levels[0]]);
            await run.call('GetSurfaceLevel', ()=>into.GetSurfaceLevel(0, levels[1]), [levels[1]]);
            await run.call('UpdateSurface', ()=>device.UpdateSurface(levels[0].surface, rect,
                levels[1].surface, { x: rect.left, y: rect.top }));
        }
        await drawQuad9(run, device, 'parts', into, 0);
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.look('end');
        bytes = (run.on.lent()?.writes ?? 0) - before;
    }
    finally
    {
        stop();
    }
    await turns(12);
    const held = run.on.textures.map(texture=>heldBy(texture).join(' '));
    run.on.close();
    assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    return { held, bytes };
}

test('a copy into a part of a texture lends the rows it wrote, whatever the texture\'s levels and'
    + ' format', async()=>{
    for (const [format, row] of [[D3DFMT.A8R8G8B8, 1024], [D3DFMT.DXT1, 512 / 4]])
    {
        for (const by of /** @type {const} */ (['surface', 'texture']))
        {
            const direct = await copiedPart('direct', format, by, true);
            for (const way of ['direct', 'held', 'ring'])
            {
                const { held, bytes } = await copiedPart(way, format, by);
                assert.deepEqual(held, direct.held, `${by} ${format} ${way}`);
                // Four parts of sixteen lines, and what of the smaller levels goes with them.
                assert.ok(bytes <= 4 * 16 * row * 2, `${by} ${format} ${way}: ${bytes} bytes`);
            }
        }
    }
});

/**
 * A texture updated whole and then in part, over again, from one of another shape or size.
 *
 * @param {string} way @param {boolean} takesSources @param {{ cube?: boolean, usage?: number,
 *     from?: number, levels?: number[], format?: number }} shape @param {boolean} [inRust]
 */
async function carriedInto(way, takesSources, shape, inRust = false){
    const { cube = false, usage = 0, from = 32, levels = [3, 3],
        format = D3DFMT.A8R8G8B8 } = shape;
    const run = runner(await rig(9, way, { putOut: true, takesSources,
        rustTwin: inRust }));
    const stop = serveWhileWaiting(run.on.meanwhile);
    try
    {
        const { device, vertices, indices } = await device9(run);
        await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
        await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
        await run.call('SetIndices', ()=>device.SetIndices(indices));
        await run.call('BeginScene', ()=>device.BeginScene());
        /** @param {number} size @param {number} count @param {number} use @param {number} pool */
        const make = async(size, count, use, pool)=>{
            /** @type {{ texture?: any }} */
            const out = {};
            await run.call('Create', ()=>(cube
                ? device.CreateCubeTexture(size, count, use, format, pool, out)
                : device.CreateTexture(size, size, count, use, format, pool, out)), [out]);
            return out.texture;
        };
        const source = await make(from, levels[0], 0, D3DPOOL.SYSTEMMEM);
        const into = await make(32, levels[1], usage, D3DPOOL.DEFAULT);
        const deep = format === D3DFMT.A8R8G8B8 ? 1 : 4;
        for (const [seed, part] of /** @type {[number, any][]} */ ([[1, null],
            [50, { left: 8, top: 4, right: 20, bottom: 24 }], [90, null]]))
        {
            for (let place = 0; place < (cube ? 6 : 1) * levels[0]; place++)
            {
                const level = place % levels[0];
                const face = Math.floor(place / levels[0]);
                const rect = level === 0 ? part : null;
                const size = from >> level;
                /** @type {any} */
                const out = {};
                await run.call('Lock', ()=>(cube ? source.LockCubeRect(face, level, out, rect, 0)
                    : source.LockRect(level, out, rect, 0)), [out]);
                fillRows(run, out.pBits, out.Pitch, (rect ? 20 : size) / deep,
                    (rect ? 12 : size) * (deep === 1 ? 4 : 0.5), seed + place);
                await run.call('Unlock', ()=>(cube ? source.UnlockCubeRect(face, level)
                    : source.UnlockRect(level)));
            }
            await run.call('UpdateTexture', ()=>device.UpdateTexture(source, into));
            // Said to differ from its memory, of which it has none.
            await run.call('AddDirty', ()=>into.AddDirtyRect(null, 0));
            await drawQuad9(run, device, `${seed}`, into, 0);
        }
        await run.call('EndScene', ()=>device.EndScene());
        await run.call('Present', ()=>device.Present());
        await run.look('end');
    }
    finally
    {
        stop();
    }
    await turns(12);
    const held = run.on.textures.map(texture=>heldBy(texture).join(' '));
    run.on.close();
    assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    return held;
}

test('a texture with no storage holds what one with it does, of every shape it is updated from',
    async()=>{
        for (const shape of [{}, { cube: true }, { format: D3DFMT.DXT1 },
            { format: D3DFMT.DXT1, cube: true },
            { from: 64, levels: [4, 3] }, { from: 64, levels: [4, 3], format: D3DFMT.DXT1 },
            { levels: [1, 1] },
            { usage: D3DUSAGE.AUTOGENMIPMAP, levels: [1, 0] }])
        {
            const expected = await carriedInto('direct', false, shape);
            assert.ok(expected.some(lines=>lines.length > 0), JSON.stringify(shape));
            for (const way of ['direct', 'held', 'ring'])
            {
                assert.deepEqual(await carriedInto(way, true, shape), expected,
                    `${way} ${JSON.stringify(shape)}`);
                if (way !== 'direct' && !shape.usage)
                {
                    // The mips each core draws for itself are not of one shape.
                    assert.deepEqual(await carriedInto(way, true, shape, true), expected,
                        `Rust, ${way} ${JSON.stringify(shape)}`);
                }
            }
        }
    });

test('copies out of a texture with no storage bring what they do out of one with it, or are refused'
    + ' alike', async()=>{
    /** @param {string} way @param {boolean} takesSources */
    const copied = async(way, takesSources)=>{
        const run = runner(await rig(9, way, { putOut: true, takesSources }));
        const stop = serveWhileWaiting(run.on.meanwhile);
        /** @type {number[]} */
        const answers = [];
        /** @type {string[]} */
        const pictures = [];
        /** What the GPU was asked to copy and draw. @type {string[]} */
        const made = [];
        try
        {
            const { device } = await device9(run);
            /** @param {number} usage @param {number} format @param {number} pool */
            const make = async(usage, format, pool)=>{
                /** @type {any} */
                const out = {};
                await run.call('CreateTexture', ()=>device.CreateTexture(32, 32, 1, usage, format,
                    pool, out), [out]);
                await run.call('GetSurfaceLevel', ()=>out.texture.GetSurfaceLevel(0, out), [out]);
                return out;
            };
            const system = await make(0, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM);
            const given = await make(0, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT);
            const other = await make(0, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT);
            const read = await make(0, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM);
            const target = await make(D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT);
            const alpha = await make(D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT);
            await fillLevel(run, system.texture, 'system', 0, 7, { size: 32 });
            await run.call('UpdateTexture', ()=>device.UpdateTexture(system.texture,
                given.texture));
            const small = { left: 4, top: 4, right: 20, bottom: 12 };
            /** @type {[string, () => number][]} */
            const copies = [
                ['StretchRect', ()=>device.StretchRect(given.surface, null, target.surface, null,
                    0)],
                ['StretchRect part', ()=>device.StretchRect(given.surface, small, target.surface,
                    small, 0)],
                ['StretchRect scaled', ()=>device.StretchRect(given.surface, small,
                    target.surface, null, 2)],
                ['StretchRect converted', ()=>device.StretchRect(given.surface, null,
                    alpha.surface, null, 0)],
                ['StretchRect to a texture', ()=>device.StretchRect(given.surface, null,
                    other.surface, null, 0)],
                ['UpdateSurface out of it', ()=>device.UpdateSurface(given.surface, null,
                    other.surface, null)],
                ['UpdateTexture out of it', ()=>device.UpdateTexture(given.texture,
                    other.texture)],
                ['GetRenderTargetData out of it', ()=>device.GetRenderTargetData(given.surface,
                    read.surface)],
            ];
            for (const [name, copy] of copies)
            {
                answers.push(await run.call(name, copy));
                for (const { surface } of [target, alpha])
                {
                    await run.call('GetRenderTargetData', ()=>device.GetRenderTargetData(surface,
                        read.surface));
                }
            }
            await run.call('Present', ()=>device.Present());
            await run.on.settle();
            made.push(...run.on.gpu.calls.map((/** @type {any} */ call)=>call.op)
                .filter((/** @type {string} */ name)=>/^(copyTexture|draw)/.test(name)));
            await run.look('end');
            assert.equal(given.texture.kept, !takesSources, `${way}: no copy made it a storage`);
        }
        finally
        {
            stop();
        }
        await turns(12);
        pictures.push(...run.on.textures.map(texture=>heldBy(texture).join(' ')));
        run.on.close();
        assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
        return { answers, pictures, made };
    };
    const expected = await copied('direct', false);
    assert.ok(expected.made.length >= 4, 'the GPU made the copies');
    assert.ok(expected.answers.includes(D3D_OK) && expected.answers.some(hr=>hr !== D3D_OK));
    for (const way of ['direct', 'held', 'ring'])
    {
        assert.deepEqual(await copied(way, true), expected, way);
    }
});

/**
 * Copies inside one texture and one surface: between faces, between levels, and a surface onto
 * itself beside and over what it is copied from. What the two targets then hold.
 *
 * @param {string} way @param {boolean} [inRust]
 */
async function copiedWithin(way, inRust = false){
    const run = runner(await rig(9, way, { rustTwin: inRust }));
    /** @type {string[]} */
    const refused = [];
    run.on.gpu.device.addEventListener('uncapturederror', (/** @type {any} */ event)=>
        void refused.push(event.error.message));
    const stop = serveWhileWaiting(run.on.meanwhile);
    /** @type {number[]} */
    const answers = [];
    try
    {
        const { device } = await device9(run);
        /** @param {(out: any) => number} make */
        const made = async make=>{
            /** @type {any} */
            const out = {};
            await run.call('Create', ()=>make(out), [out]);
            return out.surface ?? out.texture;
        };
        const target = [D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT];
        const system = await made(out=>device.CreateTexture(32, 32, 2, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.SYSTEMMEM, out));
        const flat = await made(out=>device.CreateTexture(32, 32, 2, ...target, out));
        const cube = await made(out=>device.CreateCubeTexture(32, 1, ...target, out));
        await fillLevel(run, system, 'system', 0, 7, { size: 32 });
        await fillLevel(run, system, 'system', 1, 9, { size: 16 });
        const levels = [];
        for (const level of [0, 1])
        {
            const from = await made(out=>system.GetSurfaceLevel(level, out));
            const into = await made(out=>flat.GetSurfaceLevel(level, out));
            await run.call('UpdateSurface', ()=>device.UpdateSurface(from, null, into, null));
            levels.push(into);
        }
        const faces = [];
        for (const face of [0, 1])
        {
            faces.push(await made(out=>cube.GetCubeMapSurface(face, 0, out)));
        }
        const small = { left: 2, top: 3, right: 12, bottom: 11 };
        const beside = { left: 14, top: 5, right: 24, bottom: 13 };
        const over = { left: 5, top: 6, right: 15, bottom: 14 };
        const within = { left: 1, top: 2, right: 11, bottom: 10 };
        for (const [from, rect, into, at] of [[levels[0], null, faces[0], null],
            [faces[0], small, faces[1], beside], [levels[0], small, levels[1], within],
            [levels[0], small, levels[0], beside], [levels[0], small, levels[0], over],
            [faces[1], beside, faces[1], small], [faces[1], null, faces[1], null]])
        {
            answers.push(await run.call('StretchRect', ()=>device.StretchRect(from, rect, into, at,
                0)));
        }
        await run.call('Present', ()=>device.Present());
        await run.look('end');
    }
    finally
    {
        stop();
    }
    await turns(12);
    const held = run.on.textures.map(texture=>heldBy(texture).join(' ')).sort();
    run.on.close();
    assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    assert.deepEqual(refused, [], `${way}: the GPU took it all`);
    return { answers, held };
}

test('copies between the faces and levels of one texture, and of a surface into itself, leave the'
    + ' same whoever draws', async()=>{
    const expected = await copiedWithin('direct');
    assert.ok(expected.answers.every(hr=>hr === D3D_OK), expected.answers.join());
    assert.equal(expected.held.filter(lines=>lines.length > 0).length, 2);
    for (const way of ['held', 'ring'])
    {
        for (const inRust of [false, true])
        {
            assert.deepEqual(await copiedWithin(way, inRust), expected,
                `${way}${inRust ? ', Rust' : ''}`);
        }
    }
});

/**
 * What a program reads of what the GPU drew, in every way there is: the back buffer and a target
 * of its own locked after a clear and before the present, again with nothing drawn between, after
 * it wrote there itself, and copied out to its memory. Each read's bytes, in order.
 *
 * @param {8 | 9} version @param {string} way @param {boolean} [inRust]
 */
async function readOfDrawn(version, way, inRust = false){
    const run = runner(await rig(version, way, { rustTwin: inRust }));
    const stop = serveWhileWaiting(run.on.meanwhile);
    /** @type {string[]} */
    const seen = [];
    try
    {
        // As each version's seam says it.
        const lockable = version === 9 ? { lockableBackBuffer: true }
            : { flags: D3DPRESENTFLAG.LOCKABLE_BACKBUFFER };
        const { device } = version === 9 ? await device9(run, lockable)
            : await device8(run, lockable);
        /** @param {(out: any) => number} make */
        const surfaceOf = async make=>{
            /** @type {any} */
            const out = {};
            await run.call('Create', ()=>make(out), [out]);
            return out.surface;
        };
        const format = PARAMETERS.backBufferFormat;
        const back = await surfaceOf(out=>(version === 9 ? device.GetBackBuffer(0, 0, 0, out)
            : device.GetBackBuffer(0, 0, out)));
        const own = await surfaceOf(out=>device.CreateRenderTarget(32, 32, format, true, out));
        const level = await surfaceOf(out=>{
            const hr = device.CreateTexture(32, 32, 1, D3DUSAGE.RENDERTARGET, format,
                D3DPOOL.DEFAULT, out);
            return hr === D3D_OK ? out.texture.GetSurfaceLevel(0, out) : hr;
        });
        const memory = await surfaceOf(out=>(version === 9
            ? device.CreateOffscreenPlainSurface(32, 32, format, D3DPOOL.SYSTEMMEM, out)
            : device.CreateImageSurface(32, 32, format, out)));
        /** @param {string} name @param {any} surface @param {number} flags @param {any} [rect] */
        const lock = async(name, surface, flags, rect = null)=>{
            /** @type {{ pBits?: any, Pitch?: any }} */
            const at = {};
            const hr = await run.call(name, ()=>surface.LockRect(at, rect, flags), [at]);
            seen.push(`${name} ${hr} ${hr !== D3D_OK || rect ? '' : createHash('sha1').update(run.on
                .memory.guest.snapshot(at.pBits, 32 * at.Pitch)).digest('hex').slice(0, 12)}`);
            return at;
        };
        /** @param {string} name @param {any} target */
        const copied = async(name, target)=>{
            const held = {};
            const hr = await run.call(name, ()=>(version === 9
                ? device.GetRenderTargetData(target, memory)
                : device.CopyRects(target, null, 0, memory, null, held)), [held]);
            applyMoves(run, held);
            seen.push(`${name} answered ${hr}`);
            await lock(name, memory, READONLY);
            await run.call('UnlockRect', ()=>memory.UnlockRect());
        };
        for (const [at, target] of [back, own, level].entries())
        {
            const which = ['back', 'own', 'level'][at];
            await run.call('SetRenderTarget', ()=>(version === 9 ? device.SetRenderTarget(0, target)
                : device.SetRenderTarget(target, null)));
            for (let frame = 0; frame < 2; frame++)
            {
                await run.call('BeginScene', ()=>device.BeginScene());
                await run.call('Clear', ()=>device.Clear(0, null, D3DCLEAR.TARGET,
                    0xff102030 + frame * 0x111111 + at, 1, 0));
                await run.call('EndScene', ()=>device.EndScene());
                await lock(`${which} drawn`, target, READONLY);
                await run.call('UnlockRect', ()=>target.UnlockRect());
                await lock(`${which} again`, target, READONLY);
                await run.call('UnlockRect', ()=>target.UnlockRect());
                const { pBits, Pitch } = await lock(`${which} to write`, target, 0,
                    { left: 4, top: 4, right: 12, bottom: 12 });
                // A target of the default pool that is a texture's cannot be locked at all.
                if (pBits)
                {
                    fillRows(run, pBits, Pitch, 8, 32, 140 + frame);
                }
                await run.call('UnlockRect', ()=>target.UnlockRect());
                await copied(`${which} copied`, target);
                await lock(`${which} written`, target, READONLY);
                await run.call('UnlockRect', ()=>target.UnlockRect());
                await run.call('Present', ()=>device.Present());
            }
        }
        await run.look('end');
    }
    finally
    {
        stop();
    }
    await turns(12);
    run.on.close();
    assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
    return seen;
}

test('what the GPU drew is what a program reads of it, locked or copied, whoever draws', async()=>{
    for (const version of /** @type {const} */ ([8, 9]))
    {
        const expected = await readOfDrawn(version, 'direct');
        assert.ok(new Set(expected).size > 8, expected.join('\n'));
        for (const way of ['held', 'ring'])
        {
            for (const inRust of [false, true])
            {
                assert.deepEqual(await readOfDrawn(version, way, inRust), expected,
                    `Direct3D ${version}, ${way}${inRust ? ', Rust' : ''}`);
            }
        }
    }
});

test('Direct3D 8: a managed texture copied into in the program\'s memory is drawn with as it is'
    + ' then, whoever draws', async()=>{
    /** @param {string} way @param {boolean} [inRust] */
    const drawn = async(way, inRust = false)=>{
        const run = runner(await rig(8, way, { rustTwin: inRust }));
        const stop = serveWhileWaiting(run.on.meanwhile);
        try
        {
            const { device, vertices, indices } = await device8(run);
            const texture = await makeTexture(run, device, 'managed', { levels: 1, seed: 3 });
            /** @type {any} */
            const from = {};
            /** @type {any} */
            const into = {};
            await run.call('GetSurfaceLevel', ()=>texture.GetSurfaceLevel(0, into), [into]);
            /** @type {any} */
            const told = {};
            into.surface.GetDesc(told);
            const { desc } = told;
            await run.call('CreateImageSurface', ()=>device.CreateImageSurface(desc.Width,
                desc.Height, desc.Format, from), [from]);
            await run.call('SetVertexShader', ()=>device.SetVertexShader(FVF_LIT));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, STRIDE));
            await run.call('SetIndices', ()=>device.SetIndices(indices, 0));
            await run.call('BeginScene', ()=>device.BeginScene());
            for (const [seed, rects, points] of /** @type {[number, any, any][]} */ ([
                [0, null, null], [50, null, null],
                [90, [{ left: 2, top: 1, right: 9, bottom: 7 }], [{ x: 3, y: 4 }]]]))
            {
                await drawQuad8(run, device, `before ${seed}`, texture, 0);
                /** @type {{ pBits?: any, Pitch?: any }} */
                const at = {};
                await run.call('LockRect', ()=>from.surface.LockRect(at, null, 0), [at]);
                fillRows(run, at.pBits, at.Pitch, desc.Height, desc.Width * 4, 7 + seed);
                await run.call('UnlockRect', ()=>from.surface.UnlockRect());
                const held = {};
                await run.call('CopyRects', ()=>device.CopyRects(from.surface, rects,
                    rects ? 1 : 0, into.surface, points, held), [held]);
                applyMoves(run, held);
            }
            await drawQuad8(run, device, 'last', texture, 0);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.look('end');
        }
        finally
        {
            stop();
        }
        await turns(12);
        const held = run.on.textures.map(texture=>heldBy(texture).join(' ')).sort();
        run.on.close();
        assert.deepEqual([...run.on.losses, ...run.on.memory.missed], [], way);
        return held;
    };
    const expected = await drawn('direct');
    assert.ok(expected.some(lines=>lines.length > 0));
    for (const way of ['held', 'ring'])
    {
        for (const inRust of [false, true])
        {
            assert.deepEqual(await drawn(way, inRust), expected, `${way}${inRust ? ', Rust' : ''}`);
        }
    }
});

test('ringPlay tells the draws from buffers nobody locked or wrote since the last', async()=>{
    for (const version of /** @type {const} */ ([8, 9]))
    {
        const run = runner(await rig(version, 'ring'));
        const { device } = version === 9 ? await device9(run) : await device8(run);
        /** @type {any} */
        const out = {};
        await run.call('CreateVertexBuffer', ()=>device.CreateVertexBuffer(4 * STRIDE,
            D3DUSAGE.DYNAMIC, FVF_LIT, D3DPOOL.DEFAULT, out), [out]);
        const { buffer } = out;
        const write = async()=>{
            /** @type {{ pBits?: any }} */
            const at = {};
            await run.call('Lock', ()=>buffer.Lock(0, 0, at, 0), [at]);
            writeVertices(run, at.pBits, 2);
            await run.call('Unlock', ()=>buffer.Unlock());
        };
        await write();
        await run.call('SetFVF', ()=>(version === 9 ? device.SetFVF(FVF_LIT)
            : device.SetVertexShader(FVF_LIT)));
        await run.call('SetStreamSource', ()=>(version === 9
            ? device.SetStreamSource(0, buffer, 0, STRIDE)
            : device.SetStreamSource(0, buffer, STRIDE)));
        await run.call('BeginScene', ()=>device.BeginScene());
        const draw = ()=>run.call('DrawPrimitive', ()=>device.DrawPrimitive(D3DPT.TRIANGLESTRIP,
            0, 2));
        ringPlay(true);
        try
        {
            for (const [writes, unfed] of [[true, 0], [false, 1], [false, 2], [true, 2]])
            {
                writes && await write();
                await draw();
                assert.equal(ringTally.unfed.vertices, unfed, `Direct3D ${version}`);
            }
        }
        finally
        {
            ringPlay(false);
            run.on.close();
        }
    }
});

test('of two updates of one part of a new texture before a draw, the last is what it holds',
    async()=>{
        for (const way of ['direct', 'held', 'ring'])
        {
            const run = runner(await rig(9, way));
            const { device, vertices, indices } = await device9(run);
            await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
            await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
            await run.call('SetIndices', ()=>device.SetIndices(indices));
            await run.call('BeginScene', ()=>device.BeginScene());
            /** @type {any[]} */
            const ends = [];
            for (const pool of [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT])
            {
                /** @type {{ texture?: any, surface?: any }} */
                const out = {};
                await run.call('CreateTexture', ()=>device.CreateTexture(16, 16, 1, 0,
                    D3DFMT.A8R8G8B8, pool, out), [out]);
                await run.call('GetSurfaceLevel', ()=>out.texture.GetSurfaceLevel(0, out), [out]);
                ends.push(out);
            }
            const [from, into] = ends;
            const rect = { left: 4, top: 4, right: 12, bottom: 12 };
            for (const texel of [0x11, 0x22])
            {
                /** @type {{ pBits?: any, Pitch?: any }} */
                const locked = {};
                await run.call('LockRect', ()=>from.texture.LockRect(0, locked, null, 0), [locked]);
                run.on.memory.guest.fill(locked.pBits, texel, 16 * locked.Pitch);
                await run.call('UnlockRect', ()=>from.texture.UnlockRect(0));
                await run.call('UpdateSurface', ()=>device.UpdateSurface(from.surface, rect,
                    into.surface, { x: 4, y: 4 }));
            }
            await drawQuad9(run, device, 'drawn', into.texture, 0);
            await run.call('EndScene', ()=>device.EndScene());
            await run.call('Present', ()=>device.Present());
            await run.look('end');
            await turns(12);
            const [texture] = run.on.textures;
            const [held] = [...(texture.levels ?? texture.blocks).values()];
            const bytes = held.bytes ?? held;
            run.on.close();
            assert.equal(bytes[(5 * 16 + 5) * 4], 0x22, way);
        }
    });

test('a texture written and drawn with, nothing of which came, is said once', async()=>{
    const run = runner(await rig(9, 'held', { unsaid: true, putOut: true }));
    const { device, vertices, indices } = await device9(run);
    await run.call('SetFVF', ()=>device.SetFVF(FVF_LIT));
    await run.call('SetStreamSource', ()=>device.SetStreamSource(0, vertices, 0, STRIDE));
    await run.call('SetIndices', ()=>device.SetIndices(indices));
    const written = await makeTexture(run, device, 'written', { levels: 1, seed: 4 });
    await run.call('BeginScene', ()=>device.BeginScene());
    for (const draw of ['one', 'two'])
    {
        await drawQuad9(run, device, draw, written, 0);
    }
    await run.call('EndScene', ()=>device.EndScene());
    await run.call('Present', ()=>device.Present());
    await run.look('end');
    run.on.close();
    assert.equal(run.on.losses.filter((/** @type {string} */ said)=>
        said.includes('none of it reached')).length, 1, run.on.losses.join());
});

/**
 * The transports' gate: seeded random programs whose twin plays as late as
 * it may (`held`) and as its rings' bells ring, every way held to the first --
 * every call the played device was given, with its bytes, in its order, every
 * answer and out-structure the program saw, and guest memory at every look.
 * A transport that loses, reorders, cuts or misreads a batch, an answer or a
 * write back parts here, whichever of its paths -- built in place, spilled, in
 * parts, waiting for room -- the record took. What the GPU was asked is held
 * to the device that draws itself by the scenarios above: in a program this
 * free, where among a look's submits an upload lands is the twin's own turns.
 */
test('seeded random Direct3D 9 programs give the played device the same through every transport,'
    + ' and answer the program the same', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        const found = await divergences(9, randomProgram(seed, 40),
            ['ring', 'ring, small'], {}, 'held', true);
        assert.deepEqual(found, [], `seed ${seed}:\n${found.join('\n')}`);
    }
});

test('the rings carry addresses, not bytes: every record of every scenario above went whole'
    + ' in one record, none waited for room, not even in a ring of 32 KiB', ()=>{
    // Summed over every run of the tests above in this file: run alone, this
    // one has nothing to look at and says so.
    for (const way of ['ring', 'ring, small'])
    {
        const paths = ringPaths.get(way);
        assert.ok(paths && paths.records > 0, `${way}: the ways through the rings ran before this`);
        assert.equal(paths.parts + paths.waited, 0,
            `${way}: none went as parts or waited for room`);
    }
});

test('Rust seeded texture coverage', async()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        await sameTextures(seed, { rustTwin: true, refuses: 1 + seed % 4 });
        await sameTextures(seed, { rustTwin: true, putOut: true });
    }
});
