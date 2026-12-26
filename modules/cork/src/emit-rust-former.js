/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial forming in Rust (`emit-rust/form.rs`) for a translator's batches: a region formed over
 * the program's memory where it runs, for the first time or as a job says it was, and kept there
 * to be emitted. One it does not form is the JavaScript's (`region.js`), which forms the same.
 */

import { Answer, WHY } from './emit-rust.js';
import { tellHelpers } from './emit-rust-helpers.js';
import { COLD_REACH, FORM_DEPTH, LEAF_BYTES } from './region-limits.js';
import { opcodeText } from './emit-rust-opcodes.js';
import { SUMMARY_PARTS } from './runtime/summary-words.js';
import { mmuAt, pageFlagsAt } from './runtime/layout.js';

/** The bits of `Asked`'s first word (`form.rs`). */
const FIRST = 1, SWITCH_ONCE = 2, LIVE = 4, LONG = 8, SLOTS_SHUT = 16;
/** Of the count of pages told: they are all that code is formed on (`Live::of`). */
const ONLY = 0x80000000;
/** The stacks told as bits. */
const AS_BITS = 0xffffffff;
const REGION_BLOCKS = 128, REGION_BYTES = 8192;
/** The bytes a batch's regions are held in till they are emitted, some hundreds of a hundred
 * instructions; and what is left beside them for one to be formed and emitted in, which most do
 * with: one past the first is formed again, for one past the second those held are let go. */
const HOLD = 512 << 10, BESIDE = 640 << 10;
/** Times those held are let go in a batch and others held after: told by the bits a place is a
 * multiple of. */
const TIMES = 3;
/** `Why`'s last (`lib.rs`): a table past its room. */
const ROOM = 5;
/** What a region formed is besides its words (`form_region` of `lib.rs`). */
const MOVED = 4, STOPS = 5, SUMMARY = 7, UNRUN = 9, HELD = 10, EMPTY = 11, REFUSED = 12,
    APART = 14, BASES = 31;
/** The widths of the processes it forms for. */
const WIDTHS = [32, 64];

/** Whether the Rust forms as these options say, their width and helpers apart.
 * @param {any} form  `formOptionsOf` */
const formsAs = ({ maxBlocks = REGION_BLOCKS, leafCalls = true, leafBytes = LEAF_BYTES,
    formDepth = FORM_DEPTH, coldReach = COLD_REACH, ...rest })=>
    maxBlocks <= REGION_BLOCKS && leafCalls && leafBytes === LEAF_BYTES && formDepth === FORM_DEPTH
        && coldReach === COLD_REACH && Object.keys(rest).every(name=>name === 'helpers'
            || name === 'mode' || name === 'slotHelpers');

/** A list of pages in the emitter's room, as a `PageSet` is read. */
class PagesThere {
    /** @param {Uint32Array} view */
    constructor(view){
        this.view = view;
        this.from = 0;
        this.size = 0;
    }

    /** @param {number} at  where they lie, in bytes @param {number} size */
    lie(at, size){
        this.from = at >>> 2;
        this.size = size;
    }

    /** @param {number} i */
    at(i){
        return this.view[this.from + i];
    }
}

/** Why a call's callees are not in its region, by the Rust's number of it (`Apart`). */
const WHY_APART = ['full', 'blocks', 'bytes', 'shape', 'nested', 'unpredicted', 'translated'];

/** @param {number} word */
const hex = word=>word.toString(16).padStart(8, '0');

/**
 * @param {ReturnType<typeof import('./emit-rust.js').createRustEmitter>} rust
 * @param {{ regions: number, bytes: number, ms: number }} counted  what it formed
 * @param {(why: string) => void} note  told why a region was not formed here
 * @param {readonly number[]} [widths]
 */
