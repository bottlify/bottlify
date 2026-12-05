/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the machine's state lives in the memory translated code runs over.
 *
 * Translated code addresses every register by a constant offset, so the
 * layout is data the emitter takes rather than something it knows: the
 * core's `StateLayout` (its `engine.js`) names the fields, and this module
 * makes the layouts cork runs with: `ownLayout`, a state page, the guest's
 * RAM and cork's tables past it (the state page inside RAM's first 64 KiB
 * where RAM starts at 0), and the layouts made from it for the other
 * executors of the same process.
 */

import { FNV_OFFSET, fnv1aString } from '../hash.js';

/** Bytes the state block takes in cork's own layout. */
export const STATE_BLOCK_SIZE = 512;
/**
 * Bytes it takes in the 64-bit layout: sixteen quadword registers and sixteen
 * XMM registers do not fit in 512. A thread's context is the whole block either way.
 */
export const STATE_BLOCK_SIZE_64 = 1024;

/** The state block's size in a layout. @param {{ bits: 32 | 64 }} layout */
export const stateBlockSize = layout=>(layout.bits === 64 ? STATE_BLOCK_SIZE_64 : STATE_BLOCK_SIZE);

/** A wasm page. */
export const PAGE = 65536;

/**
 * What lies at `layout.tables`, as offsets from it: the page-flag table
 * (one byte per 4 KiB page of the 4 GiB space), the bytes the stores into
 * code pages since the runtime last looked span (the lowest address,
 * complemented so that zero is none, and one past the highest), the undo
 * ring a differential build fills
 * (a count, then entries of address, size and sixteen old bytes), and the
 * entry hash: open addressing over the guest address, slots of the
 * address, the region's index in the function table, the block's label
 * and the x87 top it was compiled for (8 for any); an empty slot holds
 * address 0, a removed one all ones. Last, two bytes per page: the first
 * and one past the last 32-byte granule of the page that holds translated
 * code, so a store into the page's data beside its code is not a store
 * into code.
 */
const CODE_RANGES = (1 << 20) + 16 + 4096 * 24;
/**
 * Past the code granules, a byte per bucket of entries (`usedSlot`) that a
 * region's function sets the first time it is entered (`usedAt`), the
 * process's own as the page flags are: what a run's store keeps of the regions
 * it made. A third of what a cold run of a game translates is regions whose
 * entry never runs again once the interpreter has met it (a block profile of
 * Crysis's CPU benchmark), and four runs kept them on disk to 1.4 GB.
 */
const USED = CODE_RANGES + (1 << 21);
/**
 * Past the buckets, the address space's frame table (`mmuAt`): a dword per
 * 64 KiB frame of the 4 GiB space, the delta from the frame's address to where
 * it lies in the RAM, which every access adds (`roadmap/mmu.md`). Zero is the
 * identity.
 */
const MMU = USED + (1 << 18);
/**
 * Past the frame table, room for the null frame (`nullFrameOf`): 64 KiB no one
 * is given, where every frame not mapped points (with CHECK), found 64 KiB
 * aligned in these 128 KiB from the RAM's start.
 */
const NULL_FRAME = MMU + (1 << 18);
/** The entry hash, last of the tables: its size is the layout's (`hashSlots`). */
const HASH = NULL_FRAME + (1 << 17);

export const Tables = Object.freeze({
    PAGE_FLAGS: 0,
    PAGE_FLAGS_SIZE: 1 << 20,
    STALE_LOW: 1 << 20,
    STALE_END: (1 << 20) + 4,
    // Transfers between regions through the hash, counted when a run asks.
    TRANSFERS: (1 << 20) + 12,
    UNDO_HEAD: (1 << 20) + 8,
    UNDO_RING: (1 << 20) + 16,
    UNDO_ENTRIES: 4096,
    UNDO_ENTRY: 24,
    CODE_RANGES,
    CODE_GRANULE_SHIFT: 5,
    USED,
    USED_SIZE: 1 << 18,
    MMU,
    MMU_SIZE: 1 << 18,
    MMU_SHIFT: 16,
    MMU_CHECK: 1,
    /** The next frame does not follow this one in the RAM: an access across its end looks. */
    MMU_SEAM: 2,
    /** The entry's own bits: a delta is the entry less them. */
    MMU_BITS: 3,
    NULL_FRAME,
    HASH,
    /**
     * The entry hash's slots unless a layout says otherwise. A program of a
     * dozen large libraries has hundreds of thousands of block starts, and an
     * entry the hash has no room for is reached from translated code only
     * through the host: Gothic 3's filled 2^18 slots to their three quarters
     * and left translated code 42.7 million times in four minutes for
     * addresses it had translated long before.
     */
    HASH_SLOTS: 1 << 20,
    HASH_SLOT: 12,
    // A diagnostic block profile (`blockProfile`), past the tables
    // (`blockProfileAt`) and only in a memory a profiling host sized for it: a
    // slot per hashed block start (`blockSlot`) of its address, its executions
    // and whether another block shared the slot.
    BLOCK_SLOTS: 1 << 20,
    BLOCK_SLOT: 12,
    // Past the slots, the same run's count of each `Mechanism`, a 64-bit word
    // each: a run of minutes makes billions of calls.
    MECHANISMS: 32,
    // Past the counts, the addresses the shared transfer went to by its hash
    // probe, a slot per hashed address (`blockSlot`): the address and how
    // many times -- the jumps between regions that no direct link took.
    TRANSFER_SLOT: 8,
    BLOCK_PROFILE_SIZE: (1 << 20) * 12 + 32 * 8 + (1 << 20) * 8,
});

/**
 * What a profiling run (`blockProfile`) counts beside its blocks, by the word
 * each takes past the slots (`mechanismAt`): how calls and returns went --
 * formed into the region, a wasm call, or a way out -- and the other
 * crossings whose cost a profile of the regions' functions cannot tell apart
 * from the guest's own work.
 */
