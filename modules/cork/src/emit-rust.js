/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial emitter in Rust (`emit-rust/`): the integer part of the 32-bit translator as one
 * wasm module, from a region's bytes to its module's. One call a region; what it answers lies
 * in its memory until the next.
 */

import { MODULE_BASE64, OPERATIONS } from './emit-rust.bytes.js';

/** Why a region is not its own, by the answer's first word (`Why` of `emit-rust/lib.rs`). */
export const WHY = Object.freeze(['emitted', 'operation', 'undecodable', 'forming', 'helper',
    'form', 'shape', 'room']);

/** The answer's words, past why and what. */
export const Answer = Object.freeze({
    WHY: 0, DETAIL: 1, WASM: 2, WASM_LENGTH: 3, FUNCTION: 4, COPIES: 5, LABELS: 6,
    LABELS_LENGTH: 7, INSTRUCTIONS: 8, LOOPS: 9, FOLDS: 10, STACK_PROOFS: 11, RELAXED: 12,
    RELAXED_LENGTH: 13, BLOCKS: 14, BLOCKS_LENGTH: 15, BYTES: 16, FULL: 17, HASH: 18,
    PAGES: 20, PAGES_LENGTH: 21, READS: 22, READS_LENGTH: 23, GRANTED: 24, GRANTED_LENGTH: 25,
    SOURCES: 26, SOURCES_LENGTH: 27, SOURCE_BYTES: 28, SOURCE_BYTES_LENGTH: 29,
});

/** The emitter's module, compiled. */
export const compileRustEmitter = ()=>new WebAssembly.Module(
    Uint8Array.from(atob(MODULE_BASE64), character=>character.charCodeAt(0)));

/** An instance: one thread's, its own memory. @param {WebAssembly.Module} [module] */
export function createRustEmitter(module = compileRustEmitter()){
    const exports = /** @type {any} */ (new WebAssembly.Instance(module, {}).exports);
    const memory = /** @type {WebAssembly.Memory} */ (exports.memory);
    const bytes = new Uint8Array(memory.buffer);
    const code = exports.code_at();
    const room = exports.code_room();
    const words = new Uint32Array(memory.buffer, exports.answer_at(), 32);
    let used = 0;
    return {
        /** The answer's words (`Answer`). */
        words,
        bytes,
        exports,
        /** Puts an image in; answers its place, which `emit` takes. @param {Uint8Array} image */
        load(image){
            const from = used;
            if (from + image.length > room)
            {
                throw new RangeError(`emit-rust: ${from + image.length} bytes, past ${room}`);
            }
            bytes.set(image, code + from);
            used += image.length;
            return from;
        },
        /** Lets go of the images. */
        clear(){
            used = 0;
        },
        /**
         * Emits the region at `entry` of the image of `length` bytes put in at `from`, which lies
         * at the guest address `at`; answers why it is not this emitter's, 0 where it is.
         *
         * @type {(from: number, length: number, at: number, entry: number, ramSize: number)
         *     => number}
         */
        emit: exports.emit,
        /** The module emitted last, in the emitter's memory. */
        wasm: ()=>bytes.subarray(words[Answer.WASM],
            words[Answer.WASM] + words[Answer.WASM_LENGTH]),
        /** What the last region was refused for. */
        refusal: ()=>`${WHY[words[0]]}${words[0] === 1 || words[0] === 5
            ? `: ${OPERATIONS[words[1]]}` : ` at ${words[1].toString(16)}`}`,
    };
}
