/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Ways to write one thing, for `jsc-bytes.mjs`: the sample of its catalog entry. */

const target = { sum: 0, add(/** @type {number} */ a, /** @type {number} */ b){
    this.sum = a + b | 0;
} };
const args = /** @type {[number, number]} */ ([1, 2]);
const name = /** @type {const} */ (['add', 'add']);
const map = new Map();

export const spreadCall = (/** @type {number} */ turn)=>target[name[turn & 1]](...args);
export const applied = (/** @type {number} */ turn)=>
    target[name[turn & 1]].apply(target, args);
/** @param {number[]} given */
const rest = (...given)=>target.add(given[0], given[1]);
export const restParameter = (/** @type {number} */ turn)=>rest(turn, 2);
export const keyInAndOut = (/** @type {number} */ turn)=>{
    map.set(turn, turn);
    map.delete(turn);
};
export const fraction = (/** @type {number} */ turn)=>{
    target.sum = turn / 3;
};
