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
import { FRAME_CHECK, FRAME_OUT, FRAME_TRIMMED, deltaOf, frameAt, frameBits,
    frameDelta as entryDelta, isUnmapped, markSeams } from '@bottlify/cellar';
import { STATE_PLACES } from './state-places.js';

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
 * What lies at `layout.tables`, as offsets from it: first what is one for the process,
 * then from `OWN` what each executor has of its own. The process's begin with the
 * page-flag table, one byte per 4 KiB page of the 4 GiB space; then two bytes per page:
 * the first and one past the last 32-byte granule of the page that holds translated code,
 * so a store into the page's data beside its code is not a store into code.
 */
const CODE_RANGES = 1 << 20;
/**
 * Past the code granules, a byte per bucket of entries (`usedSlot`) that a
 * region's function marks as it is entered (`usedAt`, `ENTERED_NOW`), the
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
/**
 * Where the tables an executor has of its own begin (`executorLayout`), with the bytes the
 * stores into code pages since the runtime last looked span (the lowest address,
 * complemented so that zero is none, and one past the highest).
 */
const OWN = NULL_FRAME + (1 << 17);
/**
 * The entry hash, last of the tables: its size is the layout's (`hashSlots`). Open
 * addressing over the guest address, slots of the address, the region's index in the
 * function table, the block's label and the x87 top it was compiled for (8 for any); an
 * empty slot holds address 0, a removed one all ones. It begins on a page, as a block of code
 * has whole pages of it (`slotOf`).
 */
const HASH = Math.ceil((OWN + 16) / 4096) * 4096;
/** The hash's formula (`slotOf` in entries.js): the bits of an address within a block of code
 * that keeps its entries together, the bits of a slot within the block's, the factor, and the
 * slots looked at one beside another before a search leaves the block. */
export const HASH_BLOCK = 13, HASH_WITHIN = 1023, HASH_FACTOR = 0x9e3779b1, HASH_NEAR = 16;
/** By the same factor, how far a product goes down to its slot of the block profile (`blockSlot`)
 * and to its entered byte (`usedSlot`). */
export const BLOCK_SHIFT = 12, USED_SHIFT = 14;

