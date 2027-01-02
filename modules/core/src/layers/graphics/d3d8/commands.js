/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls a device's command ring carried (`seam/shadow.js`,
 * `commandCode`), made on the device in the order the program made them.
 *
 * A record is the method's slot, its length in bytes, its arguments as the
 * program passed them, and a copy of what its pointer argument pointed at.
 * The device takes a run of records in one call, so that a recording device
 * sends one call for the run and the device that plays it makes the same
 * calls: neither side reads a structure out of guest memory, and neither
 * records a call per command. An argument naming an object of the device's
 * -- a texture, a buffer -- travels beside the records, resolved by the host
 * from the pointer the program passed.
 *
 * Between two entries into the host every setter and draw a program makes
 * most is here: the ring keeps their order, which a draw that waits needs.
 */

import { traced } from './ring-trace.js';
import { keptNumber } from '../../../system/kept-numbers.js';
import { intsOf, wordsOf } from '../internal/buffer-words.js';
import { ByteWindow, GuestSpan } from '../internal/guest-span.js';
import { IDIRECT3DDEVICE8_SLOTS } from '../seam/vtables.js';
import { DRAW, SHADOW } from '../seam/block.js';
import { D3DERR_INVALIDCALL, D3DFMT_INDEX, D3DFVF_RESERVED0, D3DUSAGE } from './constants.js';
import { lightFromDwords, materialOf } from '../seam/structs.js';
import { blankLight, blankMaterial } from './state-values.js';
import { vertexCountOf } from './primitives.js';
import { loseToRoom } from '../internal/lost-rooms.js';
import { sizedList } from '../internal/sized-list.js';
import { lastingSpanWords, SpanWords } from '../internal/span-words.js';

/**
 * What counts the calls of the run being made on this thread, while a seam asked for it
 * (`seam/ring-tally.js`): the graphics worker's runs, and every other ring's, find none.
 * @typedef {{ begin: () => void, made: (name: string) => void, end: () => void }} CallCounter
 */
/** @type {CallCounter | null} */
let counting = null;
/** @param {CallCounter | null} counter */
export const countCalls = counter=>{
    counting = counter;
};

/** Where a record's arguments start, in dwords. */
const ARGS = 2;

/**
 * A record's vector is read once as words. The method sees them at its
 * own numeric width and copies only what it keeps.
 */
const scratch = new ArrayBuffer(4 * 4 * 256);
const words = new Uint32Array(scratch);
const floats = new Float32Array(scratch);
const ints = new Int32Array(scratch);
const kinds = { words, floats, ints, doubles: new Float64Array(scratch) };

/**
 * The scratch's first `length` elements of a kind, a view made once for each
 * length and kept: a matrix or a run of shader constants handed over by a
 * slice per record was most of what the engine allocated while a game ran.
 * Every device copies what it keeps of such an array before it returns.
 *
 * @type {Record<keyof typeof kinds, (typeof kinds)[keyof typeof kinds][]>}
 */
const firsts = { words: [], floats: [], ints: [], doubles: [] };
/**
 * @template {keyof typeof kinds} K
 * @param {K} kind @param {number} length
 * @returns {(typeof kinds)[K]}
 */
const first = (kind, length)=>{
    const all = kinds[kind];
    if (length > all.length)
    {
        return /** @type {any} */ (all.subarray(0, length));
    }
    return /** @type {any} */ (firsts[kind][length] ??= all.subarray(0, length));
};

/** Where `argAt` reads a record's word unsigned. */
const wide = new Int32Array(1);
const unsigned = new Uint32Array(wide.buffer);
/**
 * An argument of a call made of its record's words (`play`), a dword as `arg` answers it.
 *
 * @param {Int32Array} w @param {number} at
 */
export const argAt = (w, at)=>{
    wide[0] = w[at];
    return keptNumber(unsigned, 0);
};
/**
 * `count` words of a record into the scratch, answered as that kind (`first`).
 *
 * @template {keyof typeof kinds} K
 * @param {Int32Array} w @param {number} at @param {K} kind @param {number} count
 */
export const vectorAt = (w, at, kind, count)=>{
    // A record that says more than any call takes is the device's to refuse.
    for (let k = 0; k < count && k < ints.length; k++)
    {
        ints[k] = w[at + k];
    }
    return first(kind, count);
};

/**
 * The guest was told D3D_OK as it made the record. A refusal here means
 * the checks on the two sides disagree.
 * @param {(key: string, detail: string) => void} report
 */
export function commandRefusals(report){
    /** @param {string} name @param {number} hr */
    return (name, hr)=>report(`commands:${name}`, name === 'commands'
        ? 'a command ring held a record its routines could not have written'
        : `${name} made in the guest was answered D3D_OK; the device answers ${hr.toString(16)}`);
}

/**
 * What a method's call is made of: `arg(i)` its arguments as dwords, `object()`
 * the next object argument, and the vector as words, floats or integers.
 *
 * @typedef {Object} CommandArgs
 * @property {(index: number) => number} arg
 * @property {Float32Array} argFloats  the arguments' dwords as floats
 * @property {Int32Array} argInts  and as signed integers
 * @property {Float64Array} argDoubles  and in pairs, as doubles
 * @property {() => any} object
 * @property {Uint32Array} words
 * @property {Float32Array} floats
 * @property {Int32Array} ints
 * @property {<K extends keyof typeof kinds>(kind: K, length: number)
 *     => (typeof kinds)[K]} first  the first `length` of the copy as that kind, in a view
 *     reused by the next record
 * @property {(bytes: number, from?: number) => ByteSource} view  the copied bytes in place,
 *     `from` bytes into the copy, for a method that copies what it reads before it returns
 * @property {(bytes: number, from?: number, part?: ByteWindow) => ByteWindow} window
 *     the same part as `view` names it, in the run's one window filled again by the next call
 * @property {(bytes: number) => ByteWindow} indices  the copy's first bytes, in a window of
 *     their own beside the vertices' (`window`)
 * @property {number} bytes  how many bytes the record copied, whole dwords
 */

