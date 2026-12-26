/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A batch's module made by the Rust (`emit-rust/batch.rs`): begun as the batch's options say, its
 * regions' functions put in as the Rust emits them or as a stored module had them, and ended. No
 * byte of it is JavaScript's: it lies in the room it was given, in the run's memory. The same
 * bytes as `prepareModule` and `ModuleBuilder` make.
 */

import { FIRST_CALL_BYTES } from './runtime/compiled-ahead.js';
import { Tables } from './runtime/layout.js';
import { NO_STRETCH, ROOM } from './runtime/emitters.js';
import { wordAt } from './emit-rust.js';
import { leftFor } from './emit-rust-regions.js';
import { moduleUnder } from './emit/module-options.js';
import { HeldUnder } from './runtime/held-under.js';

/** By the word of a region's configuration, what of the module's context it has the index of. */
const INDICES = Object.freeze({ materialise: 11, codeHit: 12, spanHit: 13, windowHit: 14,
    transfer: 15, guestCall: 16, entered: 19, sampledCall: 20, f80ToF64: 23, f64ToF80: 24,
    f64ToBcd: 25, round: 26, remainder: 27, trap: 36, rdtsc: 37, frameEntry: 39, x87Invalid: 44 });
const MATH = Object.freeze({ sin: 28, cos: 29, tan: 30, atan2: 31, exp2m1: 32, log2: 33, log1p: 34,
    libm: 43 });
const INDEX_NAMES = Object.keys(INDICES), INDEX_WORDS = Object.values(INDICES);
const MATH_NAMES = Object.keys(MATH), MATH_WORDS = Object.values(MATH);
/** The options of no region yet. */
const NOTHING = Object.freeze({});
const STATE_GLOBAL = 9, TABLES_GLOBAL = 10, CHECK_HOOK = 41, CHECK_CALLER = 42;
/** Its end is laid out in the emitter's own room, which is to be longer then. */
const NO_ROOM = `a module's end has no ${ROOM}`;
/** `module_short`'s answer where no longer room would do. */
const NEVER = 0xffffffff;
/** A memory's most pages where none is said. */
const NO_MOST = 0xffffffff;

/**
 * Where a module is made: 4 bytes aligned, the emitter's memory. `grow` makes it longer by so many
 * bytes at least, `at` another place if need be, and says how long it is now; 0 where it cannot,
 * and all is as it was. What was there still lies where it did. `ended` is
 * told where in the memory the module lies, and answers it as it is to be read: its bytes, or for
 * who only says it on, an object of a view's `buffer`, `byteOffset` and `length`.
 * @typedef {{ at: number, bytes: number, grow?: (bytes: number) => number,
 *     ended?: (at: number, length: number) => Pick<Uint8Array, 'buffer' | 'byteOffset' | 'length'>
 *     }} ModuleRoom
 */

/** @typedef {ReturnType<typeof import('./emit-rust-told.js').rustEmitter>} Emitting */

/**
 * Begins a batch's module, or says why it is the JavaScript's. A thread's is one, begun again.
 * @param {Emitting} emitting  the thread's Rust @param {ModuleRoom} room
 * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {Parameters<typeof moduleUnder>[1]} features
 * @param {NonNullable<Parameters<typeof import('./runtime/emit-jobs.js').emitBatchBy>[4]>} options
 * @param {number} jobs  how many regions are asked for
 * @returns {RustModule | string}
 */
export function beginRustModule(emitting, room, layout, features, options, jobs){
    const module = (emitting.modules ?? modulesOf(emitting)).of(layout, features, options);
    return typeof module === 'string' ? module : module.begin(room, jobs);
}

/** @param {Emitting} emitting */
const modulesOf = emitting=>emitting.modules = new HeldUnder(
    (...under)=>moduleOf(emitting, ...under));

/** @param {Emitting} emitting @param {Parameters<typeof beginRustModule>[2]} layout
 * @param {Parameters<typeof beginRustModule>[3]} features
 * @param {Parameters<typeof beginRustModule>[4]} options */
