/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 10 device's command ring, the host's side: the device's block
 * in guest memory (`shadow.js`'s layout, of which this uses the ring's words,
 * the host's flag and the lock), the ring after it, and the reader that
 * makes what the guest's routines (`d3d10-inguest.js`) wrote, in order, on
 * the device -- one call, `commands`, for a run, which a recording sends as
 * one call and its twin plays as the same calls.
 *
 * The host makes the ring's calls on its way into any method of its own
 * (`sync`): a call the program made after them then meets them made. And
 * before a count is read or lowered on the host, since a record may name the
 * object.
 */

import { commandWord, walkWords, wordBase } from '../d3d8/commands.js';
import { NumberList } from '../internal/number-list.js';
import { SpanWords } from '../internal/span-words.js';
import { createCommandReader, deviceLock, placeCommandRing } from './shadow.js';
import { COMMAND, D3D10_RING_BYTES, FLAG_SLOW_PATH, SHADOW } from './block.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';

const PAGE = 4096;

/**
 * Byte offsets within a dynamic buffer's block (`d3d10-inguest.js`,
 * `BufferMap`): the host's flag, the device's block, the storage the buffer
 * is on, its length, the map the guest holds (its type, 0 for none); then its
 * storages, which a DISCARD takes in turn: how many, the bytes from one to the
 * next, the number of the one it is on, how often the guest moved it, how many
 * of those moves the host has played, and how often the next was not free. They
 * lie in chunks, whose addresses come last: number 0 in the first, and from
 * 2^(n-1) on in the n-th after it, so that each doubles what there is.
 */
export const BUFFER10 = Object.freeze({
    FLAGS: 0, DEVICE: 4, CURRENT: 8, LENGTH: 12, MAPPED: 16, COUNT: 20, STRIDE: 24, AT: 28,
    MOVES: 32, PLAYED: 36, WANTED: 40, CHUNKS: 44, MOST_CHUNKS: 17, SIZE: 44 + 17 * 4,
});

/**
 * What a device has bound, in its block after the ring's words (`d3d10-inguest.js`): the turn,
 * which the host moves on where a call of its own may have bound anything else, and with it every
 * entry goes out of date at once; the references a getter took and could not hand out, which the
 * host gives back; an entry each place - its word and the turn it was written in -, and the words
 * beside them.
 */
export const BOUND10 = Object.freeze({
    TURN: 6144, OWED: 6148, ENTRIES: 6160, STREAM_WORDS: 10264, INDEX_WORDS: 10392,
    BLEND_WORDS: 10400, STENCIL_WORD: 10420, VIEWPORT_WORDS: 10424, SCISSOR_WORDS: 10808,
    OWED_LIST: 11064, END: 11064 + 129 * 4,
    STAGES: { VS: 0, PS: 160, GS: 320 }, CONSTANTS: 1, SAMPLERS: 16, RESOURCES: 32,
    LAYOUT: 480, TOPOLOGY: 481, INDICES: 482, RASTERIZER: 483, BLEND: 484, DEPTH_STATE: 485,
    VIEWPORTS: 486, SCISSORS: 487, STREAMS: 488, TARGETS: 504, DEPTH_VIEW: 512, COUNT: 513,
    /** What a shader's view has beside its pointer where only shaders can bind its resource: no
     * target or unordered view of it unbinds this one. */
    PLAIN_VIEW: 1,
});
const STREAM_PLACES = 16;
const TARGET_PLACES = 8;

/**
 * Of each getter of what is bound that the host makes: where its pointers go among the entries, by
 * its arguments, and the words that go with them - the argument each goes through and its place.
 *
 * @typedef {{ runs: (args: readonly number[]) => [entry: number, count: number, out: number][],
 *     words?: (args: readonly number[]) => [out: number, at: number, step: number, count: number][]
 *     }} BoundGetter
 */
/** @type {Map<string, BoundGetter>} */
const BOUND_GETTERS = new Map();
for (const [stage, first] of Object.entries(BOUND10.STAGES))
{
    BOUND_GETTERS.set(`${stage}GetShader`, { runs: ([out])=>[[first, 1, out]] });
    for (const [name, at, places] of /** @type {[string, number, number][]} */ ([
        ['ConstantBuffers', BOUND10.CONSTANTS, 14], ['Samplers', BOUND10.SAMPLERS, 16],
        ['ShaderResources', BOUND10.RESOURCES, 128]]))
    {
        BOUND_GETTERS.set(`${stage}Get${name}`, { runs: ([start, count, out])=>
            [[first + at + start, Math.min(count, places - start), out]] });
    }
}
BOUND_GETTERS.set('IAGetInputLayout', { runs: ([out])=>[[BOUND10.LAYOUT, 1, out]] });
BOUND_GETTERS.set('RSGetState', { runs: ([out])=>[[BOUND10.RASTERIZER, 1, out]] });
BOUND_GETTERS.set('IAGetVertexBuffers', {
    runs: ([start, count, out])=>[[BOUND10.STREAMS + start,
        Math.min(count, STREAM_PLACES - start), out]],
    words: ([start, count, , strides, offsets])=>[
        [strides, BOUND10.STREAM_WORDS + start * 8, 8, Math.min(count, STREAM_PLACES - start)],
        [offsets, BOUND10.STREAM_WORDS + start * 8 + 4, 8,
            Math.min(count, STREAM_PLACES - start)]] });
BOUND_GETTERS.set('IAGetIndexBuffer', { runs: ([out])=>[[BOUND10.INDICES, 1, out]],
    words: ([, format, offset])=>[[format, BOUND10.INDEX_WORDS, 4, 1],
        [offset, BOUND10.INDEX_WORDS + 4, 4, 1]] });
BOUND_GETTERS.set('OMGetRenderTargets', { runs: ([count, views, depth])=>[
    ...views === 0 ? [] : /** @type {[number, number, number][]} */ (
        [[BOUND10.TARGETS, Math.min(count, TARGET_PLACES), views]]),
    ...depth === 0 ? [] : /** @type {[number, number, number][]} */ (
        [[BOUND10.DEPTH_VIEW, 1, depth]])] });
BOUND_GETTERS.set('OMGetBlendState', { runs: ([out])=>[[BOUND10.BLEND, 1, out]],
    words: ([, factor, mask])=>[[factor, BOUND10.BLEND_WORDS, 4, 4],
        [mask, BOUND10.BLEND_WORDS + 16, 4, 1]] });
BOUND_GETTERS.set('OMGetDepthStencilState', { runs: ([out])=>[[BOUND10.DEPTH_STATE, 1, out]],
    words: ([, reference])=>[[reference, BOUND10.STENCIL_WORD, 4, 1]] });

/** The host's calls that bind nothing: after any other, what the block has bound is out of date. */
const BINDS_NOTHING = new RegExp('Get|^(Present1?|Draw\\w*|Dispatch\\w*|Map|Unmap|Copy\\w+|Begin'
    + '|End|Update\\w+|Clear(RenderTarget|DepthStencil|Unordered)\\w+|Generate\\w+|Resolve\\w+'
    + '|Flush|SetPrivateData\\w*)$');
/** @param {string} name  a method's of the interface the host makes it for */
export const mayBind = name=>!BINDS_NOTHING.test(name);

/**
 * How many storages a buffer may be given: past it, its DISCARDs trap. It needs one for each
 * DISCARD between two plays of the ring, which for constants of some hundred bytes is hundreds:
 * as many as lie in `SMALL_BYTES`, or 32 of a larger one while they lie in `LARGE_BYTES`.
 * @param {number} stride
 */
export const mostStorages = stride=>Math.min(2 ** (BUFFER10.MOST_CHUNKS - 1), Math.max(1,
    Math.floor(SMALL_BYTES / stride), Math.min(32, Math.floor(LARGE_BYTES / stride))));
const SMALL_BYTES = 1024 * 1024;
const LARGE_BYTES = 4 * 1024 * 1024;

/** From one storage of a buffer to the next: aligned as a map's address is.
 * @param {number} length */
const strideOf = length=>Math.ceil(length / 16) * 16;

/** D3D10_MAP_WRITE_DISCARD and D3D10_MAP_WRITE_NO_OVERWRITE. */
const MAP_WRITE_DISCARD = 4;
const MAP_WRITE_NO_OVERWRITE = 5;

/**
 * @typedef {Object} RingMemory
 * @property {() => number} [pumpMemory]  answer page requests of a lock holder
 * @property {import('../remote/read-back.js').Outside} [outsideFrames]  the memory layer's
 * @property {import('../../../system/port.js').Port} guest
 * @property {(address: number, length: number) => void} [unpinRun]  lets go of one placed
 * @property {() => WebAssembly.Memory | null} [ringMemory]  the memory the RAM is a part of
 * @property {(address: number, length: number) => number} [placedRun]  where one lies, or -1
 * @property {() => Uint8Array | null} [sharedMemory]  the RAM shared, from address 0
 */

/**
 * What a ring counts: the plays of it on the host's way into its own
 * methods and their time, and why a dynamic buffer's maps reached the host
 * -- a map that is not a write the guest makes, a buffer mapped already, a
 * DISCARD that found no storage free (given as many more as it has, or at the
 * cap, the largest buffer held at it), or otherwise (the device held, the
 * host's flag). `storages` and `storageBytes`: how many were given, and the
 * memory of them.
 *
 * `left`: how a routine's finding the device's lock taken ended: it had it by waiting, or went to
 * the host, past a routine's hold or the host's.
 *
 * @typedef {{ syncs: number, drained: number, syncMs: number, left: { held: number, host: number,
 *     waited: number }, maps: { type: number, mapped: number,
 *     added: number, capped: number, largest: number, otherwise: number,
 *     storages: number, storageBytes: number } }} RingCounters
 */

/**
 * @param {Object} deps
 * @param {(bytes: number) => number} deps.allocate  guest memory, 0 when there is none
 * @param {(address: number) => void} [deps.free]  where it goes back (`close`)
 * @param {RingMemory} deps.memory
 * @param {any} deps.device  the device whose calls the records are
 * @param {(pointer: number) => any} deps.objectAt  what a pointer the guest passed is
 * @param {(detail: string) => void} deps.refuse
 * @param {number} [deps.ringBytes]
 * @returns {{ address: () => number, slow: (raised: boolean) => void, sync: () => number,
 *     drain: (least: number) => boolean,
 *     taken: () => number, counters: () => RingCounters,
 *     attachBuffer: (buffer: any, mapped: boolean) => number,
 *     hostMap: (buffer: any, type: number) => number,
 *     hostUnmap: (buffer: any) => boolean, released: (buffer: any) => void,
 *     bound: () => void, forget: (pointers: Iterable<number>) => void,
 *     note: (name: string, args: readonly number[]) => void,
 *     close: () => void } | null}
 *     null where there is no memory for one
 */
export function createDeviceRing(deps){
    const { memory, device, objectAt, refuse } = deps;
    const { guest } = memory;
    const ringBytes = deps.ringBytes ?? D3D10_RING_BYTES;
    // Pages of their own: a write near translated code drops what the
    // translator made of it, and the routines write the block every call.
    /** The heap's blocks, as the heap gave them (`close`). @type {number[]} */
    const spans = [];
    /** The device let go of, and its memory given back. */
    let over = false;
    let closed = false;
    let taking = false;
    /** @param {number} bytes */
    const pages = bytes=>{
        const span = deps.allocate(bytes + PAGE);
        if (span !== 0)
        {
            spans.push(span);
        }
        // Unsigned, as the guest reads it back: past 2 GB the alignment's
        // signed result is another number for the same page.
        return span === 0 ? 0 : ((span + PAGE - 1) & ~(PAGE - 1)) >>> 0;
    };
    const block = pages(BOUND10.END);
    const ring = block === 0 ? 0 : pages(ringBytes);
    if (block === 0 || ring === 0)
    {
        spans.forEach(span=>deps.free?.(span));
        return null;
    }
    guest.fill(block, 0, BOUND10.END);
    // The entries, all zeros, are of no turn.
    guest.set32(block + BOUND10.TURN, 1);
    placeCommandRing(block, ring, guest, ringBytes);
    // The records where they lie: every call they hold is made before the
    // guest runs again and before the reader zeroes the ring, and what a call
    // keeps it copies (`kept` in the command set).
    /** The lists the objects each run names go into, the device's own (`commandObjects`). */
    const runObjects = /** @type {any[][]} */ ([]);
    const reader = createCommandReader({
        block,
        ring,
        bytes: ringBytes,
        guest: guest,
        shared: memory.sharedMemory, placedRun: memory.placedRun,
        unpinRun: memory.unpinRun, ringMemory: memory.ringMemory, marks: SHADOW.READER,
        take: records=>{
            let made = 0;
            for (let rest = records; rest.byteLength > 0;)
            {
                const objects = D3D10_COMMANDS.commandObjects(rest, objectAt, noteUnmap,
                    runObjects);
                const end = D3D10_COMMANDS.walkedBytes();
                if (end === rest.byteLength)
                {
                    return made + device.commands(rest, objects);
                }
                if (end > 0)
                {
                    // cold: a copy's, some tens in a frame of thousands of records.
                    made += device.commands(rest.subarray(0, end), objects);
                }
                const copied = copy(rest, end);
                if (copied === 0)
                {
                    refuse('a record of no call the ring carries');
                    break;
                }
                made++;
                // cold: the same.
                rest = rest.subarray(end + copied);
            }
            return made;
        },
        refuse,
    });

    /**
     * Each dynamic buffer's block, the storage the host last took an unmap of - the guest may
     * move the buffer off those before it - and how many of its asks for another were answered.
     *
     * `owed` and `kept`: since it was last given storages, how many of those before them are still
     * to be read, and how many were and are kept from it (`addStorages`).
     *
     * @type {WeakMap<object, { block: number, last: number, wanted: number, owed: number,
     *     kept: number }>}
     */
    const buffers = new WeakMap();
    /**
     * Every buffer's block, those with no storage of their own included.
     *
     * @type {WeakMap<object, number>}
     */
    const blocks = new WeakMap();
    /** Blocks are carved out of pages of their own. */
    let pool = { at: 0, left: 0 };
    /** Those of buffers that went, for the next one's. @type {number[]} */
    const spare = [];
    /** Buffers let go of, their blocks given back once the ring is played. @type {any[]} */
    const leaving = [];
    /** @param {number} address */
    const read = guest.u32;
    const write = guest.set32;
    /**
     * The storages buffers moved off, in the order they did, until the side that draws has read
     * what was written there: a buffer and a storage each, from `read` on. It reads in that order
     * too, so the first it has not read ends a look.
     */
    const left = { buffers: /** @type {any[]} */ ([]), storages: new NumberList(), first: 0 };
    /**
     * An unmap onto `storage` lets go of the storage the buffer was on before: the guest moved
     * off it, and nothing after the unmap writes it.
     *
     * @param {any} buffer @param {{ block: number, last: number }} held @param {number} storage
     */
    const moveOnto = (buffer, held, storage)=>{
        if (storage === held.last)
        {
            return;
        }
        left.buffers.push(buffer);
        left.storages.push(held.last);
        held.last = storage;
    };
    /** One more of a buffer's storages free, as its turn comes. @param {any} held */
    const turnFree = held=>{
        held.kept++;
        if (held.owed === 0 || --held.owed === 0)
        {
            write(held.block + BUFFER10.PLAYED,
                read(held.block + BUFFER10.PLAYED) + held.kept >>> 0);
            held.kept = 0;
        }
    };
    /** Those read by now, which a DISCARD may take as their turn comes. */
    const freeRead = ()=>{
        const { buffers: of, storages } = left;
        while (left.first < of.length)
        {
            const buffer = of[left.first];
            const held = buffers.get(buffer);
            if (held && buffer.GetStorageUnread(storages.at(left.first)))
            {
                break;
            }
            held && turnFree(held);
            of[left.first++] = null;
        }
        if (left.first === of.length)
        {
            of.length = left.first = 0;
            storages.clear();
        }
    };
    /** @param {any} buffer */
    const giveBack = buffer=>{
        const at = blocks.get(buffer);
        if (at !== undefined)
        {
            spare.push(at);
            blocks.delete(buffer);
            buffers.delete(buffer);
        }
    };
    const unmapSlot = D3D10_COMMANDS.commandSlot('Buffer.Unmap');
    /** @param {number} slot @param {(index: number) => number} arg  a record of a run */
    const noteUnmap = (slot, arg)=>{
        const buffer = slot === unmapSlot ? objectAt(arg(0)) : null;
        const held = buffer ? buffers.get(buffer) : undefined;
        if (held)
        {
            moveOnto(buffer, held, arg(1));
        }
    };
    const copySlot = D3D10_COMMANDS.commandSlot('CopySubresourceRegion');
    const wholeSlot = D3D10_COMMANDS.commandSlot('CopyResource');
    const near = new SpanWords();
    /**
     * A copy, which is the device's own call, between two runs of the rest: what it may not do is
     * for the device to say, and the twin has it as any call made on the host.
     *
     * @param {import('../internal/guest-span.js').ByteSource} records
     * @param {number} from  the record's first byte in them
     * @returns {number} its bytes, 0 where it is none
     */
    const copy = (records, from)=>{
        const all = walkWords(records, near);
        const at = wordBase(records) + from / 4;
        const slot = commandWord(all, at);
        const given = (/** @type {number} */ index)=>commandWord(all, at + COMMAND.ARGS / 4 + index);
        const bytes = commandWord(all, at + COMMAND.BYTES / 4);
        if (slot === wholeSlot)
        {
            device.CopyResource(objectAt(given(0)), objectAt(given(1)));
            return bytes;
        }
        if (slot !== copySlot)
        {
            return 0;
        }
        // cold: a copy's own, which a recording keeps till it is sent.
        const box = given(7) === 0 ? null : { left: given(8), top: given(9), front: given(10),
            right: given(11), bottom: given(12), back: given(13) };
        device.CopySubresourceRegion(objectAt(given(0)), given(1), given(2), given(3), given(4),
            objectAt(given(5)), given(6), box);
        return bytes;
    };
    /** @type {RingCounters} */
    const counted = { syncs: 0, drained: 0, syncMs: 0, left: { held: 0, host: 0, waited: 0 },
        maps: { type: 0, mapped: 0, added: 0, capped: 0, largest: 0, otherwise: 0, storages: 0,
            storageBytes: 0 } };
    /**
     * As many more storages as a buffer has, and the next of them its next. Those it had come after
     * all the new in their turn, and not in the order they were left: none is free before every
     * one of them is read.
     *
     * @param {any} buffer @param {any} held
     */
    const addStorages = (buffer, held)=>{
        const at = held.block;
        const count = read(at + BUFFER10.COUNT);
        const stride = read(at + BUFFER10.STRIDE);
        const more = Math.min(count, mostStorages(stride) - count);
        const base = more > 0 ? buffer.AddStorages(more, stride) : 0;
        if (base === 0)
        {
            counted.maps.capped++;
            counted.maps.largest = Math.max(counted.maps.largest, read(at + BUFFER10.LENGTH));
            return;
        }
        counted.maps.added++;
        counted.maps.storages += more;
        counted.maps.storageBytes += more * stride;
        hold();
        try
        {
            const free = count - usedOf(at);
            write(at + BUFFER10.PLAYED, read(at + BUFFER10.PLAYED) - free >>> 0);
            held.kept += free;
            held.owed = count - held.kept;
            write(at + BUFFER10.AT, count - 1);
            write(at + BUFFER10.CHUNKS + (32 - Math.clz32(count)) * 4, base);
            write(at + BUFFER10.COUNT, count + more);
        }
        finally
        {
            letGo();
        }
    };
    /** Whether a storage of a buffer's is free for its next DISCARD. @param {number} at  its block */
    const roomFor = at=>usedOf(at) < read(at + BUFFER10.COUNT);
    /** How many of them are not: the one it is on, and those not read or kept. @param {number} at */
    const usedOf = at=>read(at + BUFFER10.MOVES) - read(at + BUFFER10.PLAYED) + 1 >>> 0;
    /** The buffer put on the next of its storages, as `mapStorage` puts it. @param {number} at */
    const moveOn = at=>{
        const next = (read(at + BUFFER10.AT) + 1) % read(at + BUFFER10.COUNT);
        // The first of a chunk has its address there.
        write(at + BUFFER10.CURRENT, (next & (next - 1)) === 0
            ? read(at + BUFFER10.CHUNKS + (32 - Math.clz32(next)) * 4)
            : read(at + BUFFER10.CURRENT) + read(at + BUFFER10.STRIDE));
        write(at + BUFFER10.AT, next);
        write(at + BUFFER10.MOVES, read(at + BUFFER10.MOVES) + 1 >>> 0);
    };
    // The device's lock, taken for the host while it reads the ring: a
    // routine on another executor may be writing a record.
    const { hold, letGo, whenFree } = deviceLock(guest,
        ()=>(closed ? 0 : block + SHADOW.HELD), refuse, memory.pumpMemory, memory.outsideFrames);
    /** The head after the last look at the ring: one further on, a routine bound since. */
    let headSeen = 0;
    /** References a getter in the guest took for a call that became the host's, given back. */
    const payOwed = ()=>{
        const count = read(block + BOUND10.OWED);
        if (count === 0)
        {
            return;
        }
        // cold: an object whose last reference went on another thread as it was handed out.
        const owed = Array.from({ length: count }, (_, at)=>
            read(block + BOUND10.OWED_LIST + at * 4));
        write(block + BOUND10.OWED, 0);
        owed.forEach(pointer=>pointer !== 0 && objectAt(pointer)?.release());
    };
    const entriesAt = block + BOUND10.ENTRIES;
    const entries = new Uint32Array(BOUND10.COUNT * 2);
    const entryBytes = new Uint8Array(entries.buffer);
    const syncNow = ()=>{
        if (closed)
        {
            return 0;
        }
        const from = performance.now();
        const outer = !taking;
        hold();
        try
        {
            taking = true;
            reader.take();
        }
        finally
        {
            taking = !outer;
            if (outer)
            {
                leaving.forEach(giveBack);
                leaving.length = 0;
                freeRead();
            }
            // A device let go of inside a take is over once that is.
            closed = over && outer;
            headSeen = read(block + SHADOW.COMMAND_HEAD);
            letGo();
            counted.syncs++;
        }
        outer && payOwed();
        const spent = performance.now() - from;
        counted.syncMs += spent;
        if (closed)
        {
            reader.close();
            spans.splice(0).forEach(span=>deps.free?.(span));
        }
        return spent;
    };
    return {
        address: ()=>block,
        /** A call the host makes binds something, or may: no getter answers of what was before. */
        bound(){
            closed || write(block + BOUND10.TURN, (read(block + BOUND10.TURN) + 1 >>> 0) || 1);
        },
        /**
         * An object went with its interfaces: another may have one of its pointers next, and is
         * not what was bound.
         *
         * @param {Iterable<number>} pointers
         */
        forget(pointers){
            if (closed)
            {
                return;
            }
            guest.snapshot(entriesAt, entryBytes.length, entryBytes);
            for (const pointer of pointers)
            {
                for (let at = entries.indexOf(pointer); at >= 0;
                    at = entries.indexOf(pointer, at + 1))
                {
                    (at & 1) === 0 && write(entriesAt + at * 4 + 4, 0);
                }
            }
        },
        /**
         * What a getter the host made handed out, for the guest's to hand out next; nothing where a
         * routine has written a record since the ring was played for it.
         *
         * @param {string} name @param {readonly number[]} args  as the program gave them
         */
        note(name, args){
            const getter = BOUND_GETTERS.get(name);
            if (closed || getter === undefined)
            {
                return;
            }
            const words = getter.words?.(args) ?? [];
            hold();
            try
            {
                if (read(block + SHADOW.COMMAND_HEAD) !== headSeen
                    || words.some(([out])=>out === 0))
                {
                    return;
                }
                const turn = read(block + BOUND10.TURN);
                for (const [out, to, step, count] of words)
                {
                    for (let at = 0; at < count; at++)
                    {
                        write(block + to + at * step, read(out + at * 4));
                    }
                }
                for (const [entry, count, out] of getter.runs(args))
                {
                    if (out === 0)
                    {
                        continue;
                    }
                    for (let at = 0; at < count; at++)
                    {
                        const to = entriesAt + (entry + at) * 8;
                        write(to, read(out + at * guest.pointerSize));
                        write(to + 4, turn);
                    }
                }
            }
            finally
            {
                letGo();
            }
        },
        /**
         * The host's flag raised or lowered: raised, every routine leaves its
         * call to the host -- while a Direct3D 11 context draws as Direct3D
         * 10, whose calls of 11 are to do nothing.
         *
         * @param {boolean} raised
         */
        slow(raised){
            write(block + SHADOW.FLAGS, raised ? FLAG_SLOW_PATH : 0);
            this.bound();
        },
        /**
         * A buffer's block, made before the buffer is published: for one
         * whose bytes live in guest memory (a dynamic buffer the program
         * writes) what the guest's map and unmap read and write, for any
         * other what its whole updates in the guest read (`updateBuffer`).
         *
         * @param {any} buffer
         * @param {boolean} mapped  whether the guest maps it (dynamic, written by the CPU)
         * @returns {number} the block, 0 for none
         */
        attachBuffer(buffer, mapped){
            // A buffer the guest does not map has a block for its updates
            // alone: no storage, so its maps stay the host's.
            const base = mapped ? buffer.base : 0;
            const length = mapped ? buffer.length : buffer.desc?.ByteWidth;
            const own = mapped && typeof base === 'number';
            if (typeof base !== 'number' || typeof length !== 'number')
            {
                return 0;
            }
            let at = spare.pop() ?? 0;
            if (at === 0 && pool.left < BUFFER10.SIZE)
            {
                const page = pages(PAGE);
                pool = { at: page, left: page === 0 ? 0 : PAGE };
                if (page === 0)
                {
                    return 0;
                }
            }
            if (at === 0)
            {
                at = pool.at;
                pool = { at: at + BUFFER10.SIZE, left: pool.left - BUFFER10.SIZE };
            }
            const words = new Uint32Array(BUFFER10.SIZE >>> 2);
            words[BUFFER10.DEVICE >>> 2] = block;
            words[BUFFER10.CURRENT >>> 2] = base;
            words[BUFFER10.LENGTH >>> 2] = length;
            words[BUFFER10.COUNT >>> 2] = own ? 1 : 0;
            words[BUFFER10.STRIDE >>> 2] = strideOf(length);
            words[BUFFER10.CHUNKS >>> 2] = base;
            guest.setBytes(at, new Uint8Array(words.buffer));
            blocks.set(buffer, at);
            if (own)
            {
                buffers.set(buffer, { block: at, last: base, wanted: 0, owed: 0, kept: 0 });
            }
            return at;
        },
        /**
         * A buffer whose last reference went, the program's and the device's: what the ring
         * holds of it is made, and its block is the next one's.
         *
         * @param {any} buffer
         */
        released(buffer){
            if (closed || !blocks.has(buffer))
            {
                return;
            }
            leaving.push(buffer);
            if (!taking)
            {
                syncNow();
            }
        },
        /**
         * A DISCARD or a NO_OVERWRITE the host is asked for, made as the routine makes it: with the
         * ring played, the lock its own, and for a DISCARD with no storage free as many more as
         * the buffer has: some may be free again by now, which says nothing, as the routine ran out
         * of them before the host played the ring (`WANTED`).
         *
         * @param {any} buffer @param {number} type
         * @returns {number} the storage it is on, 0 for a map that is the device's to make
         */
        hostMap(buffer, type){
            const held = buffers.get(buffer);
            if (!held)
            {
                return 0;
            }
            const { block: at } = held;
            const discard = type === MAP_WRITE_DISCARD;
            const wanted = read(at + BUFFER10.WANTED);
            const ran = wanted !== held.wanted;
            held.wanted = wanted;
            if (!discard && type !== MAP_WRITE_NO_OVERWRITE)
            {
                counted.maps.type++;
                return 0;
            }
            if (read(at + BUFFER10.MAPPED) !== 0)
            {
                counted.maps.mapped++;
                return 0;
            }
            if (!discard || !ran)
            {
                counted.maps.otherwise++;
            }
            else
            {
                addStorages(buffer, held);
            }
            if (read(block + SHADOW.FLAGS) !== 0 || (discard && !roomFor(at)))
            {
                return 0;
            }
            hold();
            try
            {
                discard && moveOn(at);
                write(at + BUFFER10.MAPPED, type);
                return read(at + BUFFER10.CURRENT);
            }
            finally
            {
                letGo();
            }
        },
        /**
         * An unmap the host takes of a map the guest made, its ring full when
         * it unmapped: made here, as the ring's record would have made it.
         *
         * @param {any} buffer
         * @returns {boolean} whether it was the guest's map
         */
        hostUnmap(buffer){
            const held = buffers.get(buffer);
            const type = held ? read(held.block + BUFFER10.MAPPED) : 0;
            if (!held || type === 0)
            {
                return false;
            }
            hold();
            try
            {
                const storage = read(held.block + BUFFER10.CURRENT);
                write(held.block + BUFFER10.MAPPED, 0);
                moveOnto(buffer, held, storage);
                buffer.UnmapStorage(storage, type);
            }
            finally
            {
                letGo();
            }
            return true;
        },
        /**
         * The ring played once `least` bytes of records wait in it, at no call of the program's:
         * between the engine's turns, as of Direct3D 8 and 9 (`shadow.js`), so that the graphics
         * worker has a frame in parts as the program builds it. Not while a routine holds the
         * device: the next turn looks again.
         *
         * @param {number} least @returns {boolean} whether it was played
         */
        drain(least){
            if (closed || taking || reader.waiting() < least)
            {
                return false;
            }
            const played = whenFree(syncNow);
            counted.drained += played ? 1 : 0;
            return played;
        },
        /** The guest's records made; how many milliseconds it took. @returns {number} */
        sync: syncNow,
        /**
         * The device's last reference went: the ring is played to its end and its memory goes
         * back, a routine of another thread out of it by the lock.
         */
        close(){
            over = true;
            if (!taking)
            {
                syncNow();
            }
        },
        counters: ()=>({ ...counted, syncMs: Math.round(counted.syncMs),
            left: closed ? counted.left : { held: read(block + SHADOW.LEFT_HELD),
                host: read(block + SHADOW.LEFT_HOST), waited: read(block + SHADOW.HELD_WAITED) },
            maps: { ...counted.maps, unread: left.buffers.length - left.first } }),
        taken: ()=>reader.taken(),
    };
}
