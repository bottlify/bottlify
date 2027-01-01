/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How an answer of the JavaScript and the Rust's are held equal, in the gates of the core. */

import assert from 'node:assert/strict';

/** What one of the two keeps beside what a shader is, and no renderer reads. */
const OWN = new Set(['source', 'own', 'atomicOps', 'bytes']);

/** Whether a fact says nothing, and may as well not be there. @param {string} key
 * @param {any} value */
const silent = (key, value)=>OWN.has(key) || (key === 'rasterizerSamples' && value === false)
    || (/^(unboundInterfaces|interpolation)$/.test(key) && Object.keys(value).length === 0);
/**
 * An answer as the two are held: a thing said twice of one shader is said once, as an operand read
 * twice is asked twice in JavaScript.
 *
 * @param {any} answer
 */
const held = answer=>JSON.parse(JSON.stringify(answer, (key, value)=>(silent(key, value)
    ? undefined : key === 'unsupported' ? [...new Set(value)]
        : key === 'refused' && value ? [...new Set(value.split(/; |: /))] : value)));

/** Both answers, held equal. @param {string} what @param {any} js @param {any} core */
export function same(what, js, core){
    assert.deepEqual(held(core), held(js), what);
}