export const Tables = Object.freeze({
    PAGE_FLAGS: 0,
    PAGE_FLAGS_SIZE: 1 << 20,
    OWN,
    STALE_LOW: OWN,
    STALE_END: OWN + 4,
    // Transfers between regions through the hash, counted when a run asks.
    TRANSFERS: OWN + 12,
    CODE_RANGES,
    CODE_GRANULE_SHIFT: 5,
    USED,
    USED_SIZE: 1 << 18,
    MMU,
    MMU_SIZE: 1 << 18,
    MMU_SHIFT: 16,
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

/** A slot of the entry hash (`Tables.HASH_SLOT`): the address, the region's place in the function
 * table, the block's label, the x87 top it is for and what an empty function answers. */
export const EntrySlot = Object.freeze({ KEY: 0, INDEX: 4, LABEL: 8, TOP: 10, EMPTY: 11 });

/** A slot of the block profile (`Tables.BLOCK_SLOT`): the block's start, its executions, and
 * whether another block shared the slot. */
export const BlockSlot = Object.freeze({ START: 0, COUNT: 4, SHARED: 8 });

/** A slot of the transfers' targets (`Tables.TRANSFER_SLOT`): the address and how many times. */
export const TransferSlot = Object.freeze({ TARGET: 0, COUNT: 4 });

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
    /** An access group's window looked at by the helper: a flag up on a page it reaches. */
    WINDOW_HIT: 24,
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
 * The tables' bytes under a layout, the entry hash last - and past it, in a memory64
 * (8-byte frame entries) under a 32-bit space, its frame table and the null frame's room,
 * which the dword table's place has no room for (`wideTableAt`).
 *
 * @param {{ hashShift?: number, entryBytes?: number, space?: number }} layout
 */
export const tablesSize = layout=>wideTableAt(layout)
    + (layout.entryBytes === 8 && layout.space === undefined ? WIDE_TABLE_BYTES : 0);

/** Where a 32-bit layout's 8-byte frame table lies past its tables' start: past the hash. @param {{ hashShift?: number }} layout */
const wideTableAt = layout=>Tables.HASH + hashSlotsOf(layout) * Tables.HASH_SLOT;

/** A 4 GiB space's 8-byte frame table and the null frame's 128 KiB of room. */
const WIDE_TABLE_BYTES = (1 << 19) + (1 << 17);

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
export const blockSlot = address=>Math.imul(address, HASH_FACTOR) >>> BLOCK_SHIFT;

/**
 * Where the first executor's state page lies when guest RAM starts at the
 * memory's start (`ownLayout`'s `ramBase` 0): past the guest's first page,
 * whose reads through a null pointer -- a mixer thread's before its creator set
 * the pointer -- find the zeroes they find on a page nobody maps, and short of
 * 4 KiB in from it, so its words are reached by an arm64 load's own offset.
 */
export const LOW_STATE = 4096;

/**
 * Where in the first executor's state page the word lies that says how far a space's run
 * reaches (`runTop`): the page's last, past the state block, the NaN record, the interrupt word
 * and the call stack's return addresses (`CallStack`, to 3620 at its deepest), short of what the
 * host uses (`STATE_SPARE_AT`; `state-page.test.js` holds them apart). One word, the process's:
 * every executor reads it.
 */
export const RUN_TOP_WORD = 4092;

/** From where an executor's state page is the host's to use, and the bytes from its start that are
 * closed to the program where the page lies among the program's own addresses. */
export const STATE_SPARE_AT = 4096;
export const STATE_HELD = 16384;

/** Where in it the host puts the count an `rdtsc` answers (`layout.tsc`), past the executors'
 * words (`executorControls`). */
const TSC_COUNT = 2064;

/** The widest access most reads make: the word `runTop` names is short of the top by it. */
export const WIDEST = 16;

/** The guest's first 64 KiB, which no program has: a space's one run is read past them. */
export const NULL_RANGE = 0x10000;

/**
 * What an executor's `runTop` word says for a run whose memory reaches `top` bytes: how far
 * past the null range an access of `WIDEST` bytes may begin. Code compares with the word, so
 * a top that rises has nothing translated again.
 *
 * @param {number} top
 */
export const runReach = top=>top - NULL_RANGE - WIDEST + 1;

/**
 * Three Cellar words in each state page, followed by their wait count
 * at +2060. Only the first page's lock and interrupt are used. The APIC
 * word belongs to the individual executor. Both instruction widths use
 * this layout and the same offsets in already compiled modules.
 * @param {number} state @param {number} processors
 */
function executorControls(state, processors){
    const interrupt = state + 2048;
    return { processors, processor: 0, interrupt, apic: interrupt + 4, lockWord: interrupt + 8 };
}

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
 *     ramBase?: number, bits?: 32 | 64, tablesAt?: number,
 *     space?: number, codeBase?: number, stateAt?: number, address?: 'i32' | 'i64',
 *     entryBytes?: 4 | 8 }} options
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
 *     `space`: long mode's address space past 4 GiB, a power of two up to 64 GiB
 *     (`spaceLayout`): every access through the frame table; `codeBase`: its 4 GiB block
 *     the code lies in, 0 by default; `tablesAt` there places a second block's tables;
 *     `address` and `entryBytes`: the memory's, as Cellar gives them (`createMemory`): a
 *     memory64's (`i64`, 8) where it is past 4 GiB, a space's (`stateAt`) alone, every access
 *     an i64 address and every frame entry a delta of the whole address
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function ownLayout({ ramSize, hashSlots = Tables.HASH_SLOTS, processors = 1,
    ramBase = PAGE, bits = 32, tablesAt, space = LOW_SPACE, codeBase = 0, stateAt,
    address = 'i32', entryBytes = 4 })
{
    if ((address === 'i64') !== (entryBytes === 8) || (address === 'i64' && stateAt === undefined))
    {
        throw new Error(`cork: a memory of ${address} addresses and ${entryBytes}-byte frame`
            + ' entries: a memory64\'s are 8 bytes, a memory32\'s 4, and only a space lies in one');
    }
    /** A memory64's fields, none in a memory32: its layouts and translations are what they were. */
    const wide = address === 'i64' ? { address, entryBytes: /** @type {8} */ (8) } : {};
    if (stateAt !== undefined && (ramBase !== 0
        || stateAt % PAGE !== 0 || stateAt < 0 || (bits === 64 && space === LOW_SPACE)))
    {
        throw new Error(`cork: a state page at ${stateAt}, not a page of a layout whose RAM is`
            + ' at 0 (in long mode, a space\'s)');
    }
    if (codeBase !== 0 && (space === LOW_SPACE || codeBase % LOW_SPACE !== 0 || codeBase < 0
        || codeBase >= space))
    {
        throw new Error(`cork: code at ${codeBase}, not a 4 GiB block of a space`);
    }
    if (space !== LOW_SPACE && (bits !== 64 || !SPACES.includes(space)))
    {
        throw new Error(`cork: a space of ${space} bytes, not long mode's 4 GiB to 64 GiB`);
    }
    if (tablesAt !== undefined && (tablesAt % PAGE !== 0 || tablesAt < 0))
    {
        throw new Error(`cork: tables at ${tablesAt}, not a page boundary`);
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
        return space === LOW_SPACE
            ? longLayout(state, ramBase, ramSize, hashSlots, tablesAt, processors, true, wide)
            : spaceLayout(space, ramSize, hashSlots, codeBase, tablesAt, stateAt, processors, wide);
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
        tsc: state + TSC_COUNT,
        tables: tablesAt ?? (stateAt === undefined ? ramBase + ramSize : stateAt + PAGE),
        ...wide,
        // The entry hash's slot is the top bits of eip times the golden ratio,
        // as many as the hash has slots for.
        hashShift: 32 - Math.log2(hashSlots),
        // Past `nanFirst` and short of the host's part of the page: a word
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
        ...processors > 1 ? executorControls(state, processors) : {},
        ...stateAt === undefined ? {} : { place: stateAt },
    };
    // A memory64's 8-byte table past the hash (`wideTableAt`).
    const mmu = entryBytes === 8 ? { mmu: fields.tables + wideTableAt(fields) } : {};
    const named = /** @type {Record<string, number | string>} */ ({ ...fields, ...mmu });
    return { ...fields, ...mmu, id: layoutId(named) };
}

