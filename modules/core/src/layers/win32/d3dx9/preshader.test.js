/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PreshaderError, readPreshader } from './preshader.js';

/** A comment token and its body, the tag first. @param {number} tag @param {number[]} body */
const comment = (tag, body)=>[((body.length + 1) << 16 | 0xfffe) >>> 0, tag, ...body];

/**
 * A constant table of float4 constants, each a vector of four at its register.
 *
 * @param {[string, number][]} constants  name, register
 */
function ctab(constants){
    const header = 28;
    const infos = header;
    const typeAt = infos + constants.length * 20;
    const namesAt = typeAt + 16;
    /** @type {number[]} */
    const bytes = new Array(namesAt).fill(0);
    const put32 = (/** @type {number} */ at, /** @type {number} */ v)=>{
        for (let i = 0; i < 4; i++)
        {
            bytes[at + i] = (v >>> (i * 8)) & 0xff;
        }
    };
    const put16 = (/** @type {number} */ at, /** @type {number} */ v)=>{
        bytes[at] = v & 0xff;
        bytes[at + 1] = v >>> 8;
    };
    put32(0, header);
    put32(12, constants.length);
    put32(16, infos);
    put16(typeAt, 1); // a vector
    put16(typeAt + 2, 3); // of floats
    put16(typeAt + 4, 1);
    put16(typeAt + 6, 4);
    put16(typeAt + 8, 1);
    constants.forEach(([name, register], i)=>{
        const at = infos + i * 20;
        put32(at, bytes.length);
        bytes.push(...[...name].map(c=>c.charCodeAt(0)), 0);
        put16(at + 4, 2); // FLOAT4
        put16(at + 6, register);
        put16(at + 8, 1);
        put32(at + 12, typeAt);
    });
    while (bytes.length % 4)
    {
        bytes.push(0);
    }
    return Array.from(new Uint32Array(Uint8Array.from(bytes).buffer));
}

/** Two doubles' words. @param {number[]} values */
const doubles = values=>Array.from(new Uint32Array(Float64Array.from(values).buffer));

/** An operand: no index, then the table and the component offset. */
const reg = (/** @type {number} */ table, /** @type {number} */ offset)=>[0, table, offset];

test('an expression reads its parameters through its constant table and writes the outputs', ()=>{
    // oc0.xy = (c0.xy + c1.xy) * imm0; oc1.x = dot(c0.xyz, c1.xyz); oc1.y = c0.x >= 0 ? 7 : 9
    const code = [4,
        0x20400002, 2, ...reg(2, 0), ...reg(2, 4), ...reg(7, 0),
        0xa0500002, 2, ...reg(1, 0), ...reg(7, 0), ...reg(4, 0),
        0x50000003, 2, ...reg(2, 0), ...reg(2, 4), ...reg(4, 4),
        0x30000001, 3, ...reg(2, 0), ...reg(1, 4), ...reg(1, 8), ...reg(4, 5)];
    const words = Uint32Array.from([0x46580201,
        ...comment(0x42415443, ctab([['a', 0], ['b', 1]])),
        ...comment(0x54494c43, [12, ...doubles([0.5, 0, 0, 0, 7, 0, 0, 0, 9, 0, 0, 0])]),
        ...comment(0x434c5846, code)]);
    const program = readPreshader(words);
    assert.deepEqual(program.inputs.map(c=>c.name), ['a', 'b']);
    const out = program.run(c=>(c.name === 'a' ? [1, 2, 3, 4] : [10, 20, 30, 40]));
    assert.deepEqual(out.slice(0, 6), [5.5, 11, 0, 0, 1 * 10 + 2 * 20 + 3 * 30, 7]);
    assert.equal(program.run(c=>(c.name === 'a' ? [-1, 0, 0, 0] : [0, 0, 0, 0]))[5], 9);
    assert.equal(program.run(()=>null)[0], 0, 'a parameter the effect lacks reads as zero');
});

test('an instruction D3DX does not know is refused, not guessed', ()=>{
    const words = Uint32Array.from([0x46580201,
        ...comment(0x434c5846, [1, 0x7ff00001, 1, ...reg(2, 0), ...reg(4, 0)])]);
    assert.throws(()=>readPreshader(words), PreshaderError);
});