export const Mechanism = Object.freeze({
    /** A transfer through the entry hash: a call out, or a jump to another region. */
    TRANSFER: 0,
    /** A direct call to a callee formed into the region: a jump. */
    CALL_FORMED: 1,
    /** A direct call out of the region as a wasm call (`callReturn`). */
    CALL_REL: 2,
    /** An indirect call out of the region as a wasm call. */
    CALL_INDIRECT: 3,
    /** A call that leaves the region to the host's dispatch. */
    CALL_LEFT: 4,
    /** An indirect call whose target was one of the callees formed in (`callTargets`). */
    CALL_PREDICTED: 5,
    /** A wasm call that came back other than by its `ret`: an exit gone up through it. */
    CALL_ELSEWHERE: 6,
    /** A `ret` back to a call whose callee is formed in: a jump. */
    RET_FORMED: 7,
    /** A `ret` that answered the wasm call waiting for it. */
    RET_TO_CALL: 8,
    /** A `ret` that left the region to the host's dispatch. */
    RET_LEFT: 9,
    /** An `rdtsc`, each a call into the host's clock. */
    RDTSC: 10,
    // A call out of its region -- a wasm call or a way out -- by why its
    // callee was not formed in (`Apart`), so the calls forming could take in
    // are told from the ones it cannot:
    /** more blocks than a callee formed in may have; */
    APART_BLOCKS: 11,
    /** more bytes; */
    APART_BYTES: 12,
    /** a way out other than `ret` and direct branches (an API call among them); */
    APART_SHAPE: 13,
    /** a call inside a callee already formed in; */
    APART_NESTED: 14,
    /** an indirect call with no callee predicted; */
    APART_UNPREDICTED: 15,
    /** a callee that would have been formed in, but the region was full; */
    APART_FULL: 16,
    /** an indirect call to none of the callees predicted and formed in. */
    APART_MISSED: 17,
    /** A call to a function that does nothing, returned from in the transfer (`emptyCalls`). */
    EMPTY_RETURN: 18,
    /** A direct call that found its callee in its address's first slot and called it there. */
    CALL_LINKED: 19,
    // A jump back inside a region, by how it is taken (a jump forward is a branch, never
    // counted): what the layout of the region's blocks costs.
    /** to the head of a loop around it, a wasm loop: the budget test and a branch; */
    JUMP_LOOP: 20,
    /** through the function's dispatch: the budget test and a `br_table` on the label; */
    JUMP_DISPATCH: 21,
    /** to a block inside a loop only the region's copies hold: out of the function. */
    JUMP_OUT: 22,
    /** A call out of its region to a callee another region translated (`stops`, translated-once.js). */
    APART_TRANSLATED: 23,
});

/** The names of `Mechanism`'s counts, by index. */
export const MECHANISM_NAMES = Object.freeze(Object.keys(Mechanism));

/**
 * The entry hash's slots under a layout: its slot shift says how many.
 *
 * @param {{ hashShift?: number }} layout
 */
export const hashSlotsOf = layout=>2 ** (32 - (layout.hashShift ?? 16));

/**
 * The tables' bytes under a layout, the entry hash last.
 *
 * @param {{ hashShift?: number }} layout
 */
export const tablesSize = layout=>Tables.HASH + hashSlotsOf(layout) * Tables.HASH_SLOT;

/**
 * Where a profiling run's block profile starts, from the tables' start: past them.
 *
 * @param {{ hashShift?: number }} layout
 */
export const blockProfileAt = layout=>tablesSize(layout);

/**
 * Where a profiling run's count of a `Mechanism` is, from the tables' start:
 * past the block profile's slots.
 *
 * @param {{ hashShift?: number }} layout @param {number} mechanism
 */
export const mechanismAt = (layout, mechanism)=>blockProfileAt(layout)
    + Tables.BLOCK_SLOTS * Tables.BLOCK_SLOT + mechanism * 8;

/**
 * Where a profiling run's slot of a transfer target is, from the tables'
 * start: past the counts of the mechanisms.
 *
 * @param {{ hashShift?: number }} layout @param {number} slot  a `blockSlot`
 */
export const transferTargetAt = (layout, slot)=>mechanismAt(layout, Tables.MECHANISMS)
    + slot * Tables.TRANSFER_SLOT;

/**
 * About one indirect call in this many is kept in the call profile's sixteen
 * pairs, picked by a hash of the count (`profileCall` in emit/integer.js): the
 * pairs then hold calls spread over the last thousand rather than the last
 * sixteen before a reading.
 */
export const CALL_STRIDE = 64;

/** What a call's count is multiplied by: one whose product's top bits are zero is kept. */
export const CALL_HASH = 0x9e3779b1;

/**
 * The block profile's slot for a block start: the top twenty bits of the
 * address times the golden ratio.
 *
 * @param {number} address
 */
export const blockSlot = address=>Math.imul(address, 0x9e3779b1) >>> 12;

/**
 * Where the first executor's state page lies when guest RAM starts at the
 * memory's start (`ownLayout`'s `ramBase` 0): past the guest's first page,
 * whose reads through a null pointer -- a mixer thread's before its creator set
 * the pointer -- find the zeroes they find on a page nobody maps, and short of
 * 4 KiB in from it, so its words are reached by an arm64 load's own offset.
 */
export const LOW_STATE = 4096;

/**
 * Where in the first executor's state page a growing layout keeps the mask a
 * read left untested is wrapped by (`ramFloor`, `wrapIntoRam`): the page's last
 * word, past the state block, the NaN record, the interrupt word and the call
 * stack's return addresses (`CallStack`, to 3600 at its deepest), short of the
 * wasm interpreter's statics (`state-page.test.js` holds them apart). One word,
 * the process's: every executor reads it.
 */
export const WRAP_WORD = 4092;