export function createRustFormer({ exports, formed, words, bytes, looks, room, again, widen },
    counted, note, widths = WIDTHS)
{
    let view = new Uint32Array(bytes.buffer);
    /** What every job of the batch is told after its own words: where its code is read, then the
     * tables of what others hold. @type {number[]} */
    const around = [];
    let codeWords = 0;
    /** Whether the regions formed are held, whether some are, and how often some were let go. */
    let holds = false, some = false, times = 0;
    const holdMost = Math.min(HOLD, room - BESIDE);
    const letGo = ()=>{
        exports.let_go();
        times += some ? 1 : 0;
        some = false;
        holds &&= times < TIMES;
    };
    /** The bits of long mode, 0 for a process of 32. */
    let width = 0;
    let how = 0, marksAt = 0, marksMask = 0, blocks = REGION_BLOCKS;
    /** @type {number[]} */
    const asked = [];
    const reads = new PagesThere(view), formable = new PagesThere(view);
    looks.push(longer=>{
        reads.view = formable.view = view = new Uint32Array(longer.buffer);
    });
    /** The region formed last, good until the next is. */
    const region = { hash: '', bytes: 0, x87: false, empty: false,
        /** Not formed, as all of the room does not do for it. */
        roomless: false, unrun: 0, held: 0,
        /** @type {number[] | undefined} */
        stops: undefined, reads, formable,
        /** @type {[number, number][] | undefined} */
        bases: undefined,
        /** By opcode text, how often. @type {Map<string, number> | undefined} */
        refused: undefined };
    const basesNow = ()=>Array.from({ length: formed[BASES + 1] }, (_, i)=>{
        const at = (formed[BASES] >>> 2) + 2 * i;
        return /** @type {[number, number]} */ ([view[at], view[at + 1]]);
    });
    const refusedOf = ()=>{
        const refused = new Map();
        const from = formed[REFUSED] >>> 2;
        for (let i = from; i < from + formed[REFUSED + 1]; i++)
        {
            const opcode = opcodeText(view[i]);
            refused.set(opcode, (refused.get(opcode) ?? 0) + 1);
        }
        return refused;
    };

    /** The helpers told last, and whether it forms by them.
     * @type {boolean | readonly import('./helpers.js').RuntimeHelper[] | undefined} */
    let helpers;
    /** @type {32 | 64} */
    let helpersOf = 32;
    let known = false;
    /** @param {NonNullable<typeof helpers>} list @param {32 | 64} bits */
    const looksFor = (list, bits)=>{
        if (list !== helpers || bits !== helpersOf)
        {
            helpers = list;
            helpersOf = bits;
            known = tellHelpers(exports, view, list, bits);
        }
        return known;
    };

    /** Whether the code is as a process of its widths has it, and its options those it forms by.
     * A memory of 64-bit addresses is none a module of 32-bit ones is given.
     * @param {import('./runtime/emit-jobs.js').RelinkPages} ram @param {any} form */
    const reaches = (ram, form)=>{
        const bits = form.mode?.bits ?? 32;
        if (!widths.includes(bits) || bits === 32 && ram.codeBase !== 0
            || (ram.entryBytes ?? 4) !== 4)
        {
            note(`forming: not for a process of ${bits} bits`);
            return false;
        }
        if (!formsAs(form) || !looksFor(form.helpers ?? true, bits))
        {
            note('forming: options it does not form by');
            return false;
        }
        return true;
    };

    /** @param {import('./runtime/emit-jobs.js').RelinkPages} ram @param {any} form */
    const begin = (ram, form)=>{
        blocks = form.maxBlocks ?? REGION_BLOCKS;
        around.length = 0;
        // At 32 bits a slot is looked through whatever the option says (`formRegion`).
        width = form.mode?.bits !== 64 ? 0 : LONG | (form.slotHelpers === false ? SLOTS_SHUT : 0);
        // The tables from where the code's 4 GiB begin.
        around.push(ram.ramBase, mmuAt(ram) + ram.codeBase / 0x10000 * 4,
            pageFlagsAt(ram) + ram.codeBase / 4096, ram.buffer.byteLength / 65536);
    };

    /** Puts what is told of a region in and has it formed: `Why`, or what it fell on.
     * @param {number} entry @param {number} entryTop @returns {number | string} */
    const ask = (entry, entryTop)=>{
        const own = asked.length;
        const at = exports.input(own + around.length, 0);
        const from = at >>> 2;
        for (let i = 0; i < own; i++)
        {
            view[from + i] = asked[i];
        }
        for (let i = 0; i < around.length; i++)
        {
            view[from + own + i] = around[i];
        }
        if (around.length > codeWords)
        {
            view[from + 1] = at + 4 * (own + codeWords);
        }
        words[Answer.WHY] = 0;
        try
        {
            return exports.form_region(at + 4 * own, codeWords, 0, entry, entryTop, at, own);
        }
        catch (e){
            if (!(e instanceof WebAssembly.RuntimeError))
            {
                throw e;
            }
            again();
            return words[Answer.WHY] === ROOM ? ROOM : e.message;
        }
    };

    /** Has it form the region at `entry`, its own words in `asked`; answers whether it did.
     * @param {number} entry @param {number} entryTop */
    const run = (entry, entryTop)=>{
        const began = performance.now();
        let why = ask(entry, entryTop);
        while (why === ROOM && widen())
        {
            why = ask(entry, entryTop);
        }
        if (some && why === ROOM)
        {
            // The largest have the whole of the room.
            letGo();
            why = ask(entry, entryTop);
        }
        region.roomless = why === ROOM;
        if (why !== 0)
        {
            note(`forming: ${typeof why === 'string' ? why : WHY[why]}`);
            return false;
        }
        const count = formed[STOPS + 1];
        region.hash = hex(formed[Answer.HASH]) + hex(formed[Answer.HASH + 1]);
        region.bytes = formed[Answer.BYTES];
        region.empty = formed[EMPTY] !== 0;
        region.unrun = formed[UNRUN];
        region.held = formed[HELD];
        region.stops = count === 0 ? undefined : new Array(count);
        for (let i = 0; i < count; i++)
        {
            /** @type {number[]} */ (region.stops)[i] = view[(formed[STOPS] >>> 2) + i];
        }
        region.bases = formed[BASES + 1] === 0 ? undefined : basesNow();
        region.refused = formed[REFUSED + 1] === 0 ? undefined : refusedOf();
        counted.regions++;
        counted.bytes += region.bytes;
        counted.ms += performance.now() - began;
        reads.lie(formed[Answer.READS], formed[Answer.READS_LENGTH]);
        formable.lie(formed[Answer.GRANTED], formed[Answer.GRANTED_LENGTH]);
        return true;
    };

    /** A region's own words where it is formed as it was: with its stops and its calls' callees.
     * @param {number} asks @param {number[] | undefined} stops
     * @param {[number, number[]][] | undefined} targets
     * @param {[number, number][] | undefined} bases  of long mode's switches */
    const askAsSaid = (asks, stops, targets, bases)=>{
        asked.length = 0;
        asked.push(asks | width, 0, blocks, REGION_BYTES, 0, 0, stops?.length ?? 0,
            ...stops ?? [], 0);
        width !== 0 && asked.push(bases?.length ?? 0, ...(bases ?? []).flat());
        targets?.forEach(([site, to])=>asked.push(site, to.length, ...to));
    };

    return {
        region,
        /** Its summary, in words of its own. */
        summary: ()=>view.slice(formed[SUMMARY] >>> 2, (formed[SUMMARY] >>> 2)
            + formed[SUMMARY + 1]),
        /** Readied for a batch's first forming; whether it forms them at all.
         * @param {import('./runtime/emit-jobs.js').RelinkPages} ram @param {any} form
         * @param {import('./runtime/first-batch.js').Around} from */
        beginFirst(ram, form, { held, seen, stacks, stubs, switchOnce }){
            if (!reaches(ram, form))
            {
                return false;
            }
            begin(ram, form);
            letGo();
            holds = holdMost > 0;
            times = 0;
            around.push(stubs.length, ...stubs);
            stacks === null ? around.push(0) : 'at' in stacks ? around.push(AS_BITS, stacks.at)
                : around.push(stacks.runs.length, ...stacks.runs);
            codeWords = around.length;
            how = FIRST | LIVE | (switchOnce ? SWITCH_ONCE : 0) | width;
            marksAt = seen?.at ?? 0;
            marksMask = seen?.mask ?? 0;
            if (held !== null)
            {
                const { keyMask, keys, rows, facts } = held;
                around.push(keyMask, keys.length, rows.length, facts.length, ...keys, ...rows,
                    ...facts);
            }
            return true;
        },
        /** Forms a region for the first time. @param {number} entry @param {number} entryTop
         * @param {number | undefined} seam
         * @param {(number | null)[]} [registers]  of long mode: what they hold, null past 4 GiB */
        first(entry, entryTop, seam, registers = []){
            asked.length = 0;
            asked.push(how, 0, blocks, REGION_BYTES, marksAt, marksMask);
            seam === undefined ? asked.push(0) : asked.push(1, seam);
            asked.push(0);
            if (width !== 0)
            {
                const from = asked.push(0);
                registers.forEach((value, reg)=>value !== null && asked.push(reg, value));
                asked[from - 1] = (asked.length - from) / 2;
            }
            return run(entry, entryTop);
        },
        /** Forms a region that runs again for what its calls were seen to go to (`formAgain`):
         * whether there is one, with a callee new to it or for another gain, and by call the
         * callees that did not come in, with why; null where it was not formed at all.
         * @param {number} entry @param {number} entryTop
         * @param {import('./runtime/first-form.js').Again} again
         * @returns {{ taken: boolean, missed: [number, number[], string][] } | null} */
        again(entry, entryTop, { targets, added, worth, stops, bases }){
            askAsSaid(LIVE, stops, targets, bases);
            if (!run(entry, entryTop))
            {
                return null;
            }
            /** @type {[number, number[], string][]} */
            const missed = [];
            const count = view[formed[SUMMARY] >>> 2];
            const starts = view.subarray((formed[SUMMARY] >>> 2) + SUMMARY_PARTS,
                (formed[SUMMARY] >>> 2) + SUMMARY_PARTS + 2 * count);
            /** @param {(start: number, end: number) => boolean} is */
            const blockOf = is=>{
                let i = 0;
                while (i < count && !is(starts[2 * i], starts[2 * i + 1]))
                {
                    i++;
                }
                return i < count ? i : -1;
            };
            let taken = worth;
            for (const [site, callees] of added)
            {
                const at = blockOf((start, end)=>site >= start && site < end);
                // Its far branch followed, or its callee too large for that now (`formAgain`).
                if (at < 0)
                {
                    taken = true;
                    continue;
                }
                const out = callees.filter(callee=>blockOf(start=>start === callee) < 0);
                taken ||= out.length < callees.length;
                if (out.length > 0)
                {
                    missed.push([site, out, WHY_APART[view[(formed[APART] >>> 2) + at]]]);
                }
            }
            return { taken, missed };
        },
        /** Whether it forms again the jobs of a batch whose code lies there.
         * @type {typeof reaches} */
        reaches,
        /** Forms a region again as its job says, on those pages alone.
         * @param {import('./runtime/emit-jobs.js').RelinkPages} ram @param {any} form
         * @param {import('./runtime/emit-jobs.js').RelinkJob} job @param {number[]} pages */
        asSaid(ram, form, { entry, entryTop, stops, targets, bases }, pages){
            begin(ram, form);
            around.push((pages.length | ONLY) >>> 0, ...pages, 0);
            codeWords = around.length;
            askAsSaid(LIVE, stops, targets, bases);
            return run(entry, entryTop);
        },
        /** Holds the region formed last to be emitted when all of the batch are formed: where it
         * lies, 0 where there is no room for it. What was told of it is gone. */
        hold(){
            const at = holds ? exports.hold(holdMost) : 0;
            some ||= at !== 0;
            return at === 0 ? 0 : at | times;
        },
        /** Makes one held the region to be emitted; false where they were let go.
         * @param {number} at @param {number} length  its code's bytes */
        take(at, length){
            if (at === 0 || !some || (at & TIMES) !== times)
            {
                return false;
            }
            exports.take_held(at & ~TIMES);
            region.bytes = length;
            return true;
        },
        /** Gives back the room of those held: whether there were any. */
        letGo(){
            const any = some;
            letGo();
            return any;
        },
        /** Whether what the region was formed with has it formed once more. */
        moved: ()=>formed[MOVED] !== 0,
    };
}

/** @typedef {ReturnType<typeof createRustFormer>} RustFormer */