/**
 * The 64-bit state block (`STATE_BLOCK_SIZE_64`): the sixteen general
 * registers as quadwords, RIP, the flags word (eager: no record, which only
 * translated code leaves), the x87 block as the 32-bit layout has it, sixteen
 * XMM registers and FS's and GS's bases as quadwords; the counter, the call
 * profile and `origin` past them, `nanFirst` past the block.
 *
 * @param {number} state @param {number} ramBase @param {number} ramSize
 * @param {number} hashSlots @param {number} [tablesAt]
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
function longLayout(state, ramBase, ramSize, hashSlots, tablesAt, processors = 1,
    stackBounds = false, wide = {})
{
    // The last page of the 4 GiB window is never RAM: translated code finds a
    // store window that crosses 4 GiB by that page's INACCESSIBLE flag alone.
    if (ramSize > 2 ** 32 - 4096)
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
        tsc: state + TSC_COUNT,
        tables: tablesAt ?? ramBase + ramSize,
        hashShift: 32 - Math.log2(hashSlots),
        ...wide,
        // As the 32-bit layout's: the word another executor asks through, the
        // processor this one is and the process's lock word, only where others run
        // beside it.
        ...processors > 1 ? executorControls(state, processors) : {},
    };
    return { ...fields, id: layoutId(fields) };
}

/** Long mode's address space unless a layout says otherwise: 4 GiB. */
export const LOW_SPACE = 2 ** 32;

/** The larger spaces a 64-bit process may be given (`spaceLayout`): Cellar's frames reach 64 GiB. */
export const SPACES = Object.freeze([2 ** 33, 2 ** 34, 2 ** 35, 2 ** 36]);