/**
 * What a growing memory holds past the RAM the wrap reaches: a read wrapped to
 * the RAM's last byte reads up to sixteen bytes on, and a field folded off a
 * wrapped sum (`wrappedFirst`) up to 64 KiB further.
 */
export const WRAP_SLACK = 2 * PAGE;

/**
 * Cork's own layout for a memory holding `ramSize` bytes of guest RAM.
 *
 * Guest RAM lies at `ramBase`: a page in, past the state page, unless the
 * guest maps nothing in its first 64 KiB -- a Windows program never does --
 * where it lies at 0 and the state page and the wasm interpreter's statics
 * lie inside that range, from `LOW_STATE`. RAM at 0 is RAM a load reaches
 * with no offset: on arm64 one instruction where the page's offset took two
 * more, and a store's bounds check -- arm64 checks a store wider than a byte,
 * which may otherwise write part of itself before it faults -- against a
 * limit one subtraction makes rather than a constant built in two.
 *
 * @param {{ ramSize: number, hashSlots?: number, processors?: number,
 *     ramBase?: number, bits?: 32 | 64, tablesAt?: number, ramFloor?: number,
 *     window?: number, codeBase?: number, far?: number, stateAt?: number }} options
 *     `hashSlots`: the entry hash's, a power of two (`Tables.HASH_SLOTS` unless given);
 *     `processors`: the process's executors, which `cpuid` says the machine has --
 *     a field only past one, so one processor's layout, and its translations, are
 *     what they were;
 *     `ramBase`: `PAGE` (the default) or 0;
 *     `stateAt`: with `ramBase` 0, where the state page lies, a multiple of `PAGE`, the
 *     tables a page past it unless `tablesAt` says: a process's own range of frames of a
 *     RAM its guest's addresses reach through the frame table, its space all the guest's;
 *     `bits`: 64 for long mode's state block (`longLayout`);
 *     `tablesAt`: where the tables lie, a multiple of `PAGE`, when not past RAM -- inside
 *     the guest's space, in a range the host keeps from it, so the memory need not reach
 *     past RAM's end to hold them;
 *     `ramFloor`: a growing memory's (RAM at 0, a power of two up to `ramSize`, a power
 *     of two too): the RAM it always holds, and the mask an untested read is wrapped by
 *     then read from the process's word at `wrap` (`WRAP_WORD`), which the host sets to
 *     the RAM the memory holds now, less one, as it grows;
 *     `window`: long mode's address space, 4 GiB (the default), 8 or 16 GiB
 *     (`wideLayout`); `codeBase`: a wide window's 4 GiB block its code lies in
 *     (`wideLayout`), 0 by default; `tablesAt` there places a second block's tables;
 *     `far`: long mode's only, where the table of far chunks lies (`FAR`): a process whose
 *     reservations reach past its window (`farBase`)
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function ownLayout({ ramSize, hashSlots = Tables.HASH_SLOTS, processors = 1,
    ramBase = PAGE, bits = 32, tablesAt, ramFloor, window = WINDOW, codeBase = 0, far, stateAt })
{
    if (stateAt !== undefined && (bits !== 32 || ramBase !== 0 || ramFloor !== undefined
        || stateAt % PAGE !== 0 || stateAt < 0))
    {
        throw new Error(`cork: a state page at ${stateAt}, not a page of a 32-bit layout whose`
            + ' RAM is at 0 and does not grow');
    }
    if (far !== undefined && (bits !== 64 || far % 4096 !== 0 || far <= 0))
    {
        throw new Error(`cork: a far table at ${far}, not on a page of a long mode layout`);
    }
    if (codeBase !== 0 && (window === WINDOW || codeBase % WINDOW !== 0 || codeBase < 0
        || codeBase >= window))
    {
        throw new Error(`cork: code at ${codeBase}, not a 4 GiB block of a wide window`);
    }
    if (window !== WINDOW && (bits !== 64 || !WIDE_WINDOWS.includes(window)))
    {
        throw new Error(`cork: a window of ${window} bytes, not long mode's 4, 8 or 16 GiB`);
    }
    if (tablesAt !== undefined && (tablesAt % PAGE !== 0 || tablesAt < 0))
    {
        throw new Error(`cork: tables at ${tablesAt}, not a page boundary`);
    }
    if (ramFloor !== undefined && ((bits !== 32 && window !== WINDOW) || ramBase !== 0
        || (ramSize & ramSize - 1) !== 0 || (ramFloor & ramFloor - 1) !== 0
        || ramFloor > ramSize || ramFloor < 2 * PAGE))
    {
        throw new Error(`cork: a growing layout's RAM is at 0 and a power of two from its`
            + ` floor (${ramFloor}) to its ceiling (${ramSize})`);
    }
    if (!(hashSlots >= 1 << 10 && hashSlots <= 1 << 26 && (hashSlots & (hashSlots - 1)) === 0))
    {
        throw new Error(`cork: ${hashSlots} entry hash slots is not a power of two`
            + ' from 2^10 to 2^26');
    }
    if (ramBase !== PAGE && ramBase !== 0)
    {
        throw new Error(`cork: guest RAM at ${ramBase}, not at 0 or one page in`);
    }
    const state = stateAt ?? (ramBase === 0 ? LOW_STATE : 0);
    if (bits === 64)
    {
        if (processors > 1 && window !== WINDOW)
        {
            throw new Error('cork: a wide window runs on one executor so far');
        }
        return window === WINDOW
            ? longLayout(state, ramBase, ramSize, hashSlots, tablesAt, ramFloor,
                processors, far, true)
            : wideLayout(window, ramSize, hashSlots, codeBase, tablesAt, far);
    }
    const fields = {
        bits: /** @type {32} */ (32),
        ramBase,
        ramSize,
        regs: state,
        eip: state + 32,
        previousIp: state + 36,
        eflags: state + 40,
        // The lazy flag record a region leaves (kind, result, two operands,
        // carry in), folded by whoever reads the word (`eflagsOf`).
        flagRecord: state + 44,
        x87: state + 64,
        x87Top: state + 192,
        x87Empty: state + 193,
        x87Control: state + 194,
        x87Status: state + 196,
        // The registers holding a quadword `fild`'s integer, the integer in the
        // eight bytes past each register's double: an interpreter's run, or a
        // thread's slice, may end between the load and the store.
        x87Exact: state + 198,
        xmm: state + 208,
        mxcsr: state + 336,
        fsBase: state + 340,
        gsBase: -1,
        counter: state + 344,
        // The indirect calls' profile: a flag the runtime sets, a count, and
        // sixteen (address, target) pairs, the last calls made while it is set.
        callProfile: state + 352,
        // The budget the run started with, past the call profile's sixteen pairs.
        origin: state + 488,
        stackLo: state + 492,
        stackHi: state + 496,
        stackSafe: state + 500,
        stackRoom: state + 504,
        // Past the state block, so a thread switch does not carry it.
        nanFirst: state + 1024,
        tables: tablesAt ?? (stateAt === undefined ? ramBase + ramSize : stateAt + PAGE),
        ...ramFloor === undefined ? {} : { ramFloor, wrap: state + WRAP_WORD },
        // The entry hash's slot is the top bits of eip times the golden ratio,
        // as many as the hash has slots for.
        hashShift: 32 - Math.log2(hashSlots),
        // Past `nanFirst` and short of the wasm interpreter's statics: a word
        // another executor stores when it needs this one's answer, which the
        // translated code reads at every back edge as the floor its budget is
        // looked at against (`spentTest`), so a slice ends there however long
        // it was given -- only where other executors run beside this one.
        // And the word beside it: the processor this executor is to the code it
        // runs, where leaf 1 of `cpuid` has it (its initial APIC id, EBX[31:24]).
        // A translation made for every executor (`sharedLayout`) reads it there;
        // whoever gives an executor its state page writes it (`apicWord`).
        // And the process's one lock word, in its first executor's page for every
        // executor (no state field: `executorLayout` leaves it where it is): taken
        // around a locked access no host atomic spans (`emit/locked.js` `lockHeld`).
        // And the executor's epoch, which its host counts up as a slice begins and
        // ends - odd inside one - for work that waits until no other executor holds
        // what it had loaded (the host's `afterQuiet`).
        ...processors > 1
            ? { processors, processor: 0, interrupt: state + 2048, apic: state + 2052,
                lockWord: state + 2056, epoch: state + 2060 } : {},
        ...stateAt === undefined ? {} : { place: stateAt },
    };
    return { ...fields, id: layoutId(fields) };
}

