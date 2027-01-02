/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a compiled expression is made of, by hand. */

/** A comment token and its body, the tag first. @param {number} tag @param {number[]} body */
export const comment = (tag, body)=>[((body.length + 1) << 16 | 0xfffe) >>> 0, tag, ...body];

/**
 * A constant table of float4 constants, each a vector of four at its register.
 *
 * @param {[string, number][]} constants  name, register
 */
export function ctab(constants){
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
export const doubles = values=>Array.from(new Uint32Array(Float64Array.from(values).buffer));

/** An operand: no index, then the table and the component offset. */
export const reg = (/** @type {number} */ table, /** @type {number} */ offset)=>[0, table, offset];