/**
 * Long mode over a space past 4 GiB: the long layout's state block, every guest
 * address made a place in the memory by the frame table (`mmuAt`, a dword a
 * 64 KiB frame of the space, Cellar's 4-byte entries: a delta mod 2^32 of the
 * address's low half), the frame's index from the whole address. The page
 * flags, a byte per 4 KiB of the space, the pages' code granules, two bytes a
 * page, the span the stores into code reached (`staleSpan`, quadwords) and the
 * table lie between the state page and the tables, whose own have room for 4
 * GiB's; the null frame past the table.
 *
 * The process's code lies in one 4 GiB block of the space, from `codeBase`
 * (a 64-bit image without relocations at 0x140000000 is in the one from
 * 4 GiB): the translator keeps an instruction's address as its offset in the
 * block, 32 bits as in 4 GiB, and the block's start goes into RIP where an
 * address leaves the translated code -- RIP written back, a return address,
 * a RIP-relative operand -- and comes out of a target that enters it. A
 * process translates two such blocks, each with a runtime of its own, the
 * second's tables past the first's (`tablesAt`); the page flags, code
 * granules, stale span and frame table are the space's, one for both.
 *
 * @param {number} space @param {number} ramSize @param {number} hashSlots
 * @param {number} codeBase @param {number | undefined} tablesAt
 * @param {number | undefined} stateAt  a space's own range of frames, 0 where not given
 * @param {number} processors @param {{ address?: 'i64', entryBytes?: 8 }} wide  a memory64's
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
function spaceLayout(space, ramSize, hashSlots, codeBase, tablesAt, stateAt, processors, wide){
    if (!(ramSize > 0 && ramSize <= space && ramSize % 4096 === 0))
    {
        throw new RangeError(`cork: ${ramSize} bytes of RAM in a space of ${space}`);
    }
    const base = stateAt ?? 0;
    const pages = space / 4096;
    const mmu = base + PAGE * 2 + pages * 3;
    /** @type {Record<string, any>} */
    const fields = { ...longLayout(stateAt ?? LOW_STATE, 0, 4096, hashSlots, undefined,
        processors, true, wide), ramSize, space, pageFlags: base + PAGE,
    codeRanges: base + PAGE + pages, staleSpan: base + PAGE + pages * 3, mmu,
    tables: tablesAt ?? mmu + mmuBytes({ space, ...wide }) + PAGE, codeBase,
    ...stateAt === undefined ? {} : { place: stateAt } };
    delete fields.id;
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}


/**
 * The bits of a layout's space: 32 for 4 GiB, 33 to 36 past it. An access
 * reaching `2 ** spaceBits` faults (#GP).
 *
 * @param {{ space?: number }} layout
 */
export const spaceBits = layout=>Math.log2(layout.space ?? LOW_SPACE);

/**
 * Bytes of a layout's frame table: an entry for each 64 KiB of its space, 4 bytes or a
 * memory64's 8.
 *
 * @param {{ space?: number, entryBytes?: number }} layout
 */
export const mmuBytes = layout=>(layout.space ?? LOW_SPACE) / 0x10000 * (layout.entryBytes ?? 4);

/**
 * A layout's frame table as Cellar reads it (`FrameTable`): its words, or a memory64's
 * 8-byte entries.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ tables: number, mmu?: number, space?: number, entryBytes?: number }} layout
 * @returns {Uint32Array | BigInt64Array}
 */
export const frameTableOf = (memory, layout)=>(layout.entryBytes === 8
    ? new BigInt64Array(memory.buffer, mmuAt(layout), mmuBytes(layout) / 8)
    : new Uint32Array(memory.buffer, mmuAt(layout), mmuBytes(layout) / 4));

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
    'nanFirst', 'tsc', 'interrupt',
    'apic', 'runTop']);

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
 * @param {{ tables: number, pageFlags?: number }} layout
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
/** What `shutTo` answers for flat code over a run, likewise. */
const SHUT_TO_FLAT = 1 | 128;

/**
 * Where a read left untested finds `address`: in RAM, as it is; past RAM,
 * modulo the largest power of two not above RAM's size, counted from that
 * many bytes below RAM's end. With RAM a power of two that is the address
 * modulo the size; with any other, the top of RAM, so an address past RAM
 * lands at the same distance from RAM's end whatever the size: the system's
 * shared page at 0x7FFE0000 in a RAM short of it at RAM's end less 128 KiB,
 * where the host keeps it (`readThrough`). The interpreters read a page given
 * to them that way through this.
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
 *     entryBytes?: number }} layout
 * @param {number} from @param {number} to
 */
export function mapFramesThrough(memory, layout, from, to){
    if (to <= from)
    {
        return;
    }
    const table = frameTableOf(memory, layout);
    for (let frame = from >>> 16; frame <= (to - 1) >>> 16; frame++)
    {
        const address = frame * 0x10000;
        const delta = wrappedAddress(address, layout.ramSize) - address;
        if (table instanceof BigInt64Array)
        {
            table[frame] = BigInt(delta);
        }
        else
        {
            table[frame] = delta >>> 0;
        }
    }
    markSeams(table, (from >>> 16) - 1, (to - 1) >>> 16);
}