/**
 * The 64-bit state block (`STATE_BLOCK_SIZE_64`): the sixteen general
 * registers as quadwords, RIP, the flags word (eager: no record, which only
 * translated code leaves), the x87 block as the 32-bit layout has it, sixteen
 * XMM registers and FS's and GS's bases as quadwords; the counter, the call
 * profile and `origin` past them, `nanFirst` past the block.
 *
 * A growing one (`tablesAt`, `ramFloor`) is laid out as the 32-bit one is:
 * the tables inside the guest's space, the RAM held up to a power of two read
 * from the wrap word; its ceiling may be the whole window, 4 GiB, where the
 * host keeps the window's last page from the guest (an engine range) rather
 * than the layout leaving it out of RAM.
 *
 * @param {number} state @param {number} ramBase @param {number} ramSize
 * @param {number} hashSlots @param {number} [tablesAt] @param {number} [ramFloor]
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
function longLayout(state, ramBase, ramSize, hashSlots, tablesAt, ramFloor, processors = 1,
    /** @type {number | undefined} */ far = undefined, stackBounds = false)
{
    // The last page of the 4 GiB window is never RAM: translated code finds a
    // store window that crosses 4 GiB by that page's INACCESSIBLE flag alone.
    if (ramSize > (ramFloor === undefined ? 2 ** 32 - 4096 : 2 ** 32))
    {
        throw new RangeError('cork: long mode\'s RAM leaves the last page of 4 GiB');
    }
    const fields = {
        bits: /** @type {64} */ (64),
        ramBase,
        ramSize,
        regs: state,
        eip: state + 128,
        previousIp: state + 136,
        eflags: state + 144,
        x87: state + 160,
        x87Top: state + 288,
        x87Empty: state + 289,
        x87Control: state + 290,
        x87Status: state + 292,
        x87Exact: state + 294,
        xmm: state + 304,
        mxcsr: state + 560,
        fsBase: state + 568,
        gsBase: state + 576,
        counter: state + 584,
        callProfile: state + 592,
        origin: state + 728,
        ...stackBounds ? { stackLo: state + 732, stackHi: state + 736, stackSafe: state + 740,
            stackRoom: state + 744 } : {},
        // The shared emitter's record (`emit/flags.js`, `recordOffsets`): kind
        // and carry in as dwords, result and operands as quadwords.
        flagRecord: state + 768,
        nanFirst: state + STATE_BLOCK_SIZE_64,
        tables: tablesAt ?? ramBase + ramSize,
        ...ramFloor === undefined ? {} : { ramFloor, wrap: state + WRAP_WORD },
        hashShift: 32 - Math.log2(hashSlots),
        // As the 32-bit layout's: the word another executor asks through, the
        // processor this one is and the process's lock word, only where others run
        // beside it.
        ...processors > 1
            ? { processors, processor: 0, interrupt: state + 2048, apic: state + 2052,
                lockWord: state + 2056, epoch: state + 2060 } : {},
        // The process's table of far chunks (`FAR`), one for every executor.
        .../** @type {Record<string, number>} */ (far === undefined ? {} : { far }),
    };
    return { ...fields, id: layoutId(fields) };
}

