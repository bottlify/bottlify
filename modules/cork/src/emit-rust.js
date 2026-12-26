/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial emitter in Rust (`emit-rust/`): the integer part of the 32-bit translator as one
 * wasm module, from a region's bytes to its module's. It runs in the guest's memory and reads the
 * code where it lies. One call a region; what it answers lies there until the next.
 */

import { tellHelpers } from './emit-rust-helpers.js';
import { BUILDS } from './emit-rust.built.js';
import { bufferReaching } from '@bottlify/cellar';
import { RUST_MOST } from './runtime/emitters.js';

/** Why a region is not its own, by the answer's first word (`Why` of `emit-rust/lib.rs`). */
export const WHY = Object.freeze(['emitted', 'undecodable', 'forming', 'helper', 'shape', 'room',
    'ways out', 'depth of its stack']);

/** Why a call's callees are not in its region, by the Rust's number of it (`Apart`). */
export const WHY_APART = Object.freeze(['full', 'blocks', 'bytes', 'shape', 'nested', 'unpredicted',
    'translated']);

/** The answer's words, past why and what. */
export const Answer = Object.freeze({
    WHY: 0, DETAIL: 1, WASM: 2, WASM_LENGTH: 3, FUNCTION: 4, COPIES: 5, LABELS: 6,
    LABELS_LENGTH: 7, INSTRUCTIONS: 8, LOOPS: 9, FOLDS: 10, STACK_PROOFS: 11, RELAXED: 12,
    RELAXED_LENGTH: 13, BLOCKS: 14, BLOCKS_LENGTH: 15, BYTES: 16, FULL: 17, HASH: 18,
    PAGES: 20, PAGES_LENGTH: 21, READS: 22, READS_LENGTH: 23, GRANTED: 24, GRANTED_LENGTH: 25,
    SOURCES: 26, SOURCES_LENGTH: 27, SOURCE_BYTES: 28, SOURCE_BYTES_LENGTH: 29,
    FUSED: 38, PRIVATE: 39, PRIVATE_LENGTH: 40, REFUSALS: 41, REFUSALS_LENGTH: 42,
});

/** What it takes of the memory besides its statics: a stack, and room for a region's tables, of
 * which only what the largest region met has used is ever written. */
const STACK = 128 << 10;
const TABLES = 32 << 20;
/** The bytes its tables are lent first past their own room, twice as many each time after. */
const LENT_FIRST = 1 << 20;
/** What an instance takes before its tables, by its build. @param {{ statics: number }} build */
const beforeOf = ({ statics })=>Math.ceil(statics / 16) * 16 + STACK;
/** Of a memory of 32-bit addresses. */
export const BEFORE = beforeOf(BUILDS[0]);
/** The bytes an instance is placed in, 16 bytes aligned. */
export const PLACE_BYTES = Math.max(...BUILDS.map(beforeOf)) + TABLES;

/**
 * A place in the memory as the Rust is told one: by the word of 32 bits there, which names any
 * place of a memory64 too. @param {number} at
 */
export function wordAt(at){
    if (at % 4 !== 0)
    {
        throw new Error(`cork: ${at} is no word's place`);
    }
    return at / 4;
}

/** Which of the two builds a module is (`emit-rust.built.js`), by its exports: a memory64's has one
 * that says so. @param {WebAssembly.Module} module */
const buildOf = module=>BUILDS[Number(WebAssembly.Module.exports(module).some(({ name })=>
    name === 'wide'))];

/**
 * An instance in the memory the guest's code lies in: one thread's, `room` bytes from `at` its
 * own. A region whose tables pass that room is left (`WHY`).
 *
 * @param {WebAssembly.Memory} memory  shared @param {number} at
 * @param {WebAssembly.Module} module  `loadRustEmitter`'s @param {number} [room]
 * @param {(bytes: number) => number} [lend]  lends its tables so many bytes more until `narrow`:
 *     where they lie, 16 bytes aligned, or 0 for none
 */