/**
 * A method the ring carries: how many arguments, which of them name an object
 * of the device's, which points at what the method reads and how much of it
 * is copied -- a fixed size, or a count argument of elements `1 << shift`
 * bytes wide up to `most` -- whether it is a draw, and how the device is
 * called with it.
 *
 * @typedef {Object} CommandEntry
 * @property {number} args
 * @property {number} [given]  how many of them the call has, where the record has more
 * @property {boolean} [inner]  no call of a program's: another call's routine makes the record
 * @property {'arrays' | 'elements'} [copies]  an OpenGL draw whose routine copies the program's
 *     own arrays (`seam/gl-inguest.js`)
 * @property {number} [inline] trailing argument words read as the vector a pointer would name
 * @property {readonly number[]} [objects]
 * @property {number} [pointer]
 * @property {number} [bytes]
 * @property {{ arg: number, shift: number, most: number, times?: number }} [count]
 * @property {{ arg: number, cases: readonly [number, number][], otherwise: number }} [choose]
 *     or a size chosen by an argument's value: the bytes of the case it equals, or `otherwise`
 * @property {{ arg: number, ranges: readonly [number, number][] }[]} [within]
 * @property {{ arg: number, equals: number, flagsOf: number, mask: number }} [refusedWhen]
 * @property {number} [span] @property {{ arg: number, word: number }} [below]
 * @property {{ arg: number, when: number, table?: number }} [validated]
 * @property {{ arg: number, pairs: readonly [number, number][] }} [flagNeeds]
 * @property {{ arg: number, mask: number, nullable?: boolean }
 *     | readonly { arg: number, mask: number, nullable?: boolean }[]} [surfaceUsage]
 * @property {{ buffer: number, start: number, count: number }} [vertexRange]
 * @property {{ target: number, depth: number }} [depthCovers]
 * @property {number} [token]
 * @property {number} [needs] @property {number} [refuses] @property {boolean} [fresh]
 *     what the routine checks before it answers for the call, so that the
 *     device takes every call it answered for (`commandChecks`)
 * @property {{ type: number, fvf: number, count: number, most: number }} [fvfVertices]
 * @property {{ type: number, count: number, stride: number, most: number }} [vertices]
 *     or the vertices a draw's primitives span, `stride` bytes each (`commandCode`)
 * @property {IndexedVertices} [indexedVertices]  or an indexed draw's indices and the
 *     vertices they reach, two copies (`commandCode`)
 * @property {readonly number[]} [rects]  or arguments each pointing at a RECT or null,
 *     sixteen bytes a place in order (`commandCode`)
 * @property {boolean} [kept]  its copy is read in place (`view`), not through the scratch
 * @property {boolean} [self]  the first argument is the object the method is of, not the device
 * @property {'rect' | 'box'} [dirty]  a texture's dirty rectangle or box (`dirtyPrologue`)
 * @property {boolean} [stale]  it may change state the device's block mirrors
 * @property {'empty' | 'any'} [nullable]  its pointer may be null: with a count of zero
 *     alone, or whatever the count
 * @property {boolean} [draws]
 * @property {boolean} [arrays]  an OpenGL draw by the arrays (`commandCode`)
 * @property {{ count: number, type: number, indices: number, most: number }} [elements]
 *     and by indices, copied when no element buffer is bound (`commandCode`)
 * @property {import('../seam/routines/assemble.js').Mirror} [mirror]  what the
 *     routine keeps of the state in the block (`commandCode`)
 * @property {import('../seam/routines/proof.js').Proof} [proof]  what an OpenGL call's error hangs on
 * @property {import('../seam/routines/repeat.js').Repeat} [repeats]  the parameter it writes, for a
 *     routine that leaves out what it holds already
 * @property {'twin' | 'block' | 'next'} [knownFrom]  where the side that records knows the
 *     call's effect from when it does not make it (`leftOut`); none: it makes the call
 * @property {string} [binds]  the kind of object it binds @property {string} [writes]  or the
 *     kind bound that it writes into: a run with one makes the binds of that kind
 * @property {(arg: (index: number) => number) => number} [copiedObjects]
 *     how many of the copy's first words name objects of the device's, given its
 *     arguments: an array of interfaces a call binds, resolved after `objects`
 * @property {{ length: number, most: number }} [text]  the pointer is a string's (`CommandShape`)
 * @property {number} [second]  another pointer, as many bytes from it copied after the first's
 * @property {(device: any, call: CommandArgs) => number | void} [make]
 * @property {(device: any, words: Int32Array, at: number) => number | void} [play]  in its
 *     place, a call made of the record's words as they lie, its arguments from `at` and what
 *     was copied after them: read before the call is made, which may drain another ring
 */

/**
 * Keeps a call made in `traced`: its arguments, then the first words of what its record
 * carries besides them (a viewport's rectangle, a matrix). Apart from the run, whose
 * every call would otherwise make a context for what this reads.
 *
 * @param {string | undefined} name @param {Int32Array} own @param {number} at
 * @param {number} args @param {number} copied @param {number | void} hr
 */
function trace(name, own, at, args, copied, hr){
    /** @param {number} from @param {number} to */
    const hex = (from, to)=>Array.from({ length: to - from }, (_, i)=>
        (own[from + i] >>> 0).toString(16)).join(',');
    const data = at + args;
    traced.lines.push(`${name}(${hex(at, data)})${
        copied > 0 ? ` [${hex(data, data + Math.min(copied, 8))}]` : ''} = ${
        ((hr ?? 0) >>> 0).toString(16)}`);
    if (traced.lines.length > traced.limit)
    {
        traced.lines.splice(0, traced.lines.length - traced.limit);
    }
}

/**
 * @typedef {import('../internal/guest-span.js').ByteSource} ByteSource
 * @typedef {Uint32Array | Int32Array | GuestSpan | SpanWords} CommandWords
 */

/** @param {ByteSource} records @returns {CommandWords} */
export function commandWords(records){
    return records instanceof GuestSpan ? records
        : new Uint32Array(records.buffer, records.byteOffset, records.byteLength >>> 2);
}