/**
 * Far reservations: the space past long mode's 4 GiB window, from `BASE` to
 * `TOP`, which a process's memory does not reach. A reservation that does not
 * fit in the window is placed there, and each 64 KiB chunk of it the program
 * commits is given a frame of the window's RAM: the chunk's entry in the
 * process's table (`layout.far`, a dword a chunk) holds the frame less the
 * chunk's own low half, plus one - zero for a chunk with no frame, so a table
 * no one wrote is all unmapped. An access past 4 GiB adds its entry less one
 * to its address's low half, where it found one, and lands in the frame; the
 * frames of a commit run need not be adjacent, so an access across a chunk's
 * end is the interpreter's unless both entries are the same.
 *
 * The memory's length is what the program holds, not how far its reservations
 * reach: a browser collects without end once a thread holds a memory longer
 * than its limit (4 GiB in Chrome 157), and a 64-bit Unity player reserves
 * 512 MiB at a time, 8 GiB and more of space for megabytes of pages.
 */
export const FAR = Object.freeze({
    BASE: 2 ** 32,
    TOP: 2 ** 36,
    SHIFT: 16,
    CHUNK: 2 ** 16,
    ENTRIES: (2 ** 36 - 2 ** 32) / 2 ** 16,
    BYTES: (2 ** 36 - 2 ** 32) / 2 ** 16 * 4,
});

/**
 * The entry of the far chunk `address` lies in, as the table holds it: the
 * frame less the chunk's low half, plus one, as a dword; zero for none.
 *
 * @param {number} frame  the frame's address in the window, a multiple of `FAR.CHUNK`
 * @param {number} address  the chunk's far address
 */
export const farEntry = (frame, address)=>((frame - (address % 2 ** 32)) + 1) >>> 0;

/**
 * Where the far chunk's entry lies in the table, or -1 for an address outside
 * the far space.
 *
 * @param {{ far?: number, window?: number }} layout @param {number} address
 */
export const farSlot = (layout, address)=>(layout.far === undefined
    || address < farBase(layout) || address >= FAR.TOP ? -1
    : layout.far + Math.floor((address - farBase(layout)) / FAR.CHUNK) * 4);

/**
 * Where a layout's far space begins: past its window, 4 GiB in the 4 GiB layout,
 * the window's end over a wide one (whose RAM past 4 GiB is its own).
 *
 * @param {{ window?: number }} layout
 */
export const farBase = layout=>layout.window ?? WINDOW;

/**
 * The bytes of a layout's table of far chunks: a dword for each chunk from its
 * far base to `FAR.TOP`.
 *
 * @param {{ window?: number }} layout
 */
export const farBytes = layout=>(FAR.TOP - farBase(layout)) / FAR.CHUNK * 4;

/** Long mode's address space unless a layout says otherwise: 4 GiB, RAM in the one memory. */
export const WINDOW = 2 ** 32;

/** The larger windows a process may be given (`wideLayout`). */
export const WIDE_WINDOWS = Object.freeze([2 ** 33, 2 ** 34]);

/**
 * Long mode over a window of 8 or 16 GiB: the long layout's state block, with
 * the guest's RAM in a memory of its own -- a `memory64` memory, the module's
 * second (`ramMemory`), the guest's address 0 at its 0 -- and the state page
 * and tables alone in the first, which translated code keeps addressing with
 * 32 bits. The page flags, a byte per 4 KiB of the window, and the pages' code
 * granules, two bytes per page, lie between the state page and the tables,
 * whose own have room for 4 GiB's; past them, a page holding the span of
 * code the stores since the runtime last looked reached (`staleSpan`), as
 * quadwords. As in 4 GiB, the window's last page is never RAM.
 *
 * The process's code lies in one 4 GiB block of the window, from `codeBase`
 * (a 64-bit image without relocations at 0x140000000 is in the one from
 * 4 GiB): the translator keeps an instruction's address as its offset in the
 * block, 32 bits as in 4 GiB, and the block's start goes into RIP where an
 * address leaves the translated code -- RIP written back, a return address,
 * a RIP-relative operand -- and comes out of a target that enters it.
 *
 * A process translates two such blocks, each with a runtime of its own:
 * the image's, and the one below 4 GiB, where the system's libraries, the
 * heap and a JIT's pages lie (`codeBase` 0). Each keeps its own tables, the
 * second's past the first's (`tablesAt`); the page flags, code granules and
 * stale span are the window's, one for both.
 *
 * @param {number} window @param {number} ramSize @param {number} hashSlots
 * @param {number} codeBase @param {number} [tablesAt]
 * @param {number} [far]  where its table of far chunks lies, past the window (`farBase`)
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
function wideLayout(window, ramSize, hashSlots, codeBase, tablesAt, far){
    if (!(ramSize > 0 && ramSize <= window - 4096 && ramSize % 4096 === 0))
    {
        throw new RangeError(`cork: ${ramSize} bytes of RAM in a window of ${window}`);
    }
    /** @type {Record<string, any>} */
    const fields = { ...longLayout(LOW_STATE, 0, 4096, hashSlots), ramSize, window,
        ramMemory: 1, pageFlags: PAGE, codeRanges: PAGE + window / 4096,
        staleSpan: PAGE + window / 4096 * 3,
        tables: tablesAt ?? PAGE * 2 + window / 4096 * 3, codeBase,
        .../** @type {Record<string, number>} */ (far === undefined ? {} : { far }) };
    delete fields.id;
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}

/**
 * The bits of a layout's window: 32 for 4 GiB, 33 or 34 for a wide one. An
 * access reaching `2 ** windowBits` faults (#GP).
 *
 * @param {{ window?: number }} layout
 */
export const windowBits = layout=>Math.log2(layout.window ?? WINDOW);

/**
 * The room each side of esp a region's stack window may take with the short
 * proof (`writeStackBounds`): a window within it is checked against the safe
 * range alone, one compare.
 */
export const STACK_SLACK = 0x10000;