export function createRustEmitter(memory, at, module, room = PLACE_BYTES, lend = undefined){
    /** The bytes to ask for next, and whether some are lent. */
    let next = LENT_FIRST, lent = false;
    const buffer = bufferReaching(memory, at + room);
    const build = buildOf(module), before = beforeOf(build);
    const stack = at + before - STACK;
    // Its statics that begin as zeros are not in the module: the room may be another's old one.
    new Uint8Array(buffer, at, stack - at).fill(0);
    const { table, wide } = build;
    const value = wide ? 'i64' : 'i32';
    /** An address as its memory has them. @param {number} to */
    const address = to=>/** @type {any} */ (wide ? BigInt(to) : to);
    const top = new WebAssembly.Global({ value, mutable: true }, address(stack + STACK));
    const pointer = (/** @type {number} */ to)=>new WebAssembly.Global({ value }, address(to));
    const exports = /** @type {any} */ (new WebAssembly.Instance(module, { env: {
        memory, __memory_base: pointer(at), __stack_pointer: top,
        __indirect_function_table: new WebAssembly.Table(/** @type {any} */ (
            { element: 'anyfunc', address: value, initial: address(table) })),
        __table_base: pointer(0),
    } }).exports);
    exports.__wasm_apply_data_relocs();
    exports.place(wordAt(stack + STACK), room - before, STACK);
    let bytes = new Uint8Array(buffer);
    /** Told as the memory is seen anew, longer. @type {((bytes: Uint8Array) => void)[]} */
    const looks = [];
    tellHelpers(exports, new Uint32Array(buffer), true);
    const words = new Uint32Array(buffer, 4 * (exports.answer_at() >>> 0), 43);
    const formed = new Uint32Array(buffer, 4 * (exports.formed_at() >>> 0), 43);
    /** @param {Uint32Array} of */
    const refusal = (of = words)=>`${WHY[of[0]]} at ${of[1].toString(16)}`;
    return {
        /** The answer's words (`Answer`). */
        words,
        /** The same of the region formed last (`form_region`). */
        formed,
        /** The memory, as far as anything of its own lies. */
        get bytes(){
            return bytes;
        },
        looks,
        /** The bytes of its tables. */
        room: room - before,
        /** The memory's bytes, as far as `end` at least: it may have grown.
         * @param {number} end */
        bytesTo: end=>(end <= bytes.byteLength ? bytes
            : new Uint8Array(bufferReaching(memory, end))),
        exports,
        module,
        /** Has the tables lie in a longer room, what is held and formed staying: whether there is
         * one. Not asked for again in a batch that was refused it. */
        widen(){
            const place = lend === undefined || next > RUST_MOST ? 0 : lend(next);
            if (place === 0)
            {
                next = Infinity;
                return false;
            }
            if (place + next > bytes.byteLength)
            {
                // Another thread grew the memory to place it.
                bytes = new Uint8Array(bufferReaching(memory, place + next));
                looks.forEach(look=>look(bytes));
            }
            exports.widen(wordAt(place), next);
            lent = true;
            next *= 2;
            return true;
        },
        /** The first room again, before those lent go back: nothing is held after. */
        narrow(){
            lent && exports.narrow();
            lent = false;
            next = LENT_FIRST;
        },
        /** Ready again after a call that did not come back. */
        again(){
            top.value = address(stack + STACK);
        },
        /**
         * Emits the region at `entry` of the `length` bytes of code at `from` in the memory, whose
         * guest address is `at`; answers why it is not this emitter's, 0 where it is.
         *
         * @type {(from: number, length: number, at: number, entry: number, ramSize: number)
         *     => number}
         */
        emit: (from, length, base, entry, ramSize)=>
            exports.emit(wordAt(from), length, base, entry, ramSize),
        /** The module emitted last, in the memory. */
        wasm: ()=>bytes.subarray(4 * words[Answer.WASM],
            4 * words[Answer.WASM] + words[Answer.WASM_LENGTH]),
        /** Where a fault of its own was, by its file and line, or undefined for another. */
        fellAt(){
            const from = 4 * words[2] + (words[3] >>> 16);
            return words[3] === 0 ? undefined : `${String.fromCharCode(
                ...bytes.subarray(from, from + (words[3] & 0xffff)))}:${words[1]}`;
        },
        /** What the last region was refused for, or by `formed` the last not formed. */
        refusal,
    };
}