/**
 * Where the null frame lies, as an offset from the RAM's start (a frame's
 * place): the 64 KiB-aligned frame in the room past the frame table.
 *
 * @param {{ tables: number, mmu?: number, ramBase: number, space?: number }} layout
 */
export const nullFrameOf = layout=>Math.ceil((mmuAt(layout) + mmuBytes(layout) - layout.ramBase)
    / 0x10000) * 0x10000;

/**
 * Whether this executor lays out the tables its process shares, the page flags and the
 * frame table: the first alone. Another opens over them in use, and closing what lies past
 * the RAM's size there took from the program the pages it held.
 *
 * @param {{ processor?: number }} layout
 */
export const laysTables = layout=>(layout.processor ?? 0) === 0;

/**
 * The frame table made whole (`roadmap/mmu.md`): a frame past the RAM that has
 * no entry yet maps to the null frame with CHECK, so an access there reaches the
 * page flags and faults, not past the memory's end.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function closeFramesPastRam(memory, layout){
    if (!laysTables(layout))
    {
        return;
    }
    const table = frameTableOf(memory, layout);
    const nullFrame = nullFrameOf(layout);
    // A space's run holds nothing until its frames are given: none is at its own address.
    const first = layout.runBase === undefined ? Math.ceil(layout.ramSize / 0x10000) : 0;
    for (let frame = first; frame < table.length; frame++)
    {
        const delta = nullFrame - frame * 0x10000;
        if (table instanceof BigInt64Array)
        {
            table[frame] ||= BigInt(delta) | BigInt(FRAME_CHECK);
        }
        else
        {
            table[frame] ||= (delta | FRAME_CHECK) >>> 0;
        }
    }
    // The RAM's last frame is followed by none of the RAM.
    if (first > 0)
    {
        markSeams(table, first - 1, first - 1);
    }
    // Their pages closed: a store there faults, not into the null frame.
    const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), table.length * 16);
    for (let page = first * 16; page < flags.length; page++)
    {
        flags[page] |= INACCESSIBLE_PAGE;
    }
}

/**
 * `layout` of a space whose frames below `bytes` lie in one run of the memory, each
 * `at` past its address, wherever they lie in it: code finds them with no table read
 * (`flatLayout`). A frame it does not find there has its pages closed to it (`shutTo`).
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ at: number, bytes: number }} run
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function inRun(layout, { at, bytes }){
    if (layout.place === undefined || layout.address === 'i64'
        || !(at > 0 && at % PAGE === 0 && bytes > PAGE && bytes % PAGE === 0
            && at + bytes <= LOW_SPACE))
    {
        throw new Error(`cork: a run of ${bytes} bytes at ${at}, not whole frames of a`
            + ' space\'s memory');
    }
    /** @type {Record<string, any>} */
    const fields = { ...layout, runBase: at, runSize: bytes,
        runTop: statePageOf(layout) + RUN_TOP_WORD };
    delete fields.id;
    return /** @type {any} */ ({ ...fields, id: layoutId(fields) });
}

/**
 * The layout flat code (`ModuleContext.flat`) is emitted for: a space's run (`runBase`) is
 * the RAM it addresses. Its tables and state lie where `layout` has them.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export const flatLayout = layout=>({ ...layout,
    ramBase: /** @type {number} */ (layout.runBase),
    ramSize: /** @type {number} */ (layout.runSize) });

/** Whether every page of frame `frame` is closed to flat code.
 * @param {Uint8Array} flags @param {number} frame */
function shutWhole(flags, frame){
    let page = frame * 16;
    const end = page + 16;
    while (page < end && (flags[page] & SHUT_TO_FLAT) !== 0)
    {
        page++;
    }
    return page === end;
}

/**
 * Whether flat code finds frame `frame` of a run at its home, or is told not to look there.
 * @param {ReturnType<typeof frameTableOf>} table @param {Uint8Array} flags @param {number} frame
 * @param {number} runFrames @param {number} runBase
 */
const foundInRun = (table, flags, frame, runFrames, runBase)=>
    frame < runFrames && entryDelta(table, frame) === runBase || shutWhole(flags, frame);