/** @param {CommandWords} all @param {number} index */
export function commandWord(all, index){
    if (all instanceof Uint32Array)
    {
        return keptNumber(all, index);
    }
    if (all instanceof SpanWords)
    {
        return all.at(index);
    }
    if (all instanceof Int32Array)
    {
        return all[index] >>> 0;
    }
    return index >= 0 && index < (all.length >>> 2) ? all.guest.u32(all.address + index * 4) : 0;
}

/** The view a span of records lies in on whole words, null for others.
 * @param {ByteSource} records */
const withinOf = records=>(records instanceof GuestSpan && records.within !== null
    && (records.within.byteOffset + records.place) % 4 === 0 ? records.within : null);

/**
 * The words a run's records are read from: their buffer's one view where they lie
 * aligned in it, from `wordBase`; otherwise their own, from 0. A view made per run was
 * most of what a played run allocated of its own.
 *
 * @param {ByteSource} records @returns {CommandWords}
 */
export function recordWords(records){
    const within = withinOf(records);
    if (within !== null)
    {
        return wordsOf(within.buffer);
    }
    return !(records instanceof GuestSpan) && (records.byteOffset & 3) === 0
        ? wordsOf(records.buffer) : commandWords(records);
}

/**
 * `recordWords` for a walk of the records: those in guest memory through `near`, the
 * walker's own while it lasts.
 *
 * @param {ByteSource} records @param {SpanWords} near @returns {CommandWords}
 */
export const walkWords = (records, near)=>(records instanceof GuestSpan
    && withinOf(records) === null ? near.of(records) : recordWords(records));

/**
 * Whether the records' first `length` bytes lie together, `into` then told where: as signed
 * words, a whole word past 2^31 being a number on the heap where it is handed on.
 *
 * @param {ByteSource} records @param {number} length
 * @param {{ words: Int32Array, at: number }} into
 */
export const placedRecords = (records, length, into)=>{
    const within = withinOf(records);
    if (within !== null)
    {
        into.words = intsOf(within.buffer);
        into.at = wordBase(records);
        return true;
    }
    if (records instanceof GuestSpan)
    {
        return records.guest.placedWords(records.address, Math.floor(length / 4), into);
    }
    if (records.byteOffset % 4 !== 0)
    {
        throw new RangeError(`command records at byte ${records.byteOffset}, on no whole word`);
    }
    into.words = intsOf(records.buffer);
    into.at = records.byteOffset / 4;
    return true;
};

/** Where a run's first word lies in its `recordWords`. @param {ByteSource} records */
export function wordBase(records){
    const within = withinOf(records);
    if (within !== null)
    {
        return (within.byteOffset + /** @type {GuestSpan} */ (records).place) / 4;
    }
    return !(records instanceof GuestSpan) && (records.byteOffset & 3) === 0
        ? records.byteOffset >>> 2 : 0;
}

/** The state blocks a run that applies none does. @type {readonly number[]} */
const NO_TOKENS = Object.freeze([]);
/** What a record that names no objects has of them. @type {readonly any[]} */
const NO_OBJECTS = Object.freeze([]);
/** What a run reads between runs: nothing. @type {Uint32Array<ArrayBufferLike>} */
const EMPTY_WORDS = new Uint32Array(0);
/** @type {Int32Array<ArrayBufferLike>} */
const NO_INTS = new Int32Array(0);
/** @type {Uint8Array<ArrayBufferLike>} */
const EMPTY_BYTES = new Uint8Array(0);

/** What `commandObjects` finds, until it knows how many: never cut, and empty between runs. */
const FOUND = /** @type {any[]} */ ([]);

/** The words of `commandObjects`' and `tokensApplied`'s walks, neither made inside the other. */
const WALKED = lastingSpanWords();

/** The record `argOf` reads: one reader for every run, not one made a run. */
const READ = { all: /** @type {CommandWords} */ (EMPTY_WORDS), at: 0 };
/** @param {number} index */
const argOf = index=>commandWord(READ.all, READ.at + index);

/**
 * A device's command set: its table, and what the seam and the device do
 * with a run of records.
 *
 * @param {readonly [string, number, string?][]} slots  the device interface's methods, IUnknown's
 *     not counted
 * @param {Readonly<Record<string, CommandEntry>>} table
 */