/**
 * Names a thread's stack, `[low, high)` - a run readable, writable and of one
 * frame delta (decisions B13) - in a state block laid out by `layout`: its
 * bounds, and the range esp may lie in for a window of `STACK_SLACK` each side
 * to fit (`stackSafe`, `stackRoom`; one no esp is in where the stack is
 * smaller). What the kernel writes for a thread, and a harness for an image.
 *
 * @param {DataView} view
 * @param {{ stackLo?: number, stackHi?: number, stackSafe?: number, stackRoom?: number }} layout
 * @param {number} low @param {number} high
 */
export function writeStackBounds(view, layout, low, high){
    if (layout.stackLo === undefined || layout.stackHi === undefined
        || layout.stackSafe === undefined || layout.stackRoom === undefined)
    {
        return;
    }
    const room = high - low - 2 * STACK_SLACK;
    view.setUint32(layout.stackLo, low >>> 0, true);
    view.setUint32(layout.stackHi, high >>> 0, true);
    view.setUint32(layout.stackSafe, room >= 0 ? low + STACK_SLACK >>> 0 : 0xffffffff, true);
    view.setUint32(layout.stackRoom, Math.max(0, room), true);
}

/** The fields of a layout that lie in an executor's state page, each its own. */
const STATE_FIELDS = Object.freeze(['regs', 'eip', 'previousIp', 'eflags', 'flagRecord',
    'x87', 'x87Top', 'x87Empty', 'x87Control', 'x87Status', 'x87Exact', 'xmm', 'mxcsr',
    'fsBase', 'gsBase', 'counter', 'callProfile', 'origin', 'stackLo', 'stackHi', 'stackSafe',
    'stackRoom',
    'nanFirst', 'interrupt',
    'apic', 'epoch']);

/**
 * What an executor's `apic` word holds while it is processor `processor`: the
 * number where `cpuid`'s leaf 1 answers it, EBX[31:24].
 *
 * @param {number} processor
 */
export const apicWord = processor=>processor << 24;

/**
 * Where the page flags lie: the process's, which every executor of it reads and
 * writes (`executorLayout`), or the layout's own tables'.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export const pageFlagsAt = layout=>layout.pageFlags ?? layout.tables + Tables.PAGE_FLAGS;

/**
 * Where the frame table lies (`Tables.MMU`): one for the machine, as the page
 * flags are, where a host names it; the layout's own otherwise.
 *
 * @param {{ tables: number, mmu?: number }} layout
 */
export const mmuAt = layout=>layout.mmu ?? layout.tables + Tables.MMU;

/** `PageFlag.INACCESSIBLE`'s value: `pages.js`, which defines it, imports this module. */
const INACCESSIBLE_PAGE = 1;

/**
 * Where a read left untested finds `address`: in RAM, as it is; past RAM,
 * modulo the largest power of two not above RAM's size, counted from that
 * many bytes below RAM's end. With RAM a power of two that is the address
 * modulo the size; with any other, the top of RAM, so an address past RAM
 * lands at the same distance from RAM's end whatever the size: the system's
 * shared page at 0x7FFE0000 in a RAM short of it at RAM's end less 128 KiB,
 * where the host keeps it (`readThrough`). The interpreters read a page given
 * to them that way through this; the emitter's `wrapIntoRam` is the same.
 *
 * @param {number} address @param {number} ramSize
 */
export function wrappedAddress(address, ramSize){
    const at = address >>> 0;
    if (at < ramSize)
    {
        return at;
    }
    const below = (ramSize & ramSize - 1) === 0 ? ramSize : 2 ** Math.floor(Math.log2(ramSize));
    return (at & below - 1) + (ramSize - below);
}

/**
 * The frames of `[from, to)` mapped where the host keeps their bytes in the RAM:
 * at the address an untested read wraps them to (`wrappedAddress`), as the
 * system's shared page lies in a RAM short of it (a `readThrough` range). Their
 * pages stay closed: a store faults, a read through the table finds them.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ tables: number, mmu?: number, ramBase: number, ramSize: number,
 *     ramMemory?: number }} layout
 * @param {number} from @param {number} to
 */
export function mapFramesThrough(memory, layout, from, to){
    if (layout.ramMemory !== undefined || to <= from)
    {
        return;
    }
    const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
    for (let frame = from >>> 16; frame <= (to - 1) >>> 16; frame++)
    {
        const address = frame * 0x10000;
        table[frame] = (wrappedAddress(address, layout.ramSize) - address) >>> 0;
    }
    markSeams(table, (from >>> 16) - 1, (to - 1) >>> 16);
}

/**
 * Each frame of `[first, last]` marked SEAM where the next frame does not follow
 * it in the RAM: its delta differs, or it is not mapped (`Tables.MMU_SEAM`). Who
 * writes an entry marks the seams about it, in the entry itself.
 *
 * @param {Uint32Array | Int32Array} table @param {number} first @param {number} last
 */
export function markSeams(table, first, last){
    for (let frame = Math.max(0, first); frame <= Math.min(last, table.length - 2); frame++)
    {
        const next = table[frame + 1];
        const apart = (next & Tables.MMU_CHECK) !== 0
            || (next & ~Tables.MMU_BITS) !== (table[frame] & ~Tables.MMU_BITS);
        table[frame] = (apart ? table[frame] | Tables.MMU_SEAM
            : table[frame] & ~Tables.MMU_SEAM) >>> 0;
    }
}

/**
 * Where the null frame lies, as an offset from the RAM's start (a frame's
 * place): the 64 KiB-aligned frame in the room past the frame table.
 *
 * @param {{ tables: number, mmu?: number, ramBase: number }} layout
 */
export const nullFrameOf = layout=>Math.ceil((mmuAt(layout) + Tables.MMU_SIZE - layout.ramBase)
    / 0x10000) * 0x10000;