function moduleOf(emitting, layout, features, options){
    const { context, limits } = moduleUnder(layout, features, options.memory ?? {}, {
        ...options, place: undefined, leaveOut: new Set(options.leaveOut ?? []) });
    const why = leftFor(context);
    return why ?? new RustModule(emitting, context, limits, { placed: options.place === true,
        resume: options.resume === true && context.hash === true,
        firstCall: options.firstCallBytes ?? FIRST_CALL_BYTES });
}

export class RustModule {
    /**
     * @param {Emitting} emitting @param {any} context
     * @param {{ min: number, max?: number, shared: boolean }} limits
     * @param {{ placed: boolean, resume: boolean, firstCall: number }} shape
     */
    constructor({ rust, configure }, context, limits, { placed, resume, firstCall }){
        const { exports, bytes } = rust;
        this.rust = rust;
        this.configure = configure;
        this.exports = exports;
        /** @type {ModuleRoom} */
        this.room = { at: 0, bytes: 0 };
        this.limits = limits;
        this.placed = placed;
        this.firstCall = firstCall;
        this.jobs = 0;
        this.ownBytes = this.copiesBytes = 0;
        this.bytes = bytes;
        this.view = new Uint32Array(bytes.buffer);
        this.made = exports.module_made() >>> 0;
        const { layout } = context;
        /** As a batch's module has it (`BatchModule`). */
        this.m = this;
        /** What its regions are emitted under: a `ModuleContext`, this its module. */
        this.context = context;
        context.m = this;
        context.math = {};
        this.nextFunction = 0;
        if (layout.placed === true && layout.shared !== true)
        {
            context.moved = true;
        }
        const { hash: hashed, checkTransfers: check = false } = context;
        this.check = check;
        /** The bits `module_begin` is told. */
        this.shape = (limits.shared ? 1 : 0) | (hashed ? 2 : 0)
            | (context.trapPort !== undefined ? 4 : 0) | (check ? 8 : 0) | (resume ? 16 : 0)
            | (context.callReturn === true ? 32 : 0) | (context.profileCalls === true ? 64 : 0)
            | (context.crossTailCalls === false ? 0 : 128);
        /** As `ModuleFunctions.put` asks a module: the functions it may import, by their names,
         * and how many are its own. */
        this.functionFields = [...context.trapPort === undefined ? [] : ['trap'], ...IMPORTED,
            ...check ? ['checkTransfer'] : []];
        this.importedFunctions = this.functionFields.length;
        const module = this;
        this.functions = {
            get length(){
                return module.nextFunction - module.importedFunctions;
            },
            /** The Rust takes none of a region that failed. */
            set length(_){},
        };
    }

    /** Begins a batch's of so many jobs. @param {ModuleRoom} room @param {number} jobs */
    begin(room, jobs){
        const { exports, context, limits, placed, shape } = this;
        const { layout, math } = context;
        this.room = room;
        this.jobs = jobs;
        this.ownBytes = this.copiesBytes = 0;
        this.nextFunction = 0;
        this.#reach();
        const { view } = this;
        this.configure(context, NOTHING);
        const at = exports.module_at() >>> 0;
        view[at] = shape;
        view[at + 1] = limits.min;
        view[at + 2] = limits.max ?? NO_MOST;
        view[at + 3] = context.hash === true && placed ? jobs : 0;
        view[at + 4] = this.firstCall;
        view[at + 5] = layout.tables + Tables.HASH;
        view[at + 6] = layout.hashShift ?? 16;
        this.nextFunction = exports.module_begin(wordAt(room.at), room.bytes);
        const words = exports.config_at() >>> 0;
        for (let k = 0; k < INDEX_NAMES.length; k++)
        {
            context[INDEX_NAMES[k]] = view[words + INDEX_WORDS[k]];
        }
        for (let k = 0; k < MATH_NAMES.length; k++)
        {
            math[MATH_NAMES[k]] = view[words + MATH_WORDS[k]];
        }
        if (layout.shared === true)
        {
            context.stateBase = view[words + STATE_GLOBAL];
            context.tablesBase = view[words + TABLES_GLOBAL];
        }
        if (this.check)
        {
            context.check = { hook: view[words + CHECK_HOOK], caller: view[words + CHECK_CALLER] };
        }
        if (exports.module_short(0, 0, 0, 0) >>> 0 === NEVER)
        {
            throw new Error(NO_ROOM);
        }
        return this;
    }