/**
 * The same with no frame moving (`settled`): one on its way has its entry written before its flags
 * or after, and for a moment a look finds it neither at home nor shut.
 * @param {(look: () => boolean) => boolean} settled
 * @param {[any, Uint8Array, number, number, number]} of
 */
const foundSettled = (settled, ...of)=>settled(()=>foundInRun(...of));

/** The frame table and the pages' flags, as `firstOffRun` looks at them.
 * @typedef {{ buffer: ArrayBufferLike, table: ReturnType<typeof frameTableOf>,
 *     flags: Uint8Array }} FlatViews */
export const NO_RUN = -2;

/**
 * Whether flat addressing finds frames [from, to) of a run's space: each in the run at its own
 * place, or shut. A layout with no run is read by its frame table alone.
 * @param {WebAssembly.Memory} memory @param {number} [from] @param {number} [to]  frames
 * @param {{ tables: number, mmu?: number, ramBase: number, ramSize: number, space?: number,
 *     entryBytes?: number, address?: string, pageFlags?: number, runBase?: number,
 *     runSize?: number }} layout
 * @param {(look: () => boolean) => boolean} [settled]  a look as no frame moves
 * @param {Partial<FlatViews>} [kept]  the caller's, filled here: a program maps and unmaps memory
 *     some hundred times a second, and each time it is asked
 * @returns {number}  the first frame not found, -1 where there is none; NO_RUN with no run
 */
export function firstOffRun(memory, layout, from = 0, to = Infinity, settled = look=>look(),
    kept = /** @type {Partial<FlatViews>} */ ({})) // cold: a test's; the runtime keeps one.
{
    const { runBase } = layout;
    if (runBase === undefined)
    {
        return NO_RUN;
    }
    if (kept.buffer !== memory.buffer)
    {
        kept.buffer = memory.buffer;
        kept.table = frameTableOf(memory, layout);
        kept.flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), kept.table.length * 16);
    }
    const { table, flags } = /** @type {FlatViews} */ (kept);
    const runFrames = /** @type {number} */ (layout.runSize) / 0x10000;
    // Past 4 GiB flat code leaves by the address, whatever lies there.
    const last = Math.min(to, table.length, LOW_SPACE / 0x10000);
    for (let frame = Math.max(0, from); frame < last; frame++)
    {
        if (!foundInRun(table, flags, frame, runFrames, runBase)
            && !foundSettled(settled, table, flags, frame, runFrames, runBase))
        {
            return frame;
        }
    }
    return -1;
}

/**
 * How many frames that lay off the run as last looked at do no more: come home, or unmapped.
 * One paged out meanwhile is as it was.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ tables: number, mmu?: number, ramBase: number, ramSize: number, space?: number,
 *     entryBytes?: number, runBase?: number, runSize?: number }} layout
 * @param {Int32Array} off  a bit a frame of the table, kept from look to look
 */
export function framesHome(memory, layout, off){
    const nullFrame = nullFrameOf(layout);
    const runFrames = /** @type {number} */ (layout.runSize) / 0x10000;
    const table = frameTableOf(memory, layout);
    let home = 0;
    if (table instanceof BigInt64Array)
    {
        for (let frame = 0; frame < table.length; frame++)
        {
            if ((frameBits(table, frame) & FRAME_OUT) === 0 || isUnmapped(table, frame, nullFrame))
            {
                home += cameHome(off, frame, !isUnmapped(table, frame, nullFrame)
                    && (frame >= runFrames || entryDelta(table, frame) !== layout.runBase));
            }
        }
        return home;
    }
    // Read by halves, the bits and the delta's upper one: a word past 2^30 is an object to V8,
    // and the whole table was three a frame. An entry changed between them is read again.
    const halves = new Uint16Array(table.buffer, table.byteOffset, 2 * table.length);
    const { runBase = 0 } = layout;
    const homeDelta = runBase % 0x10000 === 0 ? runBase / 0x10000 : -1;
    const nowhere = nullFrame / 0x10000;
    for (let frame = 0; frame < table.length; frame++)
    {
        let bits = Atomics.load(halves, 2 * frame);
        let delta = Atomics.load(halves, 2 * frame + 1);
        for (let again = Atomics.load(halves, 2 * frame); again !== bits;
            again = Atomics.load(halves, 2 * frame))
        {
            bits = again;
            delta = Atomics.load(halves, 2 * frame + 1);
        }
        const none = (bits & (FRAME_CHECK | FRAME_OUT | FRAME_TRIMMED)) === FRAME_CHECK
            && (frame + delta & 0xffff) === nowhere;
        if (none || (bits & FRAME_OUT) === 0)
        {
            home += cameHome(off, frame, !none && (frame >= runFrames || delta !== homeDelta));
        }
    }
    return home;
}