/**
 * The frame table made whole (`roadmap/mmu.md`): a frame past the RAM that has
 * no entry yet maps to the null frame with CHECK, so an access there reaches the
 * page flags and faults, not past the memory's end. A wide window's RAM, its
 * own memory, has no table.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function closeFramesPastRam(memory, layout){
    if (layout.ramMemory !== undefined)
    {
        return;
    }
    const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
    const nullFrame = nullFrameOf(layout);
    const first = Math.ceil(layout.ramSize / 0x10000);
    for (let frame = first; frame < table.length; frame++)
    {
        if (table[frame] === 0)
        {
            table[frame] = (nullFrame - frame * 0x10000 | Tables.MMU_CHECK) >>> 0;
        }
    }
    // The RAM's last frame is followed by none of the RAM.
    markSeams(table, first - 1, first - 1);
    // Their pages closed: a store there faults, not into the null frame.
    const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), 1 << 20);
    for (let page = first * 16; page < flags.length; page++)
    {
        flags[page] |= INACCESSIBLE_PAGE;
    }
}

/**
 * Maps the guest's frame `frame` to the RAM's at `physical` (a frame's place, as
 * `nullFrameOf` gives one), or to the null frame with CHECK (-1), and marks the
 * seams about it. The frame before it and the entry itself carry SEAM while it
 * changes, so no access runs across a frame's end into a place not yet its.
 *
 * @param {Uint32Array | Int32Array} table  the frame table, its first entry frame 0's
 * @param {{ tables: number, mmu?: number, ramBase: number }} layout
 * @param {number} frame @param {number} physical
 * @param {boolean} [closed]  a page of the frame is closed: CHECK, so every access to
 *     it reads the page flags (`markFrameClosed`)
 */
export function mapFrame(table, layout, frame, physical, closed = false){
    const address = frame * 0x10000;
    if (frame > 0)
    {
        Atomics.or(table, frame - 1, Tables.MMU_SEAM);
    }
    const entry = physical < 0 ? nullFrameOf(layout) - address | Tables.MMU_CHECK
        : physical - address | (closed ? Tables.MMU_CHECK : 0);
    Atomics.store(table, frame, entry | Tables.MMU_SEAM);
    markSeams(table, frame - 1, frame);
}

/**
 * Raises or drops CHECK on a mapped frame as one of its pages is closed or none is: an
 * entry without CHECK says every page of its frame is readable (`roadmap/mmu.md`), so a
 * read the translator leaves untested still faults on a page the program closed. A frame
 * not mapped (the null frame's) keeps its CHECK. The seams about it follow.
 *
 * @param {Uint32Array | Int32Array} table @param {{ tables: number, mmu?: number,
 *     ramBase: number }} layout @param {number} frame @param {boolean} closed
 */
export function markFrameClosed(table, layout, frame, closed){
    const entry = Atomics.load(table, frame);
    const unmapped = (entry & Tables.MMU_CHECK) !== 0 && (entry & ~Tables.MMU_BITS)
        === ((nullFrameOf(layout) - frame * 0x10000) & ~Tables.MMU_BITS);
    if (unmapped || ((entry & Tables.MMU_CHECK) !== 0) === closed)
    {
        return;
    }
    Atomics.store(table, frame, closed ? entry | Tables.MMU_CHECK : entry & ~Tables.MMU_CHECK);
    markSeams(table, frame - 1, frame);
}

/**
 * The delta the frame table holds for the frame of guest address `address`:
 * where a host or the translator reads guest bytes in the memory, `ramBase +
 * address + delta`. A wide window's RAM is a memory of its own, with no table.
 *
 * @param {Uint8Array | DataView} memory  a view of the whole memory
 * @param {{ tables: number, mmu?: number, ramMemory?: number }} layout @param {number} address
 */
export function frameDelta(memory, layout, address){
    if (layout.ramMemory !== undefined)
    {
        return 0;
    }
    const at = mmuAt(layout) + (address >>> Tables.MMU_SHIFT) * 4;
    const view = memory instanceof DataView ? memory
        : new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    return at + 4 <= view.byteLength ? (view.getUint32(at, true) & ~Tables.MMU_BITS) >>> 0 : 0;
}

/**
 * Where the pages' code granules lie, as the page flags.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export const codeRangesAt = layout=>layout.codeRanges ?? layout.tables + Tables.CODE_RANGES;

/**
 * Where the regions' entered bytes lie (`Tables.USED`), as the page flags: the
 * process's, whichever executor entered.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export const usedAt = layout=>layout.used ?? layout.tables + Tables.USED;

/**
 * The byte of `usedAt` an entry sets: buckets by a multiplicative hash of the
 * address, two entries in one bucket each read as entered when either was.
 *
 * @param {number} eip
 */
export const usedSlot = eip=>Math.imul(eip | 0, 0x9e3779b1) >>> 14;

/**
 * Bytes an executor past the first keeps of a memory for its own, past the
 * first executor's: a state page -- the state block, `nanFirst`, the wasm
 * interpreter's statics -- then tables of its own, as large as the layout's.
 * Its translations, its entry hash and its call stack are its own; guest RAM
 * is the process's.
 *
 * @param {{ hashShift?: number }} layout
 */
export const executorBytes = layout=>PAGE + Math.ceil(tablesSize(layout) / PAGE) * PAGE;

/**
 * Where the first executor's state page lies, which `executorLayout` and
 * `sharedLayout` take every state field's place in a page from.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout  `ownLayout`'s
 */
export const statePageOf = layout=>layout.regs;

/**
 * A layout's fields as a state block's views read them: each state field from
 * the start of its executor's state page rather than from the memory's -- the
 * same on every executor, which a thread's context taken from one block and
 * put into another depends on.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout  `ownLayout`'s
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function blockFields(layout){
    /** @type {Record<string, any>} */
    const fields = { ...layout };
    for (const name of STATE_FIELDS)
    {
        if (typeof fields[name] === 'number' && fields[name] >= 0)
        {
            fields[name] -= statePageOf(layout);
        }
    }
    return /** @type {any} */ (fields);
}

