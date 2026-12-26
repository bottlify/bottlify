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

/** By the word of a region's configuration, what of the module's context it has the index of. */
const INDICES = Object.freeze({ materialise: 11, codeHit: 12, spanHit: 13, windowHit: 14,
    transfer: 15, guestCall: 16, entered: 19, sampledCall: 20, f80ToF64: 23, f64ToF80: 24,
    f64ToBcd: 25, round: 26, remainder: 27, trap: 36, rdtsc: 37, frameEntry: 39, x87Invalid: 44 });
const MATH = Object.freeze({ sin: 28, cos: 29, tan: 30, atan2: 31, exp2m1: 32, log2: 33, log1p: 34,
    libm: 43 });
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
 * told where in it the module lies, and answers where it is to be read.
 * @typedef {{ at: number, bytes: number, grow?: (bytes: number) => number,
 *     ended?: (module: Uint8Array) => Uint8Array }} ModuleRoom
 */

/** @typedef {ReturnType<typeof import('./emit-rust-told.js').rustEmitter>} Emitting */

/**
 * Begins a batch's module, or says why it is the JavaScript's.
 *
 * @param {Emitting} emitting  the thread's Rust @param {ModuleRoom} room
 * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {Parameters<typeof moduleUnder>[1]} features
 * @param {NonNullable<Parameters<typeof import('./runtime/emit-jobs.js').emitBatchBy>[4]>} options
 * @param {number} jobs  how many regions are asked for
 * @returns {RustModule | string}
 */
export function beginRustModule(emitting, room, layout, features, options, jobs){
    const place = options.place === true ? jobs : 0;
    const { context, limits } = moduleUnder(layout, features, options.memory ?? {}, {
        ...options, place, leaveOut: new Set(options.leaveOut ?? []) });
    const why = leftFor(context);
    return why ?? new RustModule(emitting, room, context, limits, { place, jobs,
        resume: options.resume === true && context.hash === true,
        firstCall: options.firstCallBytes ?? FIRST_CALL_BYTES });
}

export class RustModule {
    /**
     * @param {Emitting} emitting @param {ModuleRoom} room @param {any} context
     * @param {{ min: number, max?: number, shared: boolean }} limits
     * @param {{ place: number, jobs: number, resume: boolean, firstCall: number }} shape
     */
    constructor({ rust, configure }, room, context, limits, { place, jobs, resume, firstCall }){
        const { exports, bytes } = rust;
        this.rust = rust;
        this.exports = exports;
        this.room = room;
        this.jobs = jobs;
        this.ownBytes = this.copiesBytes = 0;
        this.bytes = bytes;
        this.view = new Uint32Array(bytes.buffer);
        this.#reach();
        this.made = exports.module_made() >>> 0;
        const { layout } = context;
        const { view } = this;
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
        configure(context, {});
        const { hash: hashed, checkTransfers: check = false } = context;
        const placed = hashed === true ? place : 0;
        view.set([(limits.shared ? 1 : 0) | (hashed ? 2 : 0)
            | (context.trapPort !== undefined ? 4 : 0) | (check ? 8 : 0) | (resume ? 16 : 0)
            | (context.callReturn === true ? 32 : 0) | (context.profileCalls === true ? 64 : 0)
            | (context.crossTailCalls === false ? 0 : 128),
        limits.min, limits.max ?? NO_MOST, placed, firstCall, layout.tables + Tables.HASH,
        layout.hashShift ?? 16], exports.module_at() >>> 0);
        this.nextFunction = exports.module_begin(wordAt(room.at), room.bytes);
        const words = exports.config_at() >>> 0;
        for (const [name, word] of Object.entries(INDICES))
        {
            context[name] = view[words + word];
        }
        for (const [name, word] of Object.entries(MATH))
        {
            context.math[name] = view[words + word];
        }
        if (layout.shared === true)
        {
            context.stateBase = view[words + STATE_GLOBAL];
            context.tablesBase = view[words + TABLES_GLOBAL];
        }
        if (check)
        {
            context.check = { hook: view[words + CHECK_HOOK], caller: view[words + CHECK_CALLER] };
        }
        /** As `ModuleFunctions.put` asks a module: the functions it may import, by their names,
         * and how many are its own. */
        this.functionFields = [...context.trapPort === undefined ? [] : ['trap'], ...IMPORTED,
            ...check ? ['checkTransfer'] : []];
        this.importedFunctions = this.functionFields.length;
        if (exports.module_short(0, 0, 0, 0) >>> 0 === NEVER)
        {
            throw new Error(NO_ROOM);
        }
    }

    get functions(){
        return { length: this.nextFunction - this.importedFunctions };
    }

    /** The room's bytes and words, whose memory may have grown since. */
    #reach(){
        const { at, bytes } = this.room;
        this.bytes = this.rust.bytesTo(at + bytes);
        this.view = new Uint32Array(this.bytes.buffer);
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
        const bytes = this.bytes.subarray(from, from + view[made + 1]);
        return this.room.ended?.(bytes) ?? bytes;
    }
}

/** The functions every module may import past its port's (`IMPORTS` of `batch.rs`). */
const IMPORTED = ['rdtsc', 'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
    'materialise', 'f80ToF64', 'f64ToF80', 'round', 'codeHit', 'f64ToBcd', 'x87Invalid',
    'remainder', 'spanHit', 'windowHit', 'frameEntry'];
