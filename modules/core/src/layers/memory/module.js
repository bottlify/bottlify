/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Access, RegionKind, createRegionMap } from './internal/regions.js';
import { guestFault } from './internal/faults.js';
import { createAccessors } from './internal/accessors.js';
import { createPageHolds } from './internal/page-holds.js';
import { untilTouched } from './internal/first-touch.js';
import { DwordReader } from './internal/reader.js';
import { WRITER_COLUMNS, WRITER_COUNTS, WRITER_ROWS, createWriterAccount } from './internal/writers.js';
import { createPort } from '../../system/port.js';
import { wholeAddress } from '../../system/address.js';

/** @typedef {import('../../system/port.js').Port} Port */

/** What a region permits, by its number in the published layout. */
const ACCESSES = Object.values(Access);

/**
 * memory - the guest address space: what is mapped, who may touch it, and typed
 * access to it.
 *
 * Sits on cpu because that is where the raw bytes are; everything above should
 * come through here rather than poking physical memory directly, so that an
 * unmapped or wrongly-permitted access is an error instead of a silent write.
 */

/**
 * The layout as published: name as a dictionary id, base, size, and access
 * as its index in `Access`. A program of this era maps a few hundred images
 * and stacks; the rows past that are not published, and `regions` in the
 * diagnostics says how many there really are.
 */
export const REGION_COLUMNS = ['name', 'base', 'size', 'access'];
const REGION_ROWS = 1024;

/**
 * What this layer publishes as numbers. Both are the frame's rather than the
 * run's: which host call wrote most into the guest during the frame that just
 * closed, and how much. The run's totals are in the writers table, which is
 * cumulative.
 */
export const MEMORY_COUNTERS = ['frameWriter', 'frameWriterBytes'];

/**
 * @param {any} machine @param {import('../cpu/internal/watched-thread.js').Watched} thread
 * @returns {{ end: () => void } | null}
 */
const followedOn = (machine, thread)=>(machine.watchThread?.(thread) === true
    ? lettingGo(machine, thread) : null);
/** @param {any} machine @param {import('../cpu/internal/watched-thread.js').Watched} thread */
const lettingGo = (machine, thread)=>({ end: ()=>machine.unwatchThread(thread) }); // cold: too.

/** The empty answer `readBytes`/`window` give once this instance is disposed. */
const EMPTY = new Uint8Array(0);

/** A frame of the guest's space, what the RAM backs and is given back by (`roadmap/mmu.md`). */
const FRAME = 0x10000;


/**
 * Whether a pointer is a quadword: 8 bytes in a 64-bit process, 4 in a 32-bit
 * one; any other width is a caller's mistake, refused rather than guessed.
 *
 * @param {number} bytes
 */
const pointerWide = bytes=>{
    if (bytes !== 4 && bytes !== 8)
    {
        throw new Error(`memory: a pointer is 4 or 8 bytes, not ${bytes}`);
    }
    return bytes === 8;
};

/**
 * Whether `bytes` at `address` lie inside a shared view of the RAM: an address
 * past it - a space's past 4 GiB, where the view may not reach - goes by
 * the accessors, never by an index that `>>>` wrapped onto another word. In elements: the
 * bytes of a RAM of 2 GiB are a number V8 makes on the heap at each ask.
 *
 * @param {Int32Array | BigInt64Array} view @param {number} address @param {number} bytes
 */
const within = (view, address, bytes)=>
    (wholeAddress(address) + bytes) / view.BYTES_PER_ELEMENT <= view.length;

/** Where a quadword pointer is put together before it is written in one store. */
const pointerBytes = new Uint8Array(8);
const pointerScratch = new DataView(pointerBytes.buffer);