export function commandSet(slots, table){
    /** Each method's slot, the first of a name. @type {Map<string, number>} */
    const slotOf = new Map();
    for (let i = slots.length - 1; i >= 0; i--)
    {
        slotOf.set(slots[i][0], 3 + i);
    }
    /** @param {string} name */
    const commandSlot = name=>slotOf.get(name) ?? 2;
    /** @type {(CommandEntry | undefined)[]} */
    const bySlot = [];
    for (const [name, entry] of Object.entries(table))
    {
        bySlot[commandSlot(name)] = entry;
    }
    /** @type {Map<CommandEntry, string>} */
    const names = new Map(Object.entries(table).map(([name, entry])=>[entry, name]));
    /** The most arguments a record of the set carries. */
    const mostArgs = Math.max(0, ...Object.values(table).map(entry=>entry.args));

    /** The bytes of the records `commandObjects` last went over. */
    let walked = 0;
    /**
     * The objects the records name, in `runCommands`'s order, into one of the caller's lists
     * (`sizedList`). `each` sees every record. It ends at a call the table has not (`walkedBytes`).
     *
     * @param {ByteSource} records
     * @param {(pointer: number) => any} objectAt
     * @param {((slot: number, arg: (index: number) => number) => void) | null} [each]
     * @param {any[][]} [lists]
     * @returns {any[]}
     */
    const commandObjects = (records, objectAt, each = null, lists = [])=>{
        const all = walkWords(records, WALKED);
        const base = wordBase(records);
        const last = base + (records.byteLength >>> 2);
        let count = 0;
        let at = base;
        // `each` and `copiedObjects` read the arguments of the record they were called for,
        // and neither walks another run.
        READ.all = all;
        while (at < last)
        {
            const entry = bySlot[commandWord(all, at)];
            const length = commandWord(all, at + 1) >>> 2;
            if (entry === undefined || length === 0)
            {
                break;
            }
            READ.at = at + ARGS;
            each?.(commandWord(all, at), argOf);
            const named = entry.objects ?? NO_OBJECTS;
            for (let k = 0; k < named.length; k++)
            {
                FOUND[count++] = objectAt(commandWord(all, at + ARGS + named[k])) ?? null;
            }
            const copied = entry.copiedObjects?.(argOf) ?? 0;
            for (let index = 0; index < copied; index++)
            {
                FOUND[count++] = objectAt(commandWord(all, at + ARGS + entry.args + index))
                    ?? null;
            }
            at += length;
        }
        READ.all = EMPTY_WORDS;
        walked = (at - base) * 4;
        const objects = sizedList(lists, count);
        for (let k = 0; k < count; k++)
        {
            objects[k] = FOUND[k];
            FOUND[k] = null;
        }
        return objects;
    };

    /** Which arguments of each slot's record are objects, a bit each. */
    const namedArguments = ()=>{
        const named = new Int32Array(bySlot.length); // cold: once a set.
        for (let slot = 0; slot < named.length; slot++)
        {
            const entry = bySlot[slot];
            if (entry?.copiedObjects)
            {
                throw new Error('commands: a record that names as many objects as it says');
            }
            const objects = entry?.objects ?? NO_OBJECTS;
            for (let k = 0; k < objects.length; k++)
            {
                named[slot] |= 1 << objects[k];
            }
        }
        return named;
    };

    /**
     * The records with the objects they name given by number, where they lie.
     *
     * @param {Uint32Array} run  whole records, of a copy of the caller's
     * @param {readonly any[]} objects  in `runCommands`'s order
     * @param {(object: any) => number} numberOf
     * @param {Uint32Array} tally  counts the calls, by slot
     * @returns {number} how many calls there are
     */
    const numbered = (run, objects, numberOf, tally)=>{
        let next = 0;
        let calls = 0;
        READ.all = run;
        for (let at = 0; at < run.length; calls++)
        {
            const entry = bySlot[run[at]];
            const length = run[at + 1] >>> 2;
            if (entry === undefined || length === 0)
            {
                break;
            }
            tally[run[at]]++;
            READ.at = at + ARGS;
            const named = entry.objects ?? NO_OBJECTS;
            for (let k = 0; k < named.length; k++)
            {
                run[at + ARGS + named[k]] = numberOf(objects[next++]);
            }
            const copied = entry.copiedObjects?.(argOf) ?? 0;
            for (let index = 0; index < copied; index++)
            {
                run[at + ARGS + entry.args + index] = numberOf(objects[next++]);
            }
            at += length;
        }
        READ.all = EMPTY_WORDS;
        return calls;
    };
    /** @param {number} slot */
    const commandName = slot=>names.get(/** @type {CommandEntry} */ (bySlot[slot])) ?? `${slot}`;

    /**
     * The tokens of the state blocks a run applies (`stale` commands that
     * take one): what the device's block mirrors of them is brought up to date
     * after the run.
     *
     * @param {ByteSource} records
     * @returns {readonly number[]}
     */
    const tokensApplied = records=>{
        const all = walkWords(records, WALKED);
        const last = wordBase(records) + (records.byteLength >>> 2);
        /** @type {number[] | null} */
        let tokens = null;
        let at = wordBase(records);
        while (at < last)
        {
            const entry = bySlot[commandWord(all, at)];
            const length = commandWord(all, at + 1) >>> 2;
            if (entry === undefined || length === 0)
            {
                break;
            }
            if (entry.stale && entry.token !== undefined)
            {
                (tokens ??= []).push(commandWord(all, at + ARGS + entry.token));
            }
            at += length;
        }
        return tokens ?? NO_TOKENS;
    };
    /**
     * What a run leaves out where a twin makes every call (`runCommands`), by slot: the calls
     * whose effect is known from one of `from`. `twin`: only getters read it here, and the twin
     * answers them. `block`: the guest's routines keep it, up to where the ring's thread stands.
     * `next`: the next of its kind undoes it, so only the last before a call made is made.
     *
     * @param {readonly NonNullable<CommandEntry['knownFrom']>[]} from
     * @param {(kind: string) => boolean} [written]  whether the run writes into what is bound
     * @returns {Uint8Array}
     */
    const leftOut = (from, written = ()=>false)=>Uint8Array.from(bySlot, entry=>{
        if (!entry?.knownFrom || !from.includes(entry.knownFrom)
            || (entry.binds !== undefined && written(entry.binds)))
        {
            return 0;
        }
        return entry.knownFrom === 'next' ? 2 : 1;
    });
    /**
     * Whether a run applies a state block by its token: what it binds the run
     * does not name, so a recording sends every texture's waiting bytes ahead
     * of it.
     *
     * @param {ByteSource} records
     */
    const appliesBlocks = records=>tokensApplied(records).length > 0;

    /**
     * Makes each call in `records`, in order, on `device`. A record the
     * routines could not have written ends the run, and is reported as one.
     * Nothing is kept of `records`, which may be guest memory the program
     * writes next.
     *
     * @param {any} device
     * @param {ByteSource} records  whole records, aligned to four bytes
     * @param {readonly any[]} objects  what the records' object arguments name, in order
     * @param {(name: string, hr: number) => void} refused  told each call the device refused
     * @param {number} [from]  where in `records` the run begins, in bytes
     * @param {number} [to]  and where it ends
     * @param {Uint8Array | null} [passed]  the calls not made here (`leftOut`), 2 for one the
     *     next with a 2 undoes, made only before a call that is made; null makes all
     * @param {{ take: (slot: number, words: Int32Array, at: number, length: number,
     *     run: { objects: readonly any[], next: number }) => boolean, settle: () => boolean,
     *     endRun: (objects?: readonly any[]) => void, taken: () => number,
     *     before: (slot: number, run: { objects: readonly any[], next: number }) => void,
     *     played: (draws: boolean, run: { next: number }) => void,
     *     walk: (words: Int32Array) => import('../remote/ring-walk.js').WalkRoom | null }
     *     | null} [owed]  takes the records of states of a device that
     *     only records (`owed-states.js`): true for one whose call is not to be made
     * @returns {number} how many calls were made
     */
    const runCommands = (device, records, objects, refused, from = 0, to = records.byteLength,
        passed = null, owed = null)=>
    {
        // The run's reader is the set's own, made once: a frame drains its
        // rings many times. A run made from inside another (a call that
        // drains a ring) gets one of its own.
        const run = running ? makeRun() : idleRun;
        // A run made inside another is in that one's time already.
        const counts = running === 0 ? counting : null;
        counts?.begin();
        running++;
        try
        {
            return playRun(run, device, records, objects, refused, from, to, passed, owed);
        }
        finally
        {
            owed?.endRun(run.objects);
            running--;
            counts?.end();
            // Nothing is kept of the records past the run, nor of its objects.
            run.lie.words = NO_INTS;
            run.records = EMPTY_BYTES;
            run.objects = NO_OBJECTS;
            run.part.source = EMPTY_BYTES;
            run.order.source = EMPTY_BYTES;
            run.near.leave();
        }
    };
    let running = 0;

    /**
     * Where a run is and the reader its calls get (`CommandArgs`).
     */
    const makeRun = ()=>{
        const argDoubles = new Float64Array(mostArgs + 1 >>> 1);
        const args = argDoubles.buffer;
        const run = {
            lie: { words: NO_INTS, at: 0 },
            /** A record's words, where the run does not lie together. */
            record: new Int32Array(mostArgs + ints.length),
            records: /** @type {ByteSource} */ (EMPTY_BYTES),
            near: new SpanWords(),
            objects: NO_OBJECTS,
            data: 0,
            next: 0,
            /** A record's arguments, copied before its call is made: a number read as a float
             *  or a double where it lies is not made on the heap on the way. */
            argInts: new Int32Array(args),
            argWords: new Uint32Array(args),
            /** @type {CommandArgs} */
            call: /** @type {any} */ (null),
            /** What `window` and `indices` answer, filled again by each call. */
            part: new ByteWindow(EMPTY_BYTES, 0, 0),
            order: new ByteWindow(EMPTY_BYTES, 0, 0),
        };
        run.call = {
            bytes: 0,
            arg: index=>keptNumber(run.argWords, index),
            argFloats: new Float32Array(args),
            argInts: run.argInts,
            argDoubles,
            object: ()=>run.objects[run.next++],
            words,
            floats,
            ints,
            first,
            view: (bytes, offset = 0)=>{
                const start = run.data * 4 + offset;
                const end = run.data * 4 + run.call.bytes;
                return run.records.subarray(start, Math.min(end, start + bytes));
            },
            window: (bytes, offset = 0, part = run.part)=>{
                part.source = run.records;
                part.from = run.data * 4 + offset;
                part.length = Math.max(0, Math.min(run.call.bytes - offset, bytes));
                return part;
            },
            indices: bytes=>run.call.window(bytes, 0, run.order),
        };
        return run;
    };
    const idleRun = makeRun();

    /**
     * @param {ReturnType<typeof makeRun>} run
     * @param {any} device @param {ByteSource} records @param {readonly any[]} objects
     * @param {(name: string, hr: number) => void} refused @param {number} from @param {number} to
     * @param {Uint8Array | null} passed
     * @param {Parameters<typeof runCommands>[7]} owed
     */
    const playRun = (run, device, records, objects, refused, from, to, passed, owed = null)=>{
        const end = Math.min(to, records.byteLength);
        // Where the records lie together they are read there; else a record at a time, copied.
        const whole = placedRecords(records, end, run.lie);
        const placed = run.lie.words;
        const base = whole ? run.lie.at >>> 0 : 0;
        const near = whole ? null : run.near.lay(/** @type {GuestSpan} */ (records).guest,
            /** @type {GuestSpan} */ (records).address, end);
        run.records = records;
        run.objects = objects;
        run.next = 0;
        const call = run.call;
        // A batch can end at or beyond byte 2^32 in the run's memory.
        // Places in words are held whole (`| 0`): V8 else took them for fractions in some runs,
        // by what it had compiled first, and boxed a number or more for every record. In the
        // run's memory, which may be 16 GiB, a place has 32 bits (`>>> 0`).
        const last = Math.floor(end / 4) | 0;
        let made = 0;
        /** The last call marked 2 and not made, and where the walk goes on once it is. */
        let waiting = -1;
        let resume = -1;
        // What a device that only records has to play of the run is told by the walk in Rust.
        const walk = owed !== null && whole && passed === null && traced.limit === 0
            ? owed.walk(placed) : null;
        const before = walk === null ? 0 : /** @type {any} */ (owed).taken();
        /** Where the run is in the memory the walk names by word. */
        const lie = base + (placed.byteOffset >>> 2) | 0;
        for (let at = Math.floor(from / 4) | 0; at < last;)
        {
            if (walk !== null)
            {
                at = (walk.next(walk.at, lie + at | 0, lie + last | 0) - lie) | 0;
                if (at >= last)
                {
                    break;
                }
            }
            const slot = near === null ? placed[base + at] : near.at(at);
            const entry = bySlot[slot];
            const length = (near === null ? placed[base + at + 1] : near.at(at + 1)) >>> 2;
            if (entry === undefined || length < ARGS + entry.args || at + length > last)
            {
                refused('commands', 0);
                break;
            }
            if (passed !== null && resume < 0)
            {
                if (passed[slot] !== 0)
                {
                    waiting = passed[slot] === 2 ? at : waiting;
                    made++;
                    at += length;
                    continue;
                }
                if (waiting >= 0)
                {
                    // Counted as it was passed.
                    made--;
                    resume = at;
                    at = waiting;
                    waiting = -1;
                    continue;
                }
            }
            let own = placed;
            let args = base + at + ARGS >>> 0;
            if (near !== null)
            {
                own = run.record;
                args = 0;
                near.copy(at + ARGS, entry.kept ? entry.args
                    : Math.min(length - ARGS, own.length), own);
            }
            walk !== null && /** @type {any} */ (owed).before(slot, run);
            // A traced run shows each call as it is made.
            if (owed !== null && (traced.limit === 0
                ? owed.take(slot, own, args, length - ARGS, run) : owed.settle()))
            {
                made++;
                at = (at + length) | 0;
                continue;
            }
            /** @type {number | void} */
            let hr = undefined;
            try
            {
                if (entry.play !== undefined)
                {
                    hr = entry.play(device, own, args);
                }
                else
                {
                    // An inline vector and a copied one go to the same words, read once.
                    const head = entry.args - (entry.inline ?? 0);
                    const copied = length - ARGS - head;
                    const count = entry.kept ? 0 : Math.min(copied, ints.length);
                    // Word by word: a view of the run made per record costs more than the copy.
                    for (let i = 0; i < head; i++)
                    {
                        run.argInts[i] = own[args + i];
                    }
                    for (let i = 0; i < count; i++)
                    {
                        ints[i] = own[args + head + i];
                    }
                    run.data = at + ARGS + head;
                    call.bytes = copied * 4;
                    hr = /** @type {NonNullable<CommandEntry['make']>} */ (entry.make)(device,
                        call);
                }
            }
            catch (e){
                // The objects it names are read by now, as every call's arguments are.
                loseToRoom(e);
            }
            made++;
            if (counting !== null)
            {
                counting.made(/** @type {string} */ (names.get(entry)));
            }
            if (traced.limit > 0)
            {
                trace(names.get(entry), own, args, entry.args, length - ARGS - entry.args, hr);
            }
            if ((hr ?? 0) !== 0)
            {
                refused(/** @type {string} */ (names.get(entry)), /** @type {number} */ (hr) >>> 0);
            }
            walk !== null && /** @type {any} */ (owed).played(entry.draws === true, run);
            at = (resume < 0 ? at + length : resume) | 0;
            resume = -1;
        }
        return walk === null ? made : made + (/** @type {any} */ (owed).taken() - before | 0);
    };

    return { COMMANDS: table, commandSlot, commandName, commandObjects, walkedBytes: ()=>walked,
        namedArguments, numbered,
        runCommands, leftOut, appliesBlocks, tokensApplied };
}