/** An operand found through another: the index's register, then its own. */
const through = (/** @type {number[]} */ index, /** @type {number} */ table,
    /** @type {number} */ offset)=>[1, ...index, table, offset];

test('a register found through another wraps: the literals at their end, the inputs at the next'
    + ' power of two, zero past the last', ()=>{
    // oc0.x = imm0[c0.x], oc0.y = c1[c0.x], of three literals' registers and five inputs'.
    const code = [2,
        0x10000001, 1, ...through([2, 0], 1, 0), ...reg(4, 0),
        0x10000001, 1, ...through([2, 0], 2, 4), ...reg(4, 1)];
    const program = readPreshader(Uint32Array.from([0x46580201,
        ...comment(0x42415443, ctab([['i', 0], ['a', 1], ['b', 2], ['c', 3], ['d', 4]])),
        ...comment(0x54494c43, [12, ...doubles([10, 0, 0, 0, 20, 0, 0, 0, 30, 0, 0, 0])]),
        ...comment(0x434c5846, code)]));
    const at = (/** @type {number} */ i)=>program.run(c=>(c.name === 'i' ? [i, 0, 0, 0]
        : [c.index, 0, 0, 0]));
    assert.deepEqual([0, 1, 2, 3, 4, 300].map(i=>at(i)[0]), [10, 20, 30, 10, 20, 10]);
    // The offset is unsigned: 2^32 - 4 components is not a whole number of three registers.
    assert.equal(at(-1)[0], 10);
    // Register 8 of the inputs is register 0 again, which holds the index.
    assert.deepEqual([0, 3, 4, 6, 7, 8].map(i=>at(i)[1]), [1, 4, 0, 0, 7, 1]);
    assert.equal(at(-1)[1], -1);
});

test('what an expression works out on the way is held whole, and only its answer rounded', ()=>{
    // r0.x = c0.x + imm0.x, oc0.x = r0.x + c1.x: one and minus one leave the small literal.
    const code = [2, 0x20400001, 2, ...reg(2, 0), ...reg(1, 0), ...reg(7, 0),
        0x20400001, 2, ...reg(7, 0), ...reg(2, 4), ...reg(4, 0)];
    const program = readPreshader(Uint32Array.from([0x46580201,
        ...comment(0x42415443, ctab([['a', 0], ['b', 1]])),
        ...comment(0x54494c43, [4, ...doubles([1e-12, 0, 0, 0])]),
        ...comment(0x434c5846, code)]));
    const [x] = program.run(c=>(c.name === 'a' ? [1, 0, 0, 0] : [-1, 0, 0, 0]));
    assert.ok(Math.abs(x - 1e-12) < 1e-15, `${x}`);
});

test('an array of structures is read a member at a time, as far as its registers reach', ()=>{
    // struct { float a; float4 b; } s[2], given three registers: s[1].b is past them.
    const float = [0 | 3 << 16, 1 | 1 << 16, 1, 0];
    const vector = [1 | 3 << 16, 1 | 4 << 16, 1, 0];
    const text = (/** @type {string} */ c)=>c.charCodeAt(0);
    const table = [28, 0, 0, 1, 28, 0, 0,
        112, 2 | 1 << 16, 3, 48, 0, // the constant: s, in registers 1 to 3
        5, 1 | 5 << 16, 2 | 2 << 16, 64, // its type: a structure, two of them, two members
        116, 80, 120, 96, ...float, ...vector, text('s'), text('a'), text('b')];
    const program = readPreshader(Uint32Array.from([0x46580201, ...comment(0x42415443, table),
        ...comment(0x434c5846, [1, 0x10000001, 1, ...reg(2, 12), ...reg(4, 0)])]));
    assert.deepEqual(program.inputs.map(c=>[c.name, c.index, c.count, c.path]), [
        ['s', 1, 1, [{ element: 0, member: 'a' }]], ['s', 2, 1, [{ element: 0, member: 'b' }]],
        ['s', 3, 1, [{ element: 1, member: 'a' }]]]);
    assert.equal(program.run(c=>(c.path?.[0].element === 1 ? [7] : [1, 2, 3, 4]))[0], 7);
});
