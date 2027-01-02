/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GDI's drawing for a test that has no run: over one of the file's own, a draw lost thrown. */

import { afterEach } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { CLR_INVALID, createGdiDrawing as createOver } from './drawing.js';

const run = await createMemory({ memory: { hot: 128 << 20 } });
export { CLR_INVALID };
/** Bytes of that run, zero, for the life of the file. @param {number} length */
export function inRun(length){
    const at = run.place(length + 8, { name: 'raster' });
    return new Uint8Array(run.memory.buffer, at, length).fill(0);
}

/** @type {ReturnType<typeof createOver>[]} */
const open = [];
afterEach(()=>open.splice(0).forEach(one=>one.dispose()));
/** One done with before its test is: a test of many large surfaces has no room for all.
 * @param {ReturnType<typeof createOver>} one */
export const letGo = one=>{
    open.splice(open.indexOf(one), 1);
    one.dispose();
};
/** @param {any} [options] */
export function createGdiDrawing(options = {}){
    const made = createOver({ run,
        // What a test holds lies in its own memories, shared ones among them.
        inRun: ()=>false, ...options, divergence: (api, detail, kind)=>{
            if (kind === 'loss')
            {
                throw new Error(`${api}: ${detail}`);
            }
            options.divergence?.(api, detail, kind);
        } });
    open.push(made);
    return made;
}