/**
 * The structures a call hands its device, filled again by each: a device copies what it keeps
 * of one before it returns, as of the program's own memory.
 */
const MATERIAL = blankMaterial();
const LIGHT = blankLight();
const VIEWPORT = { X: 0, Y: 0, Width: 0, Height: 0, MinZ: 0, MaxZ: 1, MinZWord: 0, MaxZWord: 0 };
const BOX = { left: 0, top: 0, right: 0, bottom: 0, front: 0, back: 0 };
const blankRect = ()=>({ left: 0, top: 0, right: 0, bottom: 0 });
const RECTS = [blankRect(), blankRect()];

/**
 * The rectangle four of the copy's words from `from` hold, one of the two a call may hand on.
 *
 * @param {CommandArgs} c @param {number} [from] @param {0 | 1} [which]
 */
export const rectIn = (c, from = 0, which = 0)=>{
    const rect = RECTS[which];
    rect.left = c.words[from];
    rect.top = c.words[from + 1];
    rect.right = c.words[from + 2];
    rect.bottom = c.words[from + 3];
    return rect;
};

/** @param {CommandArgs} c */
const viewportIn = c=>{
    VIEWPORT.X = c.words[0];
    VIEWPORT.Y = c.words[1];
    VIEWPORT.Width = c.words[2];
    VIEWPORT.Height = c.words[3];
    VIEWPORT.MinZ = c.floats[4];
    VIEWPORT.MaxZ = c.floats[5];
    VIEWPORT.MinZWord = c.words[4];
    VIEWPORT.MaxZWord = c.words[5];
    return VIEWPORT;
};

