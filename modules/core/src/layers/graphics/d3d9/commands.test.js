/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, commandSlot, runCommands } from './commands.js';

/** Words a signed or a small number would lose: the 32nd bit, the 31st, a NaN's bits. */
const EDGES = [0, 1, 0x3fffffff, 0x40000000, 0x7fffffff, 0x80000000, 0x80000001, 0xff102030,
    0xffffffff, 0x7fa00001, 0xffc12345];

/** The bits of what a call was handed: a number as it is, a vector by its words. */
const bitsOf = (/** @type {any} */ given)=>(ArrayBuffer.isView(given)
    ? [given.constructor.name, ...new Uint32Array(given.buffer, given.byteOffset,
        given.byteLength / 4)] : given);

/**
 * @param {string} name @param {number[]} words  the record's, its slot and length put before
 * @returns {any[][]} what the device was called with
 */
function played(name, words){
    /** @type {any[][]} */
    const calls = [];
    const record = Uint32Array.of(commandSlot(name), 8 + words.length * 4, ...words);
    const made = runCommands({ [name]: (/** @type {any[]} */ ...given)=>{
        calls.push(given.map(bitsOf));
        return 0;
    } }, new Uint8Array(record.buffer), [], refused=>assert.fail(`${refused} refused`));
    assert.equal(made, 1);
    return calls;
}

test('a call of numbers alone is given its record\'s dwords, unsigned', ()=>{
    for (const name of ['SetRenderState', 'SetTextureStageState', 'SetSamplerState'])
    {
        const { args } = COMMANDS[name];
        for (let from = 0; from < EDGES.length; from++)
        {
            const words = Array.from({ length: args }, (_, k)=>EDGES[(from + k) % EDGES.length]);
            assert.deepEqual(played(name, words), [words], name);
        }
    }
});

test('an indexed draw takes its base vertex signed, the rest unsigned', ()=>{
    assert.deepEqual(played('DrawIndexedPrimitive',
        [4, 0xfffffff0, 0x80000000, 0xffffffff, 0x90000000, 2]),
    [[4, -16, 0x80000000, 0xffffffff, 0x90000000, 2]]);
});

test('constants and a matrix come bit for bit, the pointer they were copied from left out', ()=>{
    const POINTER = 0xdeadbeef;
    const kinds = /** @type {const} */ ([['F', 4, 'Float32Array'], ['I', 4, 'Int32Array'],
        ['B', 1, 'Uint32Array']]);
    for (const stage of ['Vertex', 'Pixel'])
    {
        for (const [kind, width, view] of kinds)
        {
            const values = EDGES.slice(0, 2 * width);
            assert.deepEqual(played(`Set${stage}ShaderConstant${kind}`, [3, POINTER, 2, ...values]),
                [[3, [view, ...values], 2]], `${stage} ${kind}`);
        }
    }
    const matrix = Array.from({ length: 16 }, (_, k)=>EDGES[k % EDGES.length]);
    assert.deepEqual(played('SetTransform', [0x80000100, POINTER, ...matrix]),
        [[0x80000100, ['Float32Array', ...matrix]]]);
});

test('a record that says more constants than there are is the device\'s to refuse', ()=>{
    /** @type {number[]} */
    const given = [];
    const words = [0, 0, 0xffffffff, 1, 2, 3, 4];
    const record = Uint32Array.of(commandSlot('SetVertexShaderConstantF'), 8 + words.length * 4,
        ...words);
    /** @param {number} _start @param {Float32Array} values @param {number} count */
    const set = (_start, values, count)=>{
        given.push(values.length, count);
        return 0;
    };
    runCommands({ SetVertexShaderConstantF: set }, new Uint8Array(record.buffer), [],
        ()=>assert.fail());
    assert.deepEqual(given, [1024, 0xffffffff]);
});