    /** The room's bytes and words, whose memory may have grown since. */
    #reach(){
        const { at, bytes } = this.room;
        if (at + bytes > this.bytes.length)
        {
            this.bytes = this.rust.bytesTo(at + bytes);
            this.view = new Uint32Array(this.bytes.buffer);
        }
    }

    /** Has the room be longer by `short` bytes; whether it is long enough. @param {number} short */
    #holds(short){
        if (short === 0)
        {
            return true;
        }
        const whole = Math.ceil(short / 4) * 4;
        const bytes = short === NEVER ? 0 : this.room.grow?.(whole) ?? 0;
        if (bytes < this.room.bytes + whole)
        {
            return false;
        }
        this.room.bytes = bytes;
        this.#reach();
        this.exports.module_grow(wordAt(this.room.at), bytes);
        return true;
    }

    /** Whether there is room for functions put in `whole`, and for the end after them.
     * @param {number} functions @param {number} bytes  their code's
     * @param {number} hints  how many they have @param {number} calls */
    holds(functions, bytes, hints, calls){
        return this.#holds(
            this.exports.module_short(functions, bytes, hints + calls, hints) >>> 0);
    }

    /** Takes the functions of the region the Rust emitted last: the first one's index. */
    emitted(){
        const short = this.exports.module_short_of() >>> 0;
        if (!this.#holds(short))
        {
            throw new Error(short === NEVER ? NO_ROOM : NO_STRETCH);
        }
        this.nextFunction += this.rust.words[14];
        return this.exports.module_add(0, 0);
    }

    /** A function as another module has it, its locals' declarations and its code in one
     * (`ModuleBuilder.whole`), where `holds` said there is room.
     * @param {number} kind  its type @param {Uint8Array} code
     * @param {number[]} hints @param {number} hinted  how many
     * @param {number[]} calls @param {number} called */
    whole(kind, code, hints, hinted, calls, called){
        const { exports, view, made } = this;
        exports.module_put(kind, code.length, hinted, called);
        this.bytes.set(code, this.room.at + view[made]);
        for (let k = 0; k < hinted; k++)
        {
            view[view[made + 1] + k] = hints[k];
        }
        for (let k = 0; k < called; k++)
        {
            view[view[made + 2] + k] = calls[k];
        }
        this.nextFunction++;
    }

    /**
     * Says whose the last functions are: the job's, of the region at `entry`; `ownBytes` and
     * `copiesBytes` are then the lengths of its code and its copies'.
     * @param {number} job @param {number} entry @param {number} own @param {number} copies
     *     their indices, -1 for no copies
     */
    region(job, entry, own, copies){
        this.exports.module_region(job, entry, Number(copies >= 0), Number(own < copies));
        this.ownBytes = this.view[this.made];
        this.copiesBytes = this.view[this.made + 1];
    }

    /** The module's bytes where they lie, `RECORD_ROOM` before them free. */
    end(){
        const { exports, view, made, jobs } = this;
        // The regions held lie in the room its head is laid out in; each was emitted or let be.
        exports.let_go();
        const short = exports.module_end(jobs) >>> 0;
        if (short !== 0)
        {
            // What `module_short` leaves for the end is too little.
            throw new Error(`emit: a module's end is short of ${short} bytes`);
        }
        const from = this.room.at + view[made];
        const length = view[made + 1];
        return /** @type {Uint8Array} */ (this.room.ended?.(from, length)
            ?? this.bytes.subarray(from, from + length));
    }
}

/** The functions every module may import past its port's (`IMPORTS` of `batch.rs`). */
const IMPORTED = ['rdtsc', 'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
    'materialise', 'f80ToF64', 'f64ToF80', 'round', 'codeHit', 'f64ToBcd', 'x87Invalid',
    'remainder', 'spanHit', 'windowHit', 'frameEntry'];