/** @param {CommandArgs} c */
const boxIn = c=>{
    BOX.left = c.words[0];
    BOX.top = c.words[1];
    BOX.right = c.words[2];
    BOX.bottom = c.words[3];
    BOX.front = c.words[4];
    BOX.back = c.words[5];
    return BOX;
};

/** Clear's rectangles, a list for each count of them: 64 at most (`Clear`). */
const AREAS = /** @type {{ x1: number, y1: number, x2: number, y2: number }[][]} */ ([]);

/**
 * Clear's rectangles, four integers each, as the device takes them.
 *
 * @param {Int32Array} copy @param {number} count
 */
const rectsOf = (copy, count)=>{
    const areas = AREAS[count] ??= Array.from({ length: count },
        ()=>({ x1: 0, y1: 0, x2: 0, y2: 0 }));
    for (let k = 0; k < count; k++)
    {
        areas[k].x1 = copy[k * 4];
        areas[k].y1 = copy[k * 4 + 1];
        areas[k].x2 = copy[k * 4 + 2];
        areas[k].y2 = copy[k * 4 + 3];
    }
    return areas;
};

/**
 * The arguments of an indexed draw from the program's memory, and the most its two copies
 * come to: the indices its primitives take, `format` saying their width, then from the
 * first vertex up to `minIndex` and `vertices` past it, `stride` bytes each, which is
 * what the indices may reach. The vertices start at the next whole dword (`indexedBytes`).
 *
 * @typedef {{ type: number, minIndex: number, vertices: number, count: number,
 *     indices: number, format: number, data: number, stride: number, most: number }}
 *     IndexedVertices
 */

/**
 * An indexed draw's copies by its arguments: the indices' bytes, where the vertices start
 * in the copy, and their bytes. The routine writes them so (`commandCode`) and the model
 * of it reads them so (`shadow.js`).
 *
 * @param {number} type @param {number} count  primitives
 * @param {number} format  D3DFMT_INDEX @param {number} reach  minIndex plus the vertices
 * @param {number} stride
 */
