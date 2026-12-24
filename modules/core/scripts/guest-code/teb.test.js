/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `teb()`, the calling thread's block: FS:[0x18] in the i386, GS:[0x30] in
 * the x86-64 and the running thread's block in the JavaScript, the three
 * held to one answer for one thread after another through the same code; and
 * refused where its low half alone would be taken.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GuestCodeError, compileModule } from './compile.mjs';
import { DATA, equivalence, random } from './equivalence.mjs';

const SAMPLE = `
/**
 * A field of the thread's block at each width's place, kept in a variable across a store.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} value
 * @returns {u32}
 */
export function swapField({ teb, u32, setU32, pointerBytes }, value){
    const block = teb();
    const at = pointerBytes === 8 ? 0x68 : 0x34;
    const held = u32(block + at);
    setU32(block + at, value);
    return held;
}

/**
 * The block itself, and a field read with no variable between.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} out
 * @returns {ptr}
 */
export function whose({ teb, u32, setU32, setPtr, pointerBytes }, out){
    setPtr(out, teb());
    setU32(out + 8, u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24)));
    return teb();
}

/**
 * Handed over with the block read and nothing written.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} a @param {u32} b
 * @returns {u32}
 */
export function mine({ teb, u32, host, pointerBytes }, a, b){
    if (u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24)) !== a)
    {
        return host();
    }
    return b;
}
`;

/** @param {string} text @param {32 | 64} bits */
const compiled = (text, bits)=>Object.fromEntries(compileModule(text, { bits,
    file: 'sample.js', values: {} }).map(fn=>[fn.name, fn]));

test('teb() is the calling thread\'s block at both widths, whichever thread calls', async()=>{
    const sources = await import(`data:text/javascript,${encodeURIComponent(SAMPLE)}`);
    const { same } = equivalence(/** @type {any} */ (compiled(SAMPLE, 32)), sources, undefined,
        /** @type {any} */ (compiled(SAMPLE, 64)));
    const next = random(11);
    for (let round = 0; round < 60; round++)
    {
        // Three threads' blocks: the same code answers for each in turn.
        const teb = DATA + 0x1000 * (1 + next() % 3);
        const id = next();
        const block = new Uint8Array(0x100);
        const view = new DataView(block.buffer);
        for (let at = 0; at < 0x100; at += 4)
        {
            view.setUint32(at, next(), true);
        }
        view.setUint32(0x24, id, true);
        view.setUint32(0x48, id, true);
        const memory = /** @type {[number, Uint8Array][]} */ ([[teb, block]]);
        same('swapField', { stack: [next()], memory, teb });
        assert.equal(same('whose', { stack: [DATA + 0x40], memory, teb }).eax, teb);
        same('mine', { stack: [next() % 2 === 0 ? id : next(), next()], memory, teb },
            { host: (_, args)=>args[1] ^ 0x5eed });
    }
});

test('teb() is refused where it is taken as an integer, or given an argument', ()=>{
    const whole = /teb\(\) loads a pointer/;
    for (const [body, why] of /** @type {const} */ ([['return teb() >>> 0;', whole],
        ['return u32(0) + teb() >>> 0;', whole], ['return u32(teb(1));', /argument/]]))
    {
        const text = `
/**
 * @guestCode stdcall
 * @param {Guest} guest
 * @returns {u32}
 */
export function wrong({ teb, u32 }){ ${body} }
`;
        assert.throws(()=>compileModule(text, { bits: 64, file: 'wrong.js', values: {} }),
            e=>e instanceof GuestCodeError && why.test(e.message), body);
    }
});
