/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No call of a program's walks a list, a Set or a Map of the engine's by its iterator: that is an
 * object on the thread every program waits for, and code not yet optimised, a load's, makes them
 * all (`system/walked.js`). A handler's own arguments, `handler: ([a, b])=>`, are taken by one
 * too and are let be: that is how a call is written, and no loop.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.js';
import { fileRoundsProgram } from '../../../tools/fixtures/file-rounds-program.mjs';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

/** Whether a line of a stack is where a handler takes its arguments. @param {string} at */
const takesArguments = at=>{
    const [, path, line] = /(file:.*\.js):(\d+):\d+/.exec(at) ?? [];
    return path !== undefined && /handler: (async)?\(\[/.test(
        readFileSync(new URL(path), 'utf8').split('\n')[Number(line) - 1]);
};

/**
 * The line of ours that had an iterator made, in the stack of the one that makes it: the nearest
 * file, over a builtin that walks for it (`Array.from`, `Promise.all`). None where no file is:
 * Node walks for itself, as `setImmediate` does the arguments it hands on. An `async` line is
 * who waits, and asked for nothing.
 *
 * @param {string} [stack]
 */
const placeIn = (stack = '')=>stack.split('\n').slice(2).map(line=>line.trim())
    .find(line=>line.includes('file:') && !line.startsWith('at async '));

/**
 * Counts the iterators made of every Array, Set and Map until `stop`, by the line that asked.
 */
function counting(){
    /** @type {Map<string, number>} */
    const places = new Map();
    /** @type {(() => void)[]} */
    const back = [];
    const seen = places.get.bind(places);
    for (const [proto, names] of /** @type {[any, string[]][]} */ ([
        [Set.prototype, ['values', 'entries']], [Map.prototype, ['values', 'entries', 'keys']],
        [Array.prototype, ['values', 'entries', 'keys']]]))
    {
        const walked = proto[Symbol.iterator];
        for (const name of names)
        {
            const real = proto[name];
            /** @this {any} */
            const counted = function(){
                const at = placeIn(new Error().stack);
                at !== undefined && places.set(at, (seen(at) ?? 0) + 1);
                return real.call(this);
            };
            proto[name] = counted;
            if (walked === real)
            {
                proto[Symbol.iterator] = counted;
                back.push(()=>{
                    proto[Symbol.iterator] = real;
                });
            }
            back.push(()=>{
                proto[name] = real;
            });
        }
    }
    return { stop(){
        back.forEach(each=>each());
        return places;
    } };
}

test('an iterator is counted where a line of ours has it made, and one of Node\'s own nowhere',
    async()=>{
        const list = [1, 2], set = new Set(list);
        const count = counting();
        Array.from(set);
        await Promise.all(list);
        await new Promise(resolve=>setImmediate(resolve, 'handed on'));
        const lines = [...count.stop().keys()].map(at=>{
            const [, path, line] = /(file:.*\.js):(\d+):\d+/.exec(at) ?? [];
            assert.equal(path, import.meta.url);
            return readFileSync(new URL(path), 'utf8').split('\n')[Number(line) - 1].trim();
        });
        assert.deepEqual(lines, ['Array.from(set);', 'await Promise.all(list);']);
    });

for (const [name, program, options] of /** @type {[string, () => Uint8Array, any][]} */ ([
    ['files read and written', ()=>fileRoundsProgram(), {}],
    ['two threads on executors', ()=>threadsProgram({ rounds: 0x7fffffff }),
        { cpu: { cores: 3 } }]]))
{
    test(`${name}: a call makes no iterator`, { timeout: 120_000 }, async()=>{
        const app = await createApp({ executable: program(), exitNotice: false, ...options });
        try
        {
            const calls = async()=>/** @type {any[]} */ (await app.debug.tables())
                .find(table=>table.name === 'bridge').metrics.calls;
            // Endless: its end is the dispose below.
            app.run().catch(()=>{});
            while (await calls() < 2000)
            {
                await sleep(20);
            }
            const from = await calls();
            const count = counting();
            await sleep(1000);
            // Before the report is asked for again, which walks what it counts.
            const places = count.stop();
            const made = await calls() - from;
            assert.ok(made > 500, `${made} calls`);
            // What a sweep walks now and then is no call's: a line met at one call in fifty.
            assert.deepEqual([...places].filter(([at, times])=>
                times * 50 > made && !takesArguments(at)), []);
        }
        finally
        {
            await app.dispose();
        }
    });
}