export function indexedBytes(type, count, format, reach, stride){
    const indices = vertexCountOf(type, count) * (format === D3DFMT_INDEX.INDEX32 ? 4 : 2);
    const at = (indices + 3) & ~3;
    return { indices, at, vertices: reach * stride };
}

/**
 * The most a draw from the program's own memory copies into a record: past
 * it the host reads the vertices itself, as it does without a ring.
 */
const UP_BYTES = 16 * 1024;

/** D3DCLEAR, the same in both versions. */
const D3DCLEAR_TARGET = 1;
const D3DCLEAR_ZBUFFER = 2;
const D3DCLEAR_STENCIL = 4;

/** D3DPT_POINTLIST to D3DPT_TRIANGLEFAN, a primitive type a draw takes. */
const PRIMITIVE_TYPES = /** @type {[number, number][]} */ ([[1, 6]]);
/** At least one primitive. */
const SOME = /** @type {[number, number][]} */ ([[1, 0xffffffff]]);
/**
 * What a draw from the device's streams checks in the guest: a type, some
 * primitives, a scene, something to read the vertices with and stream zero.
 * A state block applied in the ring may have changed the last two.
 *
 * @param {number} type @param {number} count  the arguments that carry them
 */
const drawChecks = (type, count)=>({
    within: [{ arg: type, ranges: PRIMITIVE_TYPES }, { arg: count, ranges: SOME }],
    needs: DRAW.SCENE | DRAW.DECLARED | DRAW.STREAM, fresh: true,
});

/**
 * The calls both versions' rings carry the same way.
 *
 * @type {Record<string, CommandEntry>}
 */
export const SHARED_COMMANDS = {
    SetRenderState: { args: 2, play: (d, w, at)=>d.SetRenderState(argAt(w, at),
        argAt(w, at + 1)) },
    SetTransform: { args: 2, pointer: 1, bytes: 64,
        play: (d, w, at)=>d.SetTransform(argAt(w, at), vectorAt(w, at + 2, 'floats', 16)) },
    SetTextureStageState: { args: 3,
        play: (d, w, at)=>d.SetTextureStageState(argAt(w, at), argAt(w, at + 1),
            argAt(w, at + 2)) },
    SetMaterial: { args: 1, pointer: 0, bytes: 68,
        make: (d, c)=>d.SetMaterial(materialOf(c.floats, MATERIAL)) },
    SetViewport: { args: 1, pointer: 0, bytes: 24,
        make: (d, c)=>d.SetViewport(viewportIn(c)) },
    SetLight: { args: 2, pointer: 1, bytes: 104,
        make: (d, c)=>d.SetLight(c.arg(0), lightFromDwords(c.floats, c.words, LIGHT)) },
    LightEnable: { args: 2, make: (d, c)=>d.LightEnable(c.arg(0), c.arg(1) !== 0) },
    SetClipPlane: { args: 2, pointer: 1, bytes: 16,
        below: { arg: 0, word: SHADOW.CLIP_PLANES },
        make: (d, c)=>d.SetClipPlane(c.arg(0), c.first('floats', 4)) },
    DrawPrimitive: { args: 3, draws: true, ...drawChecks(0, 2),
        make: (d, c)=>d.DrawPrimitive(c.arg(0), c.arg(1), c.arg(2)) },
    BeginScene: { args: 0, refuses: DRAW.SCENE, make: d=>d.BeginScene() },
    EndScene: { args: 0, needs: DRAW.SCENE, make: d=>d.EndScene() },
    // No rectangles is the whole target; Z comes as a float in a dword. A
    // depth clear needs a depth surface and a stencil clear one with a
    // stencil (`DRAW.DEPTH`, `DRAW.STENCIL`): a program that is refused one
    // clears again with less, so the answer must be the device's.
    Clear: { args: 6, pointer: 1, nullable: 'empty', count: { arg: 0, shift: 4, most: 64 },
        within: [{ arg: 2, ranges: [[D3DCLEAR_TARGET,
            D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL]] }],
        flagNeeds: { arg: 2, pairs: [[D3DCLEAR_ZBUFFER, DRAW.DEPTH],
            [D3DCLEAR_STENCIL, DRAW.DEPTH | DRAW.STENCIL]] },
        make: (d, c)=>d.Clear(c.arg(0), c.arg(1) === 0 ? null : rectsOf(c.ints, c.arg(0)),
            c.arg(2), c.arg(3), c.argFloats[4], c.arg(5)) },
    DrawPrimitiveUP: { args: 4, pointer: 2, kept: true, draws: true,
        vertices: { type: 0, count: 1, stride: 3, most: UP_BYTES },
        needs: DRAW.SCENE | DRAW.DECLARED, fresh: true,
        make: (d, c)=>d.DrawPrimitiveUP(c.arg(0), c.arg(1),
            c.window(vertexCountOf(c.arg(0), c.arg(1)) * c.arg(3)), c.arg(3)) },
    // The occlusion boxes and the quads a game draws by the thousand a second: a crossing
    // each held the drawing thread for the engine thread's answer.
    DrawIndexedPrimitiveUP: { args: 8, kept: true, draws: true,
        indexedVertices: { type: 0, minIndex: 1, vertices: 2, count: 3, indices: 4, format: 5,
            data: 6, stride: 7, most: UP_BYTES },
        needs: DRAW.SCENE | DRAW.DECLARED, fresh: true,
        make: (d, c)=>{
            const copied = indexedBytes(c.arg(0), c.arg(3), c.arg(5), c.arg(1) + c.arg(2),
                c.arg(7));
            if (copied.at + copied.vertices > c.bytes || copied.indices > c.bytes)
            {
                return D3DERR_INVALIDCALL;
            }
            return d.DrawIndexedPrimitiveUP(c.arg(0), c.arg(1), c.arg(2), c.arg(3),
                c.indices(copied.indices), c.arg(5), c.window(copied.vertices, copied.at),
                c.arg(7));
        } },
};

