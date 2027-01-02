/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The system's own OpenGL as a reference nobody here wrote: Mesa's software driver, run as it is,
 * its code neither read nor kept in this repository. Calls are those of
 * `gates/gl-depth-draw.mjs`, so one script of them runs over both.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { GL_SIGNATURES } from '../../modules/core/src/layers/graphics/opengl/registry.js';

/**
 * @typedef {{ call(name: string, ...args: any[]): Promise<any>, answer(): Uint8Array,
 *     named: string, end(): void }} SystemGl  `named`: the driver and its version
 */

/** @returns {Promise<SystemGl | null>}  null where the system has none: then nothing is measured */
export async function systemGl(){
    const child = spawn('python3', [fileURLToPath(new URL('./system-gl.py', import.meta.url))],
        { stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', ()=>{});
    child.stdin.on('error', ()=>{});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async()=>{
        const { value, done } = await lines.next();
        return done ? null : JSON.parse(value);
    };
    if (await next() !== 'ready')
    {
        child.kill();
        return null;
    }
    let answered = new Uint8Array(0);
    /** @param {string} name @param {...any} args */
    const call = async(name, ...args)=>{
        const given = args.map(one=>(one?.bytes ? { bytes: [...one.bytes] }
            : one?.pointers ? { pointers: one.pointers.map((/** @type {any} */ of)=>[...of]) }
                : one));
        child.stdin.write(`${JSON.stringify([name, GL_SIGNATURES[name], given])}\n`);
        const said = await next();
        if (said === null || said.error)
        {
            throw new Error(`the system's ${name}: ${said?.error ?? 'its process ended'}`);
        }
        said[1].length > 0 && (answered = Uint8Array.from(said[1]));
        return said[0];
    };
    return { call, answer: ()=>answered, end: ()=>void child.kill(),
        named: `${await call('glGetString', 0x1f01)}, ${await call('glGetString', 0x1f02)}` };
}
