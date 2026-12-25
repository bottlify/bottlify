/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs on Bun for `jsc-bytes.mjs`: the functions a module exports, each called until it is
 * compiled, then so many times between two whole collections, marked in the engine's own log.
 *
 *     BUN_JSC_logGC=1 bun tools/run/jsc-bytes-run.mjs MODULE CALLS
 */

// @ts-expect-error  Bun's own
import { fullGC } from 'bun:jsc';

const [module, count] = process.argv.slice(2);
const calls = Number(count);
const held = { last: /** @type {any} */ (null) };
/** What a call that makes one object leaves, and one that makes none. */
const CONTROLS = {
    'control: an object kept': ()=>{
        held.last = { a: 1, b: 2 };
    },
    'control: nothing': ()=>{
        held.last = null;
    },
};
/** @param {(turn: number) => unknown} work */
const turns = work=>{
    for (let turn = 0; turn < calls; turn++)
    {
        work(turn);
    }
};
const given = await import(module);
for (const [name, work] of Object.entries({ ...CONTROLS, ...given }))
{
    if (typeof work !== 'function')
    {
        continue;
    }
    turns(work);
    turns(work);
    fullGC();
    console.error(`FROM ${name}`);
    turns(work);
    fullGC();
    console.error('UNTIL');
}