/**
 * A texture's own calls the ring carries, numbered past the device's: the
 * record names the texture first (`self`), and the rectangle or box it adds
 * to what UpdateTexture carries, which the guest has checked against the
 * texture's extent (`dirty`, `TEXTURE.WIDTH`). The same in both versions.
 */
export const TEXTURE_SLOTS = /** @type {[string, number][]} */ ([
    ['Texture.AddDirtyRect', 1],
    ['VolumeTexture.AddDirtyBox', 1],
]);

/** @type {Readonly<Record<string, CommandEntry>>} */
export const TEXTURE_COMMANDS = {
    'Texture.AddDirtyRect': { args: 2, self: true, objects: [0], pointer: 1, bytes: 16,
        dirty: 'rect',
        make: (d, c)=>c.object()?.AddDirtyRect(rectIn(c)) ?? D3DERR_INVALIDCALL },
    'VolumeTexture.AddDirtyBox': { args: 2, self: true, objects: [0], pointer: 1, bytes: 24,
        dirty: 'box',
        make: (d, c)=>c.object()?.AddDirtyBox(boxIn(c)) ?? D3DERR_INVALIDCALL },
};

/**
 * A dynamic buffer's own call the ring carries, numbered past the textures':
 * the move onto another of its storages (`storages.js`) that the guest's lock
 * makes for a DISCARD under draws the ring holds (`seam/shadow.js`,
 * `lockCode`), made after those draws and before any later one. The record
 * names the buffer first (`self`), then the storage. The same in both versions.
 */
export const BUFFER_SLOTS = /** @type {[string, number][]} */ ([['Buffer.Rename', 1]]);

/** @type {Readonly<Record<string, CommandEntry>>} */
export const BUFFER_COMMANDS = {
    'Buffer.Rename': { args: 2, self: true, objects: [0],
        make: (d, c)=>c.object()?.Rename(c.arg(1)) ?? D3DERR_INVALIDCALL },
};

/**
 * Direct3D 8's: its streams take a stride and no offset, its indices a base
 * vertex, its shaders are handles, its indexed draw has no base vertex, and
 * its shader constants are floats alone, up to what a 1.x shader has.
 */
export const D3D8_COMMANDS = commandSet([...IDIRECT3DDEVICE8_SLOTS, ...TEXTURE_SLOTS,
    ...BUFFER_SLOTS], {
    ...SHARED_COMMANDS,
    ...TEXTURE_COMMANDS,
    ...BUFFER_COMMANDS,
    SetTexture: { args: 2, objects: [1], within: [{ arg: 0, ranges: [[0, 7]] }],
        make: (d, c)=>d.SetTexture(c.arg(0), c.object()) },
    SetStreamSource: { args: 3, objects: [1],
        within: [{ arg: 0, ranges: [[0, 15]] }],
        make: (d, c)=>d.SetStreamSource(c.arg(0), c.object(), c.arg(2)) },
    SetIndices: { args: 2, objects: [0], make: (d, c)=>d.SetIndices(c.object(), c.arg(1)) },
    // A whole target onto another of its size, made on the GPU where the device
    // draws elsewhere (`COPY_GUARD_8`), as Direct3D 9's StretchRect.
    CopyRects: { args: 5, objects: [0, 3],
        make: (d, c)=>d.CopyRects(c.object(), null, 0, c.object(), null) },
    // A block the device holds, by its token: an apply leaves what the block
    // mirrors to the host (`stale`), and what a draw checks too when the block
    // holds it -- a vertex shader, a stream, the indices.
    ApplyStateBlock: { args: 1, token: 0, stale: true,
        make: (d, c)=>d.ApplyStateBlock(c.arg(0)) },
    CaptureStateBlock: { args: 1, token: 0, make: (d, c)=>d.CaptureStateBlock(c.arg(0)) },
    // Both targets: a surface made to be one, and a depth surface or none. The
    // block's viewport becomes the target's whole and Clear's checks learn the
    // depth surface (`renderTargetMirror`, `depthStencilMirror`); keeping the
    // bound target, a null one, is the host's, and so is a depth surface
    // smaller than the target (Wine's d3d8 test_depth_stencil_size).
    SetRenderTarget: { args: 2, objects: [0, 1],
        surfaceUsage: [{ arg: 0, mask: D3DUSAGE.RENDERTARGET },
            { arg: 1, mask: D3DUSAGE.DEPTHSTENCIL, nullable: true }],
        depthCovers: { target: 0, depth: 1 },
        make: (d, c)=>d.SetRenderTarget(c.object(), c.object()) },
    // A format is always taken; a shader's handle only while the shader lives.
    SetVertexShader: { args: 1, validated: { arg: 0, when: D3DFVF_RESERVED0 },
        make: (d, c)=>d.SetVertexShader(c.arg(0)) },
    SetPixelShader: { args: 1, validated: { arg: 0, when: 0xffffffff, table: 1 },
        make: (d, c)=>d.SetPixelShader(c.arg(0)) },
    SetVertexShaderConstant: { args: 3, pointer: 1, count: { arg: 2, shift: 4, most: 256 },
        span: 0, make: (d, c)=>d.SetVertexShaderConstant(c.arg(0),
            c.first('floats', c.arg(2) * 4), c.arg(2)) },
    SetPixelShaderConstant: { args: 3, pointer: 1, count: { arg: 2, shift: 4, most: 8 },
        span: 0, make: (d, c)=>d.SetPixelShaderConstant(c.arg(0),
            c.first('floats', c.arg(2) * 4), c.arg(2)) },
    // Without a stream or indices this version draws nothing and says D3D_OK.
    DrawIndexedPrimitive: { args: 5, draws: true, ...drawChecks(0, 4),
        needs: DRAW.SCENE | DRAW.DECLARED,
        make: (d, c)=>d.DrawIndexedPrimitive(c.arg(0), c.arg(1), c.arg(2), c.arg(3), c.arg(4)) },
});
