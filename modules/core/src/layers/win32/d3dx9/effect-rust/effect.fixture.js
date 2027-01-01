/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { FX_2_0 } from '../effect-binary.js';
import { PC, PT } from '../effect-model.js';

/** @param {number} x */
export const bits = x=>new Uint32Array(Float32Array.of(x).buffer)[0];

/** @param {string} text */
function ascii(text){
    const bytes = new Uint8Array((text.length + 4) & ~3);
    bytes.set(Array.from(text, c=>c.charCodeAt(0)));
    return [...new Uint32Array(bytes.buffer)];
}

/** @param {number} tag @param {number[]} words */
function comment(tag, words){
    return [(words.length + 1) * 65536 + 0xfffe, tag, ...words];
}

/** @param {string} name @param {number} index @param {number} cols */
function ctab(name, index, cols){
    const cls = cols === 1 ? PC.SCALAR : PC.VECTOR;
    return comment(0x42415443, [28, 0, 0xfffe0200, 1, 28, 0, 0,
        64, index * 65536 + 2, 1, 48, 0, cls + PT.FLOAT * 65536, 1 + cols * 65536,
        1, 0, ...ascii(name)]);
}

/** @param {number[]} code @param {number[]} literals @param {number} [instructions] */
export function expression(code, literals, instructions = 1){
    const values = [...new Uint32Array(Float64Array.from(literals).buffer)];
    return [0x46580201, ...ctab('gain', 1, 1),
        ...comment(0x54494c43, [literals.length, ...values]),
        ...comment(0x434c5846, [instructions, ...code])];
}

/** @param {number} seed */
export function fixture(seed){
    /** @type {number[]} */
    const words = [0];
    /** @param {...number} data */
    function put(...data){
        const off = words.length * 4;
        words.push(...data);
        return off;
    }
    /** @param {string} text */
    const name = text=>put(text.length + 1, ...ascii(text));
    const tint = put(PT.FLOAT, PC.VECTOR, name('tint'), name('DIFFUSE'), 0, 4, 1);
    const gain = put(PT.FLOAT, PC.SCALAR, name('gain'), 0, 0, 1, 1);
    const integer = put(PT.INT, PC.SCALAR, name('mode'), 0, 0, 1, 1);
    const flag = put(PT.BOOL, PC.SCALAR, name('flag'), 0, 0, 1, 1);
    const matrix = put(PT.FLOAT, PC.MATRIX_ROWS, name('mat'), 0, 2, 2, 3);
    const object = put(PT.TEXTURE, PC.OBJECT, name('tex'), 0, 0);
    const note = put(PT.STRING, PC.OBJECT, name('Name'), 0, 0);
    const sampler = put(PT.SAMPLER2D, PC.OBJECT, name('s'), 0, 0);
    const shader = put(PT.VERTEXSHADER, PC.OBJECT, 0, 0, 0);
    const groups = put(PT.VOID, PC.STRUCT, name('groups'), 0, 2, 3,
        PT.INT, PC.SCALAR, name('key'), 0, 0, 1, 1,
        PT.TEXTURE, PC.OBJECT, name('image'), 0, 0,
        PT.STRING, PC.OBJECT, name('label'), 0, 0);
    const vectors = put(PT.FLOAT, PC.VECTOR, name('uv'), 0, 3, 2, 1);
    const zero = put(0);
    const one = put(1);
    const two = put(2);
    const gainInit = put(bits(seed / 8));
    const tintInit = put(bits(0.5), 0, bits(0.25), bits(1));
    const matrices = put(...Array.from({ length: 12 }, (_, i)=>bits(i + seed)));
    const samplerInit = put(2, 164, 0, object, two, 170, 0, integer, two);
    const groupInit = put(101, 2, 1, 202, 2, 1);
    const main = name('Main');
    const pass = name('First');
    const other = name('Other');
    const start = put(10, 2, 0, 8);
    put(tint, tintInit, 1, 1, note, one);
    put(gain, gainInit, 1, 0, integer, two, 0, 0, flag, one, 0, 0);
    put(matrix, matrices, 0, 0, object, two, 0, 0, sampler, samplerInit, 0, 0);
    put(groups, groupInit, 1, 0, vectors, matrices, 0, 0, note, one, 0, 0);
    put(main, 1, 2, note, one, pass, 1, 11, note, one);
    put(0, 0, integer, one, 16, 0, tint, tintInit, 18, 0, gain, gainInit);
    put(8, 0, integer, zero, 178, 3, sampler, zero, 146, 0, shader, two);
    put(133, 2, tint, tintInit, 138, 0, gain, gainInit, 131, 0, gain, gainInit);
    put(156, 7, tint, tintInit, 145, 2, flag, one);

    // Every file opcode in order, including both shader slots and all constant aliases.
    put(other, 0, 179);
    for (let op = 0; op < 179; op++)
    {
        put(op, op % 3, integer, two);
    }
    put(other, 0, 1, pass, 0, 0);
    const fx = expression([0x20500001, 2, 0, 2, 4, 0, 1, 0, 0, 4, 0], [seed + 2]);
    const pres = expression([0x20400001, 2, 0, 2, 4, 0, 1, 0, 0, 4, 8], [1.5]);
    const vs = [0xfffe0200, ...ctab('tint', 5, 4), ...comment(0x53455250, pres), 0xffff];
    put(1, 11, 1, 5, ...ascii('test'));
    const target = put(0xffffffff, 6, 0xffffffff, 0, 1, 4, ...ascii('tex'));
    const sources = ['tint', 'gain', fx, 's', vs, 'tint', 'gain', 'gain', 'tint', 'flag'];
    sources.forEach((source, i)=>{
        const named = typeof source === 'string';
        const data = named ? ascii(source) : source;
        put(0, 0, 0xffffffff, i + 1, +named, named ? source.length + 1 : data.length * 4,
            ...data);
    });
    const data = new Uint8Array(Uint32Array.of(FX_2_0, start, ...words).buffer);
    return { data, vs, target: target + 8, groups: groups + 8, fx };
}