/**
 * Cork's own layout moved to another executor's state page at `base`, a
 * multiple of `PAGE`: the state fields from `base` as the first executor's are
 * from its own page's start, the tables past the page. Translated code addresses all of them by
 * constants, so a translation is the executor's own and the layout's id tells.
 * The page flags and the code granules stay the first executor's: whether a
 * page may be read, and whether a store into it reaches code some executor
 * runs, is the process's, and a store on any executor has to find it. The
 * executor is processor `index` of the layout's (`processors`), the one `cpuid`
 * names to code translated for it.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout  the first
 *     executor's (`ownLayout`)
 * @param {number} base
 * @param {number} [index]  which executor: 1 for the first past the process's own
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function executorLayout(layout, base, index = 1){
    if (base % PAGE !== 0 || base < layout.tables + tablesSize(layout))
    {
        throw new Error(`layout: an executor's page at ${base} is not one past the first's`);
    }
    /** @type {Record<string, any>} */
    const fields = { ...layout };
    delete fields.id;
    for (const name of STATE_FIELDS)
    {
        if (typeof fields[name] === 'number' && fields[name] >= 0)
        {
            fields[name] += base - statePageOf(layout);
        }
    }
    fields.tables = base + PAGE;
    if (layout.processors !== undefined)
    {
        if (!(index >= 1 && index < layout.processors))
        {
            throw new Error(`layout: executor ${index} of ${layout.processors}`);
        }
        fields.processor = index;
    }
    fields.pageFlags = pageFlagsAt(layout);
    fields.codeRanges = codeRangesAt(layout);
    fields.used = usedAt(layout);
    fields.mmu = mmuAt(layout);
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}

/**
 * The process's shared layout over `layout`, its first executor's (`ownLayout`): the
 * state fields where they are in every executor's state page, the tables at 0 --
 * both offsets from the bases each instance is given (`emit/bases.js`) -- and the
 * page flags and code granules where they are, the process's own. A translation
 * made for it runs on every executor of the process, so it is made, kept and
 * compiled once; its id is the same on all of them. No processor is named in it:
 * which executor runs a translation is not known when it is made.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function sharedLayout(layout){
    if (layout.pageFlags !== undefined && layout.window === undefined)
    {
        throw new Error('layout: the shared layout is made from the first executor\'s');
    }
    /** @type {Record<string, any>} */
    const fields = { ...layout };
    delete fields.id;
    delete fields.processor;
    // Each field where it lies in a state page, from the page's start.
    for (const name of STATE_FIELDS)
    {
        if (typeof fields[name] === 'number' && fields[name] >= 0)
        {
            fields[name] -= statePageOf(layout);
        }
    }
    // The interrupt word stays, from each executor's state base: the process's
    // own executor runs this layout too, and the others' words are never stored.
    fields.pageFlags = pageFlagsAt(layout);
    fields.codeRanges = codeRangesAt(layout);
    fields.used = usedAt(layout);
    fields.mmu = mmuAt(layout);
    fields.tables = 0;
    fields.shared = true;
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}

/** The fields an executor's layout names in its process's range, past the state fields. */
const RANGE_FIELDS = Object.freeze(['tables', 'wrap', 'lockWord', 'far', 'pageFlags',
    'codeRanges', 'used', 'mmu']);

/**
 * The layout a process's translations are made for: `layout` with its process's range
 * (`place`) moved `by` towards 0 - the whole way unless told - and marked `placed`. A
 * translation made for it writes each address in the range as one to be moved
 * (`emit/bases.js`), and is moved where the range lies as it is loaded (`withRangeAt`):
 * its bytes, its key and its kept functions are the same wherever the process's range
 * lies, in any run. A layout with no range is given back as it is.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number} [by]  a test's, to make one marked but where it is (0)
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function placedLayout(layout, by = layout.place){
    const place = layout.place;
    if (place === undefined || by === undefined)
    {
        return layout;
    }
    if (layout.placed === true)
    {
        throw new Error('layout: a placed layout placed again');
    }
    /** @type {Record<string, any>} */
    const fields = { ...layout };
    delete fields.id;
    // A shared layout's state fields and tables are offsets from the instance's bases.
    for (const name of layout.shared === true ? RANGE_FIELDS.slice(1)
        : [...STATE_FIELDS, ...RANGE_FIELDS])
    {
        const at = fields[name];
        if (typeof at === 'number' && (name !== 'gsBase' || at >= 0))
        {
            if (at < place)
            {
                throw new Error(`layout: ${name} at ${at}, before its process's range at ${place}`);
            }
            fields[name] = at - by;
        }
    }
    fields.place = place - by;
    fields.placed = true;
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}

/**
 * Where an executor's state block and tables are, as the shared layout's
 * instances are given them: `layout` is the executor's own (`executorLayout`).
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {{ stateBase: number, tablesBase: number }}
 */
export const basesOf = layout=>({ stateBase: layout.regs, tablesBase: layout.tables });

/**
 * The identity of a layout, for cache keys: every field's value, hashed.
 *
 * @param {Record<string, number | string>} fields
 */
export function layoutId(fields){
    let hash = FNV_OFFSET;
    for (const key of Object.keys(fields).sort())
    {
        hash = fnv1aString(`${key}=${fields[key]};`, hash);
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * How many wasm pages a memory with this layout needs.
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number} bytes  the tables' and what lies past them
 */
export function pagesFor(layout, bytes){
    if (layout.ramMemory !== undefined)
    {
        return Math.ceil((layout.tables + bytes) / PAGE);
    }
    // A growing memory starts holding its floor's RAM and the slack past it.
    const floor = layout.ramFloor === undefined ? 0 : layout.ramFloor + WRAP_SLACK;
    return Math.ceil(Math.max(layout.tables + bytes, floor) / PAGE);
}