/** Notes whether a frame lies off the run: 1 where it did and does no more.
 * @param {Int32Array} off @param {number} frame @param {boolean} lies */
function cameHome(off, frame, lies){
    const bit = 1 << (frame & 31), at = frame >>> 5;
    if (lies)
    {
        off[at] |= bit;
        return 0;
    }
    const was = (off[at] & bit) !== 0;
    off[at] &= ~bit;
    return was ? 1 : 0;
}

/**
 * One delta addresses a run. Each kind counts [frames, runs], split on a kind change; null
 * counts holes whatever their delta. `home`: in one run, the frames where flat code finds them.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ tables: number, mmu?: number, ramBase: number, ramSize: number, space?: number,
 *     entryBytes?: number, runBase?: number }} layout
 * @param {import('@bottlify/cellar').Frames['kindOf']} [kindOf]
 */
export function frameRuns(memory, layout, kindOf){
    const table = frameTableOf(memory, layout);
    const nullFrame = nullFrameOf(layout);
    /** @type {Map<number, number>} */
    const byDelta = new Map();
    const kinds = { own: [0, 0], lent: [0, 0], shared: [0, 0], unknown: [0, 0],
        past: [0, 0], null: [0, 0] };
    /** @type {number[] | undefined} */
    let last;
    let mapped = 0;
    let away = 0;
    let runs = 0;
    /** The previous frame's delta where it is mapped. @type {number | undefined} */
    let previous;
    for (let frame = 0; frame < table.length; frame++)
    {
        const none = isUnmapped(table, frame, nullFrame);
        if (none || (frameBits(table, frame) & FRAME_OUT) !== 0)
        {
            if (none)
            {
                kinds.null[0]++;
                kinds.null[1] += last === kinds.null ? 0 : 1;
            }
            last = none ? kinds.null : undefined;
            away += none ? 0 : 1;
            previous = undefined;
            continue;
        }
        const delta = entryDelta(table, frame);
        const kind = frameAt(table, frame) >= layout.ramSize ? kinds.past
            : kinds[kindOf?.(frame) ?? 'unknown'];
        kind[0]++;
        kind[1] += delta === previous && kind === last ? 0 : 1;
        last = kind;
        mapped++;
        byDelta.set(delta, (byDelta.get(delta) ?? 0) + 1);
        runs += delta === previous ? 0 : 1;
        previous = delta;
    }
    const largest = [...byDelta].sort((a, b)=>b[1] - a[1]).slice(0, 4)
        .map(([delta, frames])=>({ delta, frames }));
    const home = layout.runBase === undefined ? undefined
        : byDelta.get((layout.runBase - layout.ramBase) >>> 0) ?? 0;
    return { mapped, away, runs, deltas: byDelta.size, largest, kinds, home };
}

/**
 * The delta the frame table holds for the frame of guest address `address`:
 * where a host or the translator reads guest bytes in the memory, `ramBase +
 * address + delta` (mod 2^32 of the address's low half at 4 bytes; a memory64's
 * 8-byte one of the whole address, signed).
 *
 * @param {Uint8Array | DataView} memory  a view of the whole memory
 * @param {{ tables: number, mmu?: number, space?: number, entryBytes?: number }} layout
 * @param {number} address
 */