/** The memory layer's module for one graph; see `bringLayers`. */
export function createMemoryModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the region map and the writer account belong to the
     * closure `create()` returns, so a second instance in one realm cannot
     * take the first one's layout.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'memory',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['cpu', 'log']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            // The module contract describes an API as an open record, so the shape
            // this layer needs from cpu is asserted here rather than inferred.
            const cpu = /** @type {import('./internal/accessors.js').RawMemory & {
                pin: (low: number, high: number) => boolean,
                pinRun: (low: number, high: number) => boolean,
                unpinRun: (low: number, high: number) => void }} */ (
                /** @type {unknown} */ (host.requireApi('cpu')));
            const log = host.requireApi('log');

            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own region map, accessors and writer account.
             *
             * @type {{ regions: any, accessors: any,
             *          reader: DwordReader | null,
             *          writers: import('./internal/writers.js').WriterAccount | null,
             *          holds: ReturnType<typeof createPageHolds> | null,
             *          pinnedRuns: { apart: number, refused: number,
             *              by: Record<string, { held: number, bytes: number }> } | null,
             *          disposed: boolean }}
             */
            const state = {
                regions: null, accessors: null, reader: null, writers: null, holds: null,
                pinnedRuns: null,
                disposed: false,
            };
            state.regions = createRegionMap({
                backed: address=>/** @type {any} */ (cpu).backed(address) });

            // Who wrote what into the guest, by name.
            const account = createWriterAccount({ table: log.metrics.table('memory', 'writers',
                { rows: WRITER_ROWS, columns: WRITER_COLUMNS, counting: WRITER_COUNTS }),
            intern: log.intern });
            state.writers = account;
            const counters = log.metrics.counters('memory', MEMORY_COUNTERS);
            log.metrics.onFrame(()=>account.publish(counters));
            state.reader = new DwordReader(state.regions,
                /** @type {import('./internal/reader.js').ReaderMachine} */ (cpu));
            // Pages another thread reads where they lie, held from the program's
            // writes until it has (`holdPages`).
            const machine = /** @type {any} */ (cpu);
            const holds = createPageHolds({
                close: (address, length)=>machine.holdPages?.(address, length, true)
                    ?? 'no pages to hold',
                open: (address, length)=>{
                    machine.holdPages?.(address, length, false);
                },
                held: (address, length)=>machine.pagesHeld?.(address, length) ?? true,
                untested: (address, length)=>machine.storesTested?.(address, length) === false,
                lost: detail=>{
                    if (config?.divergence)
                    {
                        config.divergence('memory', detail, 'loss');
                    }
                    else
                    {
                        log.error('memory', detail);
                    }
                },
            });
            machine.onHeldPage?.((/** @type {number} */ address)=>holds.faulted(address));
            machine.onRoomWait?.(()=>holds.readsOut());
            // A host write where an arena holds nothing: the pointer was the program's.
            machine.onUnbacked?.((/** @type {number} */ address, /** @type {number} */ end)=>{
                const region = state.regions.find(address);
                if (region?.kind === RegionKind.ARENA)
                {
                    throw guestFault(`Nothing is held at 0x${address.toString(16)}`
                        + ` of "${region.name}"`, address, end - address, 'write');
                }
            });
            state.holds = holds;
            /**
             * Gives back the RAM under the whole frames of [from, to) (the cpu layer's
             * `unback`), once every thread reading a page of them in place is done: a
             * frame still lent goes to no one else.
             *
             * @param {number} from @param {number} to @param {string} [caller]
             */
            const unback = (from, to, caller)=>{
                if (to > from)
                {
                    holds.writing(from, to - from, `a free of ${to - from} bytes`);
                    machine.unback(from, to, caller);
                }
            };
            state.accessors = createAccessors({
                raw: cpu, regions: state.regions, charge: account.charge,
                reader: state.reader, holds,
            });

            // The layout as a table a reader elsewhere can name a page from:
            // one row per region, its name as a dictionary id. Written when a
            // region is registered or reprotected, which is rare, and never
            // walked on request.
            const table = log.metrics.table('memory', 'regions',
                { rows: REGION_ROWS, columns: REGION_COLUMNS });
            const publish = ()=>{
                const mapped = state.regions.inOrder();
                const rows = Math.min(mapped.length, table.rows);
                for (let row = 0; row < rows; row++)
                {
                    const region = mapped[row];
                    table.set(row, 0, log.intern(region.name));
                    table.set(row, 1, region.base);
                    table.set(row, 2, region.size);
                    table.set(row, 3, ACCESSES.indexOf(region.access));
                }
                table.use(rows);
            };

            /**
             * Whether this instance is still open. A call still in flight when
             * the machine was disposed must not find the region map gone: it
             * answers the harmless value below -- an empty read, a write that
             * does nothing -- rather than dereferencing what disposal took away.
             */
            const live = ()=>!state.disposed;
            /**
             * The RAM as dwords by place (`placedWord`), where it is shared with other
             * threads; null where not.
             */
            /** @type {Int32Array | null | undefined} */
            let ramWords;
            /** @param {number} end  exclusive physical end */
            const sharedWords = end=>{
                if (ramWords === undefined || (ramWords && end / 4 > ramWords.length))
                {
                    ramQuads = undefined;
                    /** @type {Uint8Array | null} */
                    let ram;
                    try
                    {
                        ram = /** @type {any} */ (cpu).ramView(end, true);
                    }
                    catch {
                        // No machine yet: asked again next time.
                        return null;
                    }
                    ramWords = ram && typeof SharedArrayBuffer === 'function'
                        && ram.buffer instanceof SharedArrayBuffer && ram.byteOffset % 4 === 0
                        ? new Int32Array(ram.buffer, ram.byteOffset,
                            Math.floor(ram.byteLength / 4))
                        : null;
                }
                return ramWords;
            };
            /**
             * Where an aligned word's bytes lie in the shared RAM: its frame's place
             * (`roadmap/mmu.md`); an aligned word never crosses a frame.
             *
             * @param {number} address
             */
            const placedWord = address=>(typeof /** @type {any} */ (cpu).placed === 'function'
                ? /** @type {any} */ (cpu).placed(address) : address);
            /**
             * Where `[address, address + length)` lies whole in the shared RAM: its
             * frames one after another there, or -1 (`roadmap/mmu.md`).
             *
             * @param {number} address @param {number} length
             */
            const placedRun = (address, length)=>{
                // Read where it lies, past the accessors.
                state.regions.meet(address, length);
                const start = placedWord(address);
                const next = address - address % FRAME + FRAME;
                for (let at = next; at < address + length; at += FRAME)
                {
                    if (placedWord(at) !== start + (at - address))
                    {
                        return -1;
                    }
                }
                return start;
            };
            /** What `pinnedRuns` answers. */
            const pinnedRuns = { apart: 0, refused: 0,
                by: /** @type {Record<string, { held: number, bytes: number }>} */ ({}) };
            /** @param {string} by @param {number} held @param {number} bytes */
            const countPinned = (by, held, bytes)=>{
                // cold: as a ring or a table is made or let go.
                const its = pinnedRuns.by[by] ??= { held: 0, bytes: 0 };
                its.held += held;
                its.bytes += bytes;
            };
            state.pinnedRuns = pinnedRuns;
            /**
             * A compare-exchange can store on the first attempt. Settle
             * loans and check the current mapping before taking ownership.
             * Either step may have replaced the physical destination.
             * @param {number} address @param {number} length
             */
            const atomicDestination = (address, length)=>{
                const whole = wholeAddress(address);
                holds.writing(whole, length);
                state.regions.assert(whole, length, 'write');
                machine.own?.(whole, whole + length, true);
                return placedWord(whole);
            };
            /** The same RAM by quadword, for the 64-bit swap. @type {BigInt64Array | null | undefined} */
            let ramQuads;
            /** @param {number} end */
            const sharedQuads = end=>{
                if (ramQuads === undefined || (ramQuads && end / 8 > ramQuads.length))
                {
                    const words = sharedWords(end);
                    if (words === null)
                    {
                        return null;
                    }
                    ramQuads = words.byteOffset % 8 === 0
                        ? new BigInt64Array(words.buffer, words.byteOffset,
                            Math.floor(words.length / 2))
                        : null;
                }
                return ramQuads;
            };
            /**
             * A swap no one access makes, a read and a write: beside another executor, across two
             * quadwords it is made as the guest's own split lock is (`lockHeld`), its bytes the
             * guest's and writable first; elsewhere a store between the two would be undone.
             *
             * @template T
             * @param {number} address @param {4 | 8} length @param {() => T} swap
             * @returns {T}
             */
            const inSteps = (address, length, swap)=>{
                if (/** @type {any} */ (cpu).executorBell() === null)
                {
                    return swap();
                }
                if (address % 8 + length <= 8 || sharedWords(0) === null)
                {
                    throw new Error('memory: the word at 0x'
                        + `${wholeAddress(address).toString(16)} cannot be swapped in one step`
                        + ' beside another executor');
                }
                atomicDestination(address, length);
                return /** @type {any} */ (cpu).lockHeld(swap);
            };
            /**
             * The dword across two quadwords: apart from the swap every lock makes, whose
             * arguments a closure of its own would keep on the heap at each call.
             *
             * @param {number} address @param {number} expected @param {number} value
             */
            const swapSplit32 = (address, expected, value)=>inSteps(address, 4, ()=>{
                const was = state.accessors.readU32(address);
                if (was === expected >>> 0)
                {
                    state.accessors.writeU32(address, value);
                }
                return was;
            });
            /** The same of a quadword. @param {number} address @param {bigint} expected @param {bigint} value */
            const swapSplit64 = (address, expected, value)=>inSteps(address, 8, ()=>{
                const was = BigInt(state.accessors.readU32(address))
                    | BigInt(state.accessors.readU32(address + 4)) << 32n;
                if (was === BigInt.asUintN(64, expected))
                {
                    // An unaligned word can straddle two unrelated frames.
                    state.accessors.writeInto(address, 8, (/** @type {Uint8Array} */ part,
                        /** @type {number} */ offset)=>
                    {
                        for (let i = 0; i < part.length; i++)
                        {
                            part[i] = Number((value >> BigInt((offset + i) * 8)) & 255n);
                        }
                    });
                }
                return was;
            });
            /**
             * An unaligned dword swapped with the aligned quadword it lies in.
             *
             * @param {number} address @param {number} inside  its bytes into the quadword
             * @param {number} expected @param {number} value
             */
            const swapInside = (address, inside, expected, value)=>{
                const at = atomicDestination(address - inside, 8);
                const quads = /** @type {BigInt64Array} */ (sharedQuads(at + 8));
                const shift = BigInt(inside * 8);
                const mask = 0xffffffffn << shift;
                for (;;)
                {
                    const quad = Atomics.load(quads, at / 8);
                    const was = Number(quad >> shift & 0xffffffffn);
                    if (was !== expected)
                    {
                        return was;
                    }
                    if (Atomics.compareExchange(quads, at / 8, quad,
                        quad & ~mask | BigInt(value) << shift) === quad)
                    {
                        state.accessors.adopt(address, 4);
                        return was;
                    }
                }
            };
            // A memory that grows as the guest is given more, or is seen from elsewhere:
            // these views are over it as it was, and are taken again.
            /** @type {any} */ (cpu).onGrow(()=>{
                ramWords = undefined;
                ramQuads = undefined;
                if (state.reader !== null)
                {
                    state.reader.data = null;
                }
            });

            current = state;
            /** The port at each pointer width, made once. @type {Record<number, Port>} */
            const ports = {};
            const api = {
                Access,
                RegionKind,

                /**
                 * The guest memory port at a process's pointer width
                 * (`system/port.js`): how every layer reads and writes the
                 * guest's memory, over this layer's checked accessors.
                 *
                 * @param {4 | 8} [pointerSize] @returns {Port}
                 */
                port: (pointerSize = 4)=>(ports[pointerSize] ??= createPort(api, pointerSize)),

                /** @param {any} region */
                register: region=>{
                    if (!live())
                    {
                        return null;
                    }
                    // An image mapped is the guest's to write: given, and counted
                    // against the machine's memory, refused where it has no room.
                    if (region?.kind === RegionKind.IMAGE
                        && /** @type {any} */ (cpu).chargeGuest(region.size ?? 0) === false)
                    {
                        throw Object.assign(new Error(`memory: the machine's memory has no room`
                            + ` for ${region.name ?? 'an image'}`), { code: 'MACHINE_MEMORY' });
                    }
                    // In a space backed by frames a region is the guest's from when it
                    // is declared, all of it: held before anything is written there or
                    // the program reaches it - an image from its file as it is touched,
                    // where it can be (`image`, the cpu layer's `mapFile`; `sourced` on
                    // the answer). A reservation, an arena its allocator holds block by
                    // block, or a span nothing may touch holds nothing. With
                    // asTaken the owner backs each allocation before handing it out.
                    const end = region.base + region.size;
                    const framed = /** @type {any} */ (cpu).backsByFrame() === true
                        && region?.kind !== RegionKind.RESERVED && region?.kind !== RegionKind.ARENA
                        && region?.asTaken !== true && region?.access !== Access.NONE;
                    // A source owns whole frames. Never let a first fill replace
                    // bytes already declared for the neighbours at either edge.
                    // Ordinary backing preserves them and writeInto only fills
                    // the image's own span.
                    const sourced = framed && region.image !== undefined
                        && region.base % FRAME === 0
                        && !state.regions.occupied(end, Math.ceil(end / FRAME) * FRAME - end)
                        && /** @type {any} */ (cpu).mapFile(region.base, end, region.image,
                            true) === true;
                    if (framed && !sourced
                        && /** @type {any} */ (cpu).back(region.base, end, region.kind) === false)
                    {
                        throw Object.assign(new Error(`memory: the guest's memory cannot hold`
                            + ` ${region.name}`), { code: 'MACHINE_MEMORY' });
                    }
                    const declared = { ...region };
                    delete declared.image;
                    delete declared.asTaken;
                    const made = state.regions.register(declared);
                    publish();
                    return { ...made, sourced };
                },
                /** @param {string} name */
                unregister: name=>{
                    if (!live())
                    {
                        return;
                    }
                    holds.finishWrite();
                    state.regions.unregister(name);
                    publish();
                },
                /**
                 * Gives a region back for good - a gone thread's stack - and the RAM
                 * under it with it: every frame it touched that no other region does
                 * (the cpu layer's `unback`). `unregister` keeps the frames, for a
                 * region registered again over the same bytes.
                 *
                 * @param {string} name
                 */
                release: name=>{
                    if (!live())
                    {
                        return;
                    }
                    holds.finishWrite();
                    const { base, size, kind } = state.regions.unregister(name);
                    publish();
                    const low = Math.floor(base / FRAME) * FRAME;
                    const high = Math.ceil((base + size) / FRAME) * FRAME;
                    unback(state.regions.occupied(low, base - low) ? low + FRAME : low,
                        state.regions.occupied(base + size, high - base - size) ? high - FRAME
                            : high, kind);
                },
                /** @param {string} name @param {string} access */
                protect: (name, access)=>{
                    if (!live())
                    {
                        return;
                    }
                    holds.finishWrite();
                    state.regions.protect(name, access);
                    publish();
                },
                /**
                 * Opens or closes pages to the program: a reservation's commit,
                 * VirtualProtect. False where the processor does not fault a read
                 * of a closed page (the cpu layer's `pageAccess`).
                 *
                 * @param {number} address @param {number} length @param {boolean} open
                 * @returns {boolean}
                 */
                pageAccess: (address, length, open)=>{
                    if (!live())
                    {
                        return false;
                    }
                    holds.finishWrite();
                    return machine.pageAccess(address, length, open) === true;
                },
                /** The program closed pages of its own to a read (the cpu layer's). */
                readsDenied: ()=>{
                    if (live())
                    {
                        machine.readsDenied();
                    }
                },
                /**
                 * Holds whole pages from the program's writes, its stores on any
                 * executor and the host's, while `reader` reads them where they lie:
                 * a write there has it claim them first, and nothing is copied. Null
                 * where they cannot be held (a page closed, past the RAM, an engine
                 * without held pages), and none is.
                 *
                 * @param {number} address @param {number} length  page-aligned
                 * @param {import('./internal/page-holds.js').PageReader} reader
                 * @param {boolean} [anyway]  a range written soon again too (`rewritten`)
                 * @returns {{ lend: number, rewritten?: boolean } | null}  the hold, told
                 *     the lend it is for
                 */
                holdPages: (address, length, reader, anyway)=>(live() ? holds.hold(address,
                    length, reader, anyway) : null),
                /**
                 * Has `come` called once, before anyone first reads or writes a byte of the range:
                 * the program on any executor, whose reads have to be tested for it
                 * (`readsTested`), and the host. It is over then, and by `end`, its pages open
                 * again with what they held. Null where its pages cannot be held.
                 *
                 * @param {number} address @param {number} length @param {() => void} come
                 * @returns {{ end: () => void } | null}
                 */
                untilTouched: (address, length, come)=>(live()
                    ? untilTouched({ holds, regions: state.regions }, wholeAddress(address),
                        length, come) : null),
                /**
                 * Follows the thread whose host call this is, which is given an address of
                 * [from, to) at `slot` and nowhere else: `has` is called before it goes on once
                 * it may have taken it from there, or ran `most` instructions. Null where `slot`
                 * is not on its stack or it cannot be followed (the cpu layer's `watchThread`).
                 *
                 * @param {{ slot: number, from: number, to: number, most: number,
                 *     has: () => void }} what
                 * @returns {{ end: () => void } | null}
                 */
                followed({ slot, from, to, most, has }){
                    const stack = live() ? state.regions.find(wholeAddress(slot)) : undefined;
                    if (stack?.kind !== RegionKind.STACK)
                    {
                        return null;
                    }
                    // cold: a target's lock, once a frame.
                    return followedOn(machine, { from, to, stackFrom: stack.base,
                        stackTo: stack.base + stack.size, left: most, has });
                },
                /**
                 * Makes the guest's memory hold [from, to), which the guest is given
                 * (the cpu layer's `back`): what gives the guest memory -- an allocator
                 * placing a block, a commit, a mapping -- asks for it first. False
                 * where the memory could not hold it.
                 *
                 * @param {number} from @param {number} to @param {string} [caller]
                 * @param {number[]} [given]  filled with the spans of frames given now, zeroed
                 * @returns {boolean}
                 */
                back: (from, to, caller, given)=>live()
                    && machine.back(from, to, caller, given) === true,
                /**
                 * Backs [from, to), whole frames none backed yet, by a file where it lies
                 * in the run's cache (the cpu layer's `mapFile`): false where it cannot,
                 * and nothing is backed.
                 *
                 * @param {number} from @param {number} to
                 * @param {import('../../system/laid-image.js').MappedFile} image
                 * @returns {boolean}
                 */
                mapFile: (from, to, image)=>live()
                    && /** @type {any} */ (cpu).mapFile(from, to, image) === true,
                /**
                 * Makes the pages of a region backed by a source touching [from, to) the
                 * program's own (the cpu layer's `own`): an image's page made writable,
                 * kept from then on as the program's private copy. False where there is no
                 * commit for them.
                 *
                 * @param {number} from @param {number} to
                 * @returns {boolean}
                 */
                own: (from, to)=>!live() || /** @type {any} */ (cpu).own(from, to) !== false,
                /**
                 * Gives back the RAM under the whole frames of [from, to), which the
                 * guest holds no longer (the cpu layer's `unback`): a block freed, a
                 * decommit. A page of them lent in place is read out first.
                 *
                 * @param {number} from @param {number} to @param {string} [caller]
                 */
                unback: (from, to, caller)=>{
                    if (live())
                    {
                        unback(from, to, caller);
                    }
                },
                /** Whether the frame of an address has RAM under it. @param {number} address */
                backed: address=>!live() || /** @type {any} */ (cpu).backed(address),
                /**
                 * Whether a page of [from, to) is lent and read in place still, so that
                 * `unback` of it would wait for the reader.
                 *
                 * @param {number} from @param {number} to
                 */
                isRead: (from, to)=>live() && holds.isRead(from, to - from),
                /**
                 * The program's word about its memory (the cpu layer's `hint`), a page
                 * of the range lent in place read out first where contents may go.
                 *
                 * @param {'discard' | 'offer' | 'reclaim' | 'pageIn'} kind
                 * @param {number} from @param {number} to
                 * @returns {boolean}
                 */
                hint: (kind, from, to)=>{
                    if (!live() || to <= from)
                    {
                        return true;
                    }
                    if (kind === 'discard' || kind === 'offer')
                    {
                        holds.writing(from, to - from, `a ${kind} of ${to - from} bytes`);
                    }
                    return /** @type {any} */ (cpu).hint(kind, from, to) !== false;
                },
                /**
                 * Bytes the guest is given -- a heap's reach past its highest, a
                 * commit, a stack -- taken from the machine's memory (the cpu
                 * layer's `chargeGuest`); false where it has no room, and what asked
                 * fails as an allocation Windows has no memory for.
                 *
                 * @param {number} bytes
                 * @returns {boolean}
                 */
                charge: bytes=>!live() || /** @type {any} */ (cpu).chargeGuest(bytes) !== false,
                /** Bytes the guest was given back. @param {number} bytes */
                uncharge: bytes=>{
                    if (live())
                    {
                        /** @type {any} */ (cpu).giveGuest(bytes);
                    }
                },
                /** The RAM the guest's memory holds now. @returns {number} */
                held: ()=>(live() ? /** @type {any} */ (cpu).ramHeld() : 0),
                /**
                 * Called with the RAM held each time the guest's memory grows.
                 *
                 * @param {(held: number) => void} listener
                 */
                onGrow: listener=>/** @type {any} */ (cpu).onGrow(listener),
                /** @param {number} address */
                find: address=>live() ? state.regions.find(address) : undefined,
                /** @param {number} address */
                nextRegionAfter: address=>(live()
                    ? state.regions.nextRegionAfter(address) : undefined),
                list: ()=>live() ? state.regions.list() : [],
                /** The bytes of [from, to) that lie in memory now (the cpu layer's).
                 * @param {number} from @param {number} to @returns {number} */
                inMemory: (from, to)=>(live() ? machine.inMemory(from, to) : 0),
                /**
                 * @param {number} address
                 * @param {number} length
                 * @param {'read' | 'write' | 'execute'} mode
                 */
                assert: (address, length, mode)=>{
                    if (!live())
                    {
                        return;
                    }
                    state.regions.assert(address, length, mode);
                    // An arena is a region whole, what of it the guest was not given too.
                    if (state.regions.find(address)?.kind !== RegionKind.ARENA)
                    {
                        return;
                    }
                    const end = address + length;
                    for (let at = address; at < end; at = (Math.floor(at / FRAME) + 1) * FRAME)
                    {
                        if (!(/** @type {any} */ (cpu).backed(at)))
                        {
                            throw guestFault(`Nothing is held at 0x${at.toString(16)}`, at,
                                end - at, mode);
                        }
                    }
                },

                /**
                 * The slot a name's writes are charged to, resolved once by
                 * whoever registers the name rather than per write.
                 *
                 * @param {string} name
                 */
                writer: name=>live() ? (state.writers?.writer(name) ?? -1) : -1,
                /**
                 * Charges what follows to a slot and answers who was being
                 * charged, for the caller to put back on the way out.
                 *
                 * @param {number} slot
                 */
                charging: slot=>live() ? (state.writers?.charging(slot) ?? -1) : -1,
                /**
                 * The slot being charged, as a cell a caller that brackets
                 * every host call sets and puts back itself (`charging`
                 * without the call); null where nothing keeps the account.
                 *
                 * @returns {Int32Array | null}
                 */
                chargeSlot: ()=>live() ? state.writers?.slot ?? null : null,
                /**
                 * The checked dword reads as an object whose methods are one
                 * set for the realm: a caller on every host call's path calls
                 * them without a closure of this instance's in the way.
                 */
                reader: ()=>live() ? state.reader : null,

                readBytes: (/** @type {number} */ address, /** @type {number} */ length)=>
                    live() ? state.accessors.readBytes(address, length) : EMPTY,
                /** @type {import('../../system/port.js').FoldBytes} */
                foldBytes: (address, length, take, seed)=>
                    live() ? state.accessors.foldBytes(address, length, take, seed) : seed,
                /** @type {import('../../system/port.js').FoldRuns} */
                foldRuns: (address, length, take, seed)=>
                    live() ? state.accessors.foldRuns(address, length, take, seed) : seed,
                /** @type {import('../../system/port.js').WriteFrom} */
                writeFrom: (address, bytes, from, length)=>{
                    if (live())
                    {
                        state.accessors.writeFrom(address, bytes, from, length);
                    }
                },
                /** @type {import('../../system/port.js').WriteInto} */
                writeInto: (address, length, make, preserve)=>{
                    if (live())
                    {
                        state.accessors.writeInto(address, length, make, preserve);
                    }
                },
                writeBytes: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>{
                    if (live())
                    {
                        state.accessors.writeBytes(address, bytes);
                    }
                },
                fillBytes: (/** @type {number} */ address, /** @type {number} */ value,
                    /** @type {number} */ length)=>
                {
                    if (live())
                    {
                        state.accessors.fillBytes(address, value, length);
                    }
                },
                copyBytes: (/** @type {number} */ to, /** @type {number} */ from,
                    /** @type {number} */ length, checked = false)=>
                {
                    if (live())
                    {
                        state.accessors.copyBytes(to, from, length, checked);
                    }
                },
                /** @param {number} address @param {number} length */
                writable: (address, length)=>
                    live() ? state.accessors.writable(address, length) : null,
                /** @param {number} address @param {number} length */
                contiguous: (address, length)=>
                    live() ? state.accessors.contiguous(address, length) : null,
                window: (/** @type {number} */ address, /** @type {number} */ length)=>
                    live() ? state.accessors.window(address, length) : EMPTY,
                /** @param {Uint8Array} bytes @param {number} address  a kept window's */
                windowStands: (bytes, address)=>
                    live() && state.accessors.windowStands(bytes, address),
                layoutEpoch: ()=>live() ? state.accessors.layoutEpoch() : 0,
                /**
                 * Watches the range for writes, the program's and the host's: the
                 * caller reads the bytes after this, and the watch's `take`
                 * answers the pages that may differ since. Null where the engine
                 * cannot say, and every byte is to be looked at.
                 *
                 * @param {number} address @param {number} length
                 * @param {boolean} [whole]  Ask for one write tick for the entire range.
                 */
                watchWrites(address, length, whole = false){
                    return live() ? /** @type {any} */ (cpu).watchWrites(address, length, whole)
                        : null;
                },
                /**
                 * The RAM as a view over a SharedArrayBuffer, for a worker to read and
                 * write in place; null where the memory is not shared. Where an address
                 * lies in it is the frame table's to say (`placedRun`).
                 *
                 * @param {number} [end]  exclusive physical end within RAM
                 * @returns {Uint8Array | null}
                 */
                shared: (end = 0)=>{
                    /** @type {Uint8Array | null} */
                    let ram = null;
                    try
                    {
                        ram = live() ? machine.ramView(end, true) : null;
                    }
                    catch {
                        // No machine yet: nothing to share.
                    }
                    return ram && typeof SharedArrayBuffer === 'function'
                        && ram.buffer instanceof SharedArrayBuffer ? ram : null;
                },
                /**
                 * What a worker wrote into the shared RAM, taken as a write of
                 * this thread's (`accessors.adopt`).
                 *
                 * @param {number} address @param {number} length
                 */
                adopt: (/** @type {number} */ address, /** @type {number} */ length)=>{
                    if (live())
                    {
                        state.accessors.adopt(address, length);
                    }
                },
                readU8: (/** @type {number} */ address)=>live() ? state.accessors.readU8(address) : 0,
                readU16: (/** @type {number} */ address)=>
                    live() ? state.accessors.readU16(address) : 0,
                readU32: (/** @type {number} */ address)=>
                    live() ? state.accessors.readU32(address) : 0,
                readU32sInto: (/** @type {number} */ address, /** @type {number} */ count,
                    /** @type {number[]} */ into, /** @type {number} */ at = 0)=>
                {
                    if (live())
                    {
                        state.accessors.readU32sInto(address, count, into, at);
                        return;
                    }
                    for (let word = 0; word < count; word++)
                    {
                        into[at + word] = 0;
                    }
                },
                /**
                 * @param {number} address @param {number} length
                 * @param {Uint8Array} into @param {number} [at] @returns {number}
                 */
                readInto: (address, length, into, at = 0)=>{
                    if (live())
                    {
                        return state.accessors.readInto(address, length, into, at);
                    }
                    into.fill(0, at, at + length);
                    return 0;
                },
                readF32sInto: (/** @type {number} */ address, /** @type {number} */ count,
                    /** @type {number[]} */ into)=>
                {
                    if (live())
                    {
                        state.accessors.readF32sInto(address, count, into);
                        return;
                    }
                    for (let word = 0; word < count; word++)
                    {
                        into[word] = 0;
                    }
                },
                writeU8: (/** @type {number} */ address, /** @type {number} */ value)=>{
                    if (live())
                    {
                        state.accessors.writeU8(address, value);
                    }
                },
                writeU16: (/** @type {number} */ address, /** @type {number} */ value)=>{
                    if (live())
                    {
                        state.accessors.writeU16(address, value);
                    }
                },
                writeU32: (/** @type {number} */ address, /** @type {number} */ value)=>{
                    if (live())
                    {
                        state.accessors.writeU32(address, value);
                    }
                },
                /** @type {import('../../system/port.js').StoreWords} */
                storeWords: (address, count, a, b, c, d)=>
                    live() && state.accessors.storeWords(address, count, a, b, c, d),
                placedRun,
                /**
                 * Where a span lies whole in the shared RAM (`placedRun`), for a reader that
                 * keeps the place until `unpinRun`: its frames are pinned meanwhile, so they
                 * neither move nor are paged out. -1, and nothing pinned, where they lie apart
                 * or cannot be pinned.
                 *
                 * @param {number} address @param {number} length
                 * @param {string} by  who keeps it, as the report names them
                 */
                pinnedRun: (address, length, by)=>{
                    const whole = wholeAddress(address);
                    live() && state.regions.meet(whole, length);
                    // Pinned first: bringing a frame back may put it elsewhere.
                    if (!live() || !cpu.pinRun(whole, whole + length))
                    {
                        pinnedRuns.refused++;
                        return -1;
                    }
                    const at = placedRun(whole, length);
                    if (at < 0)
                    {
                        cpu.unpinRun(whole, whole + length);
                        pinnedRuns.apart++;
                        return -1;
                    }
                    countPinned(by, 1, length);
                    return at;
                },
                /** Lets go of a run `pinnedRun` placed. @param {number} address
                 * @param {number} length @param {string} by  as `pinnedRun` was told */
                unpinRun: (address, length, by)=>{
                    countPinned(by, -1, -length);
                    cpu.unpinRun(wholeAddress(address), wholeAddress(address) + length);
                },
                /** The runs held in place now and their bytes, by who keeps them, and how often one
                 * was refused and why. */
                pinnedRuns: ()=>({ ...pinnedRuns }),
                /**
                 * Lend one writable, unbroken range of this run's RAM. Pin
                 * before translating, make source pages private, and charge
                 * only a completed write. No reader, unmap or reprotection
                 * may pass the writer until its stop callback returns.
                 *
                 * @param {number} address @param {number} length
                 * @param {() => boolean} stop  true if the bytes were written
                 */
                openWrite(address, length, stop){
                    if (!live() || !Number.isSafeInteger(address) || address < 0
                        || !Number.isSafeInteger(length) || length <= 0 || length > 0x7fffffff
                        || !Number.isSafeInteger(address + length) || !machine.ramInRun?.())
                    {
                        return null;
                    }
                    if (state.regions.assertWrite(address, length))
                    {
                        return null;
                    }
                    let ready = false;
                    const close = holds.write(address, length, ()=>{
                        if (ready && stop())
                        {
                            state.accessors.adopt(address, length);
                        }
                    });
                    if (!close)
                    {
                        return null;
                    }
                    try
                    {
                        machine.own(address, address + length, true);
                        const at = placedRun(address, length);
                        const ram = at < 0 ? null : api.shared(at + length);
                        if (!ram || at + length > ram.byteLength)
                        {
                            return null;
                        }
                        ready = true;
                        return { at: ram.byteOffset + at, close };
                    }
                    finally
                    {
                        if (!ready)
                        {
                            close();
                        }
                    }
                },
                /** @param {number} at @param {number} length @param {unknown} [other] */
                shareFrames: (at, length, other)=>live() && !holds.borrowed(at, length)
                    ? /** @type {any} */ (cpu).shareFrames(at, length, other) ?? null : null,
                /**
                 * `work` done where frames it has put out are free at once (the cpu
                 * layer's `outsideFrames`): the caller borrows no guest memory.
                 *
                 * @template T @param {() => T} work @returns {T}
                 */
                outsideFrames: work=>(live()
                    ? /** @type {any} */ (cpu).outsideFrames(work) : work()),
                /**
                 * The frames of a range kept where they lie for another thread that reads them
                 * while this one waits for it so (the cpu layer's `keepFrames`): how many none
                 * could bring back, and what lets go of the rest.
                 *
                 * @param {number} address @param {number} length
                 * @returns {{ missing: number, letGo: () => void } | null}
                 */
                keepFrames: (address, length)=>(live()
                    ? /** @type {any} */ (cpu).keepFrames(address, address + length) : null),
                /**
                 * Runs of pages made of the program's frames for `count` holds of `length`
                 * bytes (the cpu layer's `makeRuns`), the caller borrowing no guest memory.
                 *
                 * @param {number} length @param {number} count @returns {boolean}
                 */
                makeRuns: (length, count)=>live()
                    && /** @type {any} */ (cpu).makeRuns(length, count),
                /** The bytes that may still be committed (the cpu layer's `commitRoom`), or null. */
                commitRoom: ()=>(live() ? /** @type {any} */ (cpu).commitRoom() : null),
                /**
                 * @param {number} at @param {number} length @param {unknown} pages
                 * @param {(reason: string) => void} [refused]
                 */
                takeFrames: (at, length, pages, refused)=>{
                    if (!live())
                    {
                        refused?.('disposed');
                        return null;
                    }
                    if (holds.borrowed(at, length))
                    {
                        refused?.('graphics');
                        return null;
                    }
                    return /** @type {any} */ (cpu).takeFrames(at, length, pages, refused) ?? null;
                },
                /**
                 * Where the frame table lies in the shared RAM's buffer, in bytes, for
                 * a thread that reads the RAM by address (`roadmap/mmu.md`); -1 where
                 * there is none.
                 */
                framesAt: ()=>/** @type {any} */ (cpu).framesAt(),
                /** How many frames that table has. */
                frameCount: ()=>/** @type {any} */ (cpu).frameCount(),
                /** How far past where the table counts from the shared RAM begins. */
                ramStart: ()=>/** @type {any} */ (cpu).ramStart(),
                /**
                 * Whether the RAM lies in the run's memory, as a process in a space has
                 * it, rather than in a memory of the process's own.
                 */
                ramInRun: ()=>live() && /** @type {any} */ (cpu).ramInRun() === true,
                /**
                 * The dwords of [address, address + length) as an array over the
                 * RAM itself, for a block the engine keeps and the program only
                 * reads -- a clock it moves at every turn: a store through it is
                 * charged to nothing and reaches no translated code nor a write
                 * watch (`watchWrites`), and costs a store. Null where the RAM is
                 * not shared (it can move as it grows) or the address is not
                 * 4-aligned.
                 *
                 * @param {number} address @param {number} length  bytes
                 * @returns {Int32Array | null}
                 */
                wordsOver: (address, length)=>{
                    if (!live())
                    {
                        return null;
                    }
                    const whole = wholeAddress(address);
                    const offset = whole & 0xffff;
                    if ((offset & 3) !== 0 || length < 0 || offset + length > 65536
                        || sharedWords(0) === null)
                    {
                        return null;
                    }
                    // A fault can change the translation. Pin before looking up the address.
                    const frame = whole - offset;
                    if (length && cpu.pin(frame, frame + 65536) === false)
                    {
                        return null;
                    }
                    const at = placedWord(whole);
                    const shared = sharedWords(at + length);
                    if (shared === null || (at & 3) !== 0 || at + length > shared.byteLength)
                    {
                        return null;
                    }
                    // Stores the machine does not see: told where, for a run that is recorded.
                    /** @type {any} */ (cpu).wordsLent(whole, length);
                    // By division, not `>>> 2`, which names a dword below 4 GiB only.
                    return shared.subarray(at / 4, at / 4 + Math.ceil(length / 4));
                },
                /**
                 * The dword at `address`, read as one indivisible step that also
                 * orders this read after the store it finds: a word a guest routine
                 * on another executor publishes with `xchg` or a `lock` prefix, so
                 * what that routine wrote before it is seen too. A plain read gives
                 * no such order on a host that reorders stores (arm64).
                 *
                 * @param {number} address  4-aligned
                 * @returns {number}
                 */
                loadU32: address=>{
                    if (!live())
                    {
                        return 0;
                    }
                    state.regions.meet(wholeAddress(address), 4);
                    const at = placedWord(wholeAddress(address));
                    const shared = sharedWords(at + 4);
                    if (shared !== null && (address & 3) === 0 && within(shared, at, 4))
                    {
                        return Atomics.load(shared, at / 4) >>> 0;
                    }
                    return state.accessors.readU32(address);
                },
                /**
                 * Where `count` dwords from `address` lie together in the shared RAM, for
                 * reads like `loadU32`'s by their place there; false where they do not.
                 *
                 * @param {number} address @param {number} count
                 * @param {{ words: Int32Array, at: number }} into
                 */
                placedWords: (address, count, into)=>{
                    const from = wholeAddress(address);
                    const at = live() && from % 4 === 0 ? placedRun(from, count * 4) : -1;
                    const shared = at >= 0 ? sharedWords(at + count * 4) : null;
                    if (shared === null || !within(shared, at, count * 4))
                    {
                        return false;
                    }
                    into.words = shared;
                    into.at = at / 4;
                    return true;
                },
                /**
                 * Where [address, address + length) starts in the run's memory, by the number
                 * of its 32-bit word, for code that writes there by place: checked, taken from
                 * whoever reads it and made this thread's as one write is, and good until the
                 * call of the host it is asked in ends. What was written is told by `adopt`.
                 * -1 where the range is not whole within one frame of a memory of the run's.
                 *
                 * @param {number} address  4-aligned @param {number} length
                 * @returns {number}
                 */
                wordToWrite: (address, length)=>{
                    const whole = wholeAddress(address);
                    if (!live() || /** @type {any} */ (cpu).ramInRun() !== true || whole % 4 !== 0
                        || whole % FRAME + length > FRAME || sharedWords(0) === null)
                    {
                        return -1;
                    }
                    const at = atomicDestination(whole, length);
                    const shared = sharedWords(at + length);
                    return shared !== null && within(shared, at, length)
                        ? (shared.byteOffset + at) / 4 : -1;
                },
                /**
                 * The dword at `address` replaced by `value` if it is `expected`, as
                 * one indivisible step against the threads running on other
                 * executors where the RAM is shared; answers what it was. How the
                 * host takes a lock the guest's own code takes with `xchg`.
                 *
                 * @param {number} address  4-aligned @param {number} expected
                 * @param {number} value
                 * @returns {number}
                 */
                compareExchangeU32: (address, expected, value)=>{
                    if (!live())
                    {
                        return 0;
                    }
                    // Only a native CAS needs a writable physical mapping up front.
                    // The fallback goes through the guest port and can miss on a read alone.
                    const within8 = address % 8;
                    const at = (within8 & 3) === 0 && sharedWords(0) !== null
                        ? atomicDestination(address, 4) : null;
                    const shared = at === null ? null : sharedWords(at + 4);
                    if (at !== null && shared !== null && within(shared, at, 4))
                    {
                        const was = Atomics.compareExchange(shared, at / 4,
                            expected | 0, value | 0) >>> 0;
                        if (was === expected >>> 0)
                        {
                            state.accessors.adopt(address, 4);
                        }
                        return was;
                    }
                    if (within8 < 4 && within8 > 0 && sharedQuads(0) !== null)
                    {
                        return swapInside(address, within8, expected >>> 0, value >>> 0);
                    }
                    return swapSplit32(address, expected, value);
                },
                /**
                 * The same for a quadword, as `lock cmpxchg8b` takes one: a
                 * 64-bit word the guest's threads move that way -- a counter's
                 * last answer, an SList's header -- moved by the host too.
                 * Indivisible wherever it lies, as the guest's own is.
                 *
                 * @param {number} address @param {bigint} expected @param {bigint} value
                 * @returns {bigint}  what the quadword held, unsigned
                 */
                compareExchangeU64: (address, expected, value)=>{
                    if (!live())
                    {
                        return 0n;
                    }
                    const at = (address & 7) === 0 && sharedQuads(0) !== null
                        ? atomicDestination(address, 8) : null;
                    const shared = at === null ? null : sharedQuads(at + 8);
                    if (at !== null && shared !== null && within(shared, at, 8))
                    {
                        const was = BigInt.asUintN(64, Atomics.compareExchange(shared,
                            at / 8, BigInt.asIntN(64, expected),
                            BigInt.asIntN(64, value)));
                        if (was === BigInt.asUintN(64, expected))
                        {
                            state.accessors.adopt(address, 8);
                        }
                        return was;
                    }
                    return swapSplit64(address, expected, value);
                },
                /**
                 * A pointer of `bytes` bytes - 4 in a 32-bit process, 8 in a
                 * 64-bit one - read whole: an address up to 2^53 as a number.
                 * The one reader of a pointer in guest memory every layer goes
                 * through, so that no copy of it keeps only the low dword.
                 *
                 * @param {number} address @param {4 | 8} bytes
                 * @returns {number}
                 */
                readPointer: (address, bytes)=>{
                    if (!live())
                    {
                        return 0;
                    }
                    const low = state.accessors.readU32(address);
                    return pointerWide(bytes)
                        ? low + state.accessors.readU32(wholeAddress(address) + 4) * 2 ** 32 : low;
                },
                /**
                 * A pointer of `bytes` bytes written whole: its upper dword is
                 * the value's own, zero for an address below 4 GiB, never left
                 * as it was. A negative value is a dword some bitwise operator
                 * made signed and names the same address (`wholeAddress`).
                 *
                 * @param {number} address @param {number} value @param {4 | 8} bytes
                 */
                writePointer: (address, value, bytes)=>{
                    if (!live())
                    {
                        return;
                    }
                    const whole = wholeAddress(value);
                    if (!pointerWide(bytes))
                    {
                        state.accessors.writeU32(address, whole);
                        return;
                    }
                    pointerScratch.setUint32(0, whole % 2 ** 32, true);
                    pointerScratch.setUint32(4, Math.floor(whole / 2 ** 32), true);
                    state.accessors.writeBytes(address, pointerBytes);
                },
                /** @param {number} address @param {number} [limit] */
                readCString: (address, limit)=>
                    live() ? state.accessors.readCString(address, limit) : '',
                /** @param {number} address @param {number} [limit] */
                scanCString: (address, limit)=>
                    live() ? state.accessors.scanCString(address, limit) : -1,
                /** @param {number} address @param {number} [limit] */
                readWideString: (address, limit)=>
                    live() ? state.accessors.readWideString(address, limit) : '',
                /** @param {number} address @param {number} [limit] */
                scanWideString: (address, limit)=>
                    live() ? state.accessors.scanWideString(address, limit) : -1,
            };
            const trace = machine.writeTrace;
            if (trace)
            {
                trace.writer = account.current;
                // A native swap reports only after it succeeded. Take the old bytes
                // here and suppress the nested adoption and the failed attempts.
                for (const [name, length] of /** @type {const} */ ([
                    ['compareExchangeU32', 4], ['compareExchangeU64', 8],
                ]))
                {
                    const swap = /** @type {any} */ (api[name]);
                    api[name] = (/** @type {number} */ address, /** @type {any} */ expected,
                        /** @type {any} */ value)=>
                    {
                        /** @type {any} */
                        let was;
                        trace.write(wholeAddress(address), length, name, ()=>{
                            was = swap(address, expected, value);
                            const match = length === 4 ? expected >>> 0
                                : BigInt.asUintN(64, expected);
                            return was === match;
                        });
                        return was;
                    };
                }
                // A lent buffer could be modified before its first notification.
                const open = api.openWrite;
                api.openWrite = (address, length, stop)=>trace.overlaps(address, length)
                    ? null : open(address, length, stop);
            }
            return api;
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return { name: 'memory', version: '0.1.0', status: 'created', metrics: {} };
            }
            const mapped = instance.regions.list();
            return {
                name: 'memory',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    regions: mapped.length,
                    // What the graphics worker's lends cost the program: stores that
                    // waited on a held page, how long, and holds refused.
                    pageHolds: instance.holds?.figures() ?? null,
                    // The command rings and their blocks read where they lie, now; and how
                    // often one was read by its address: its frames apart, or not to be held.
                    pinnedRuns: { ...instance.pinnedRuns },
                    // Worth having in a snapshot: a layout that looks wrong usually
                    // explains a fault faster than the fault itself does.
                    layout: mapped.map((/** @type {any} */ region)=>
                        `${region.name} 0x${region.base.toString(16)}`
                        + `+0x${region.size.toString(16)} ${region.access}`),
                },
            };
        },

        async dispose(){
            if (current)
            {
                current.holds?.finishWrite();
                current.disposed = true;
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const memoryModule = createMemoryModule();
