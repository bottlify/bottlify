/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Bytes of machine code a byte of wasm: of a module just made, and of a warm one. */
const COLD = 2.5, WARM = 4.15;
/** How many steps of its executor's work a module takes to be warm, evenly. */
const STEPS = 25;

/**
 * code-reckoning - the machine code the engine has or will have for the modules it was given,
 * reckoned from their wasm: the reference of cork's `code_room.rs`, and what a host without that
 * interpreter counts by.
 */
export function createCodeReckoning(){
    /** Wasm bytes by the step their modules were made in. @type {Map<number, number>} */
    const made = new Map();
    let now = 0;
    let sum = 0;
    /** One for every look. @param {number} bytes @param {number} born */
    const add = (bytes, born)=>{
        const age = Math.min(STEPS, now - born);
        sum += bytes * Math.floor(COLD * 100 + (WARM - COLD) * 100 * age / STEPS);
    };
    return {
        /** A module of so many bytes was made in a step: the step it is to be told gone with.
         * @param {number} bytes @param {number} step */
        made(bytes, step){
            now = Math.max(now, step);
            made.set(now, (made.get(now) ?? 0) + bytes);
            return now;
        },
        /** The engine collected one. @param {number} bytes @param {number} born */
        gone(bytes, born){
            made.set(born, /** @type {number} */ (made.get(born)) - bytes);
        },
        /** KiB of machine code there is or will be for them all, as of a step.
         * @param {number} step */
        held(step){
            now = Math.max(now, step);
            sum = 0;
            made.forEach(add);
            return Math.ceil(Math.floor(sum / 100) / 1024);
        },
    };
}
