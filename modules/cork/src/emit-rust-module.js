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
import { leftFor } from './emit-rust-regions.js';
import { moduleUnder } from './emit/module.js';

/** By the word of a region's configuration, what of the module's context it has the index of. */
const INDICES = Object.freeze({ materialise: 11, codeHit: 12, spanHit: 13, windowHit: 14,
    transfer: 15, guestCall: 16, entered: 19, sampledCall: 20, f80ToF64: 23, f64ToF80: 24,
    f64ToBcd: 25, round: 26, remainder: 27, trap: 36, rdtsc: 37, frameEntry: 39, x87Invalid: 44 });
const MATH = Object.freeze({ sin: 28, cos: 29, tan: 30, atan2: 31, exp2m1: 32, log2: 33, log1p: 34,
    libm: 43 });
const STATE_GLOBAL = 9, TABLES_GLOBAL = 10, CHECK_HOOK = 41, CHECK_CALLER = 42;
/** A memory's most pages where none is said. */
const NO_MOST = 0xffffffff;

/**
 * Where a module is made: 4 bytes aligned, the emitter's memory. `grow` makes it longer from the
 * same place by so many bytes at least, and says how long it is now; 0 where it cannot.
 * @typedef {{ at: number, bytes: number, grow?: (bytes: number) => number }} ModuleRoom
 */

/** @typedef {ReturnType<typeof import('./emit-rust-regions.js').rustEmitter>} Emitting */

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
        this.room = { ...room };
        this.jobs = jobs;
        this.view = new Uint32Array(bytes.buffer);
        this.made = exports.module_made() >>> 2;
        const { layout } = context;
        const { view } = this;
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
        layout.hashShift ?? 16], exports.module_at() >>> 2);
        this.nextFunction = exports.module_begin(room.at, room.bytes);
        const words = exports.config_at() >>> 2;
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
    }

    get functions(){
        return { length: this.nextFunction - this.importedFunctions };
    }

    /** Makes the room longer. @param {number} by  bytes that do */
    #grow(by){
        const whole = Math.ceil(by / 4) * 4;
        const bytes = this.room.grow?.(whole) ?? 0;
        if (bytes < this.room.bytes + whole)
        {
            throw new Error('emit: no room for the batch\'s module');
        }
        this.room.bytes = bytes;
        this.exports.module_grow(bytes);
    }

    /** What `ask` answers once there is room. @param {() => number} ask  0 where that is short
     * @param {number} most  bytes that would do */
    #within(ask, most){
        const answer = ask();
        if (answer !== 0)
        {
            return answer;
        }
        this.#grow(most);
        return ask();
    }

    /** Takes the functions of the region the Rust emitted last: the first one's index. */
    emitted(){
        const { words } = this.rust;
        let most = 0;
        for (let k = 0; k < words[14]; k++)
        {
            const own = 16 + 8 * k;
            most += 64 + words[own + 1] + words[own + 3]
                + 4 * (words[own + 5] + (words[own + 7] & 0x7fffffff));
        }
        const first = this.#within(()=>this.exports.module_add(0, 0), most);
        this.nextFunction += words[14];
        return first;
    }

    /** A function as another module has it, its locals' declarations and its code in one
     * (`ModuleBuilder.whole`).
     * @param {number} kind  its type @param {Uint8Array} code
     * @param {number[]} hints @param {number[]} calls @param {number} called */
    whole(kind, code, hints, calls, called){
        const { exports, view, made } = this;
        this.#within(()=>exports.module_put(kind, code.length, hints.length, called),
            64 + code.length + 4 * (hints.length + called));
        this.rust.bytes.set(code, view[made]);
        for (let k = 0; k < hints.length; k++)
        {
            view[(view[made + 1] >>> 2) + k] = hints[k];
        }
        for (let k = 0; k < called; k++)
        {
            view[(view[made + 2] >>> 2) + k] = calls[k];
        }
        this.nextFunction++;
    }

    /**
     * Says whose the last functions are: the job's, of the region at `entry`. Answers the lengths
     * of its code and its copies', 0 for none.
     * @param {number} job @param {number} entry @param {number} own @param {number} copies
     *     their indices, -1 for no copies
     */
    region(job, entry, own, copies){
        this.exports.module_region(job, entry, Number(copies >= 0), Number(own < copies));
        return { own: this.view[this.made], copies: this.view[this.made + 1] };
    }

    /** The module's bytes where they lie, `RECORD_ROOM` before them free. */
    end(){
        const short = this.exports.module_end(this.jobs);
        if (short !== 0)
        {
            this.#grow(short);
            this.exports.module_end(this.jobs);
        }
        const [at, length] = this.view.subarray(this.made, this.made + 2);
        return this.rust.bytes.subarray(at, at + length);
    }
}

/** The functions every module may import past its port's (`IMPORTS` of `batch.rs`). */
const IMPORTED = ['rdtsc', 'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
    'materialise', 'f80ToF64', 'f64ToF80', 'round', 'codeHit', 'f64ToBcd', 'x87Invalid',
    'remainder', 'spanHit', 'windowHit', 'frameEntry'];
