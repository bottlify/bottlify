/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The objects a ring's records name, put in by number where the records lie: the core's walk
 * against the command set's (`commandObjects`), which finds them on the other side of the ring.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { diceOf } from './random-shaders.fixture.js';

const MODULE = new WebAssembly.Module(readFileSync(new URL('./drawing.wasm', import.meta.url)));
const nothing = Object.fromEntries(WebAssembly.Module.imports(MODULE).map(({ name })=>
    [name, ()=>0]));
const core = /** @type {any} */ (new WebAssembly.Instance(MODULE, { gpu: nothing, host: nothing })
    .exports);
/** Every slot the command set has a call of, by its name. @type {[number, string][]} */
const SLOTS = Array.from({ length: 128 }, (_, slot)=>/** @type {[number, string]} */ (
    [slot, D3D10_COMMANDS.commandName(slot)])).filter(([slot, name])=>name !== `${slot}`);
/** The argument that says how many objects follow a call's own. @param {string} name */
const countAt = name=>(name === 'OMSetRenderTargets' ? 0
    : /^(..Set(Const|ShaderR|Sampl)|IASetVertexB)/.test(name) ? 1 : -1);
/** What no count and no number of an object is. */
const TOKEN = 0x10000;

test('each object of random records is given by its number, and nothing else is written', ()=>{
    const met = new Set(), tally = new Uint32Array(128);
    for (let seed = 1; seed <= 400; seed++)
    {
        const dice = diceOf(seed);
        /** @type {number[]} */
        const words = [];
        let token = TOKEN;
        for (let records = dice.roll(12); records > 0; records--)
        {
            const [slot, name] = dice.pick(SLOTS), count = dice.roll(6);
            const args = Array.from({ length: 6 + count * 3 + dice.roll(4) }, ()=>token++);
            countAt(name) >= 0 && (args[countAt(name)] = count);
            words.push(slot, (args.length + 2) * 4, ...args);
            met.add(slot);
        }
        // What ends a run: a call there is none of, or a record of no length.
        dice.once(5) && words.push(...dice.pick([[127, 16], [9, 0]]), token++, token++);
        const run = Uint32Array.from(words);
        /** @type {Map<number, number>} */
        const numbers = new Map();
        let calls = 0;
        const objects = D3D10_COMMANDS.commandObjects(new Uint8Array(run.buffer), pointer=>{
            const number = dice.roll(4) === 0 ? 0 : 1 + dice.roll(900);
            numbers.set(pointer, number);
            return number;
        }, slot=>{
            calls++;
            tally[slot]++;
        });
        const at = core.room(run.length + objects.length) >>> 2;
        new Uint32Array(core.memory.buffer).set([...run, ...objects], at);
        assert.equal(core.name_objects(run.length, objects.length), calls, `seed ${seed}`);
        assert.deepEqual([...new Uint32Array(core.memory.buffer, at * 4, run.length)],
            [...run].map(word=>numbers.get(word) ?? word), `seed ${seed}`);
    }
    assert.equal(met.size, SLOTS.length, 'every call was among them');
    SLOTS.forEach(([slot, name])=>assert.equal(core.calls_of(slot), tally[slot], name));
});