export function frameDelta(memory, layout, address){
    const width = layout.entryBytes ?? 4;
    const at = mmuAt(layout) + Math.floor(address / 0x10000) * width;
    const view = memory instanceof DataView ? memory
        : new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    if (at + width > view.byteLength)
    {
        return 0;
    }
    return width === 8 ? deltaOf(view.getUint32(at, true)) + view.getInt32(at + 4, true) * 2 ** 32
        : deltaOf(view.getUint32(at, true));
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

/** A region's byte: what its function sets as it is entered, moved a bit up as a window ends
 * (`entered.js`), and what stays of one entered in any window. */
export const ENTERED_NOW = 1, ENTERED_EVER = 0x80;

/**
 * The byte of `usedAt` an entry sets: buckets by a multiplicative hash of the
 * address, two entries in one bucket each read as entered when either was.
 *
 * @param {number} eip
 */
export const usedSlot = eip=>Math.imul(eip | 0, HASH_FACTOR) >>> USED_SHIFT;

/**
 * Bytes an executor past the first keeps of a memory for its own, past the
 * first executor's: a state page -- the state block, `nanFirst`, the
 * host's part (`STATE_SPARE_AT`) -- then the tables that are its own (`Tables.OWN`).
 * Its translations, its entry hash and its call stack are its own; guest RAM
 * and the other tables are the process's.
 *
 * @param {{ hashShift?: number }} layout
 */
export const executorBytes = layout=>PAGE
    + Math.ceil((tablesSize(layout) - Tables.OWN) / PAGE) * PAGE;

/** The bytes of them that are its tables: what a second code block's take once more.
 * @param {{ hashShift?: number }} layout */
export const executorTablesBytes = layout=>executorBytes(layout) - PAGE;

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
 * from its own page's start, its own tables (`Tables.OWN`) past the page.
 * Translated code addresses all of them by constants, so a translation is the
 * executor's own and the layout's id tells.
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
 * @param {number} [tablesAt]  where its own tables begin, past its state page unless told: a
 *     second code block's have a place of their own
 * @returns {import('../../../core/src/layers/cpu/engine.js').StateLayout}
 */
export function executorLayout(layout, base, index = 1, tablesAt = base + PAGE){
    // In a run's memory it lies anywhere the first's do not.
    if (base % PAGE !== 0 || base + PAGE < Tables.OWN || (base < layout.tables + tablesSize(layout)
        && base + executorBytes(layout) > Math.min(statePageOf(layout), layout.tables)))
    {
        throw new Error(`layout: an executor's page at ${base} is in the first's, or no page`);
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
    // Only its own tables lie past its page: every offset is from where the process's
    // would begin before them, which are the first executor's, named below.
    fields.tables = tablesAt - Tables.OWN;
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
    if (layout.pageFlags !== undefined && layout.space === undefined)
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
const RANGE_FIELDS = Object.freeze(['tables', 'wrap', 'lockWord', 'pageFlags', 'codeRanges',
    'staleSpan', 'used', 'mmu']);

/**
 * The layout a process's translations are made for: `layout` with its process's range
 * (`place`) moved `by` towards 0 - the whole way unless told - and marked `placed`. A
 * translation made for it writes each address in the range from the range's place, which
 * its instance is given (`emit/bases.js`, `RANGE_IMPORT`): its bytes, its key, its kept
 * functions and its compiled module are the same wherever the process's range lies, in
 * any run. A layout with no range is given back as it is.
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
 * Every place translated code reaches by an offset no field of a layout says, with the numbers it
 * is worked out by: the tables', the state page's, and each constant of this module that the
 * emitter takes (`layout.test.js` finds one left out).
 */
export const PLACES = Object.freeze({ Tables, EntrySlot, BlockSlot, TransferSlot,
    STATE_PLACES, Mechanism, CALL_HASH, CALL_STRIDE, BLOCK_SHIFT, USED_SHIFT, ENTERED_NOW,
    HASH_BLOCK, HASH_FACTOR, HASH_NEAR, HASH_WITHIN, NULL_RANGE, STACK_SLACK, WIDEST });

/** Every number of a table of places by its name, hashed on. @param {object} places
 * @param {number} [hash] @returns {number} */
export function placesHash(places, hash = FNV_OFFSET){
    for (const [name, value] of Object.entries(places))
    {
        hash = typeof value === 'object' ? placesHash(value, fnv1aString(`${name}:`, hash))
            : fnv1aString(`${name}=${value};`, hash);
    }
    return hash;
}

const PLACES_HASH = placesHash(PLACES);

/**
 * The identity of a layout, for cache keys: every field's value hashed, and every place its code
 * reaches by an offset of its own, so that a table moved is another layout.
 *
 * @param {Record<string, number | string>} fields
 * @param {number} [places]  a test's
 */
export function layoutId(fields, places = PLACES_HASH){
    let hash = places;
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
    return Math.ceil((layout.tables + bytes) / PAGE);
}
