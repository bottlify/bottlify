/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Alone in its file: where it fails, no finalizer runs in the process again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { machine, piece, translateUntil } from '../testing/seeded-pieces.js';
import { createWeakInstances } from './weak-instances.js';

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');
const turn = ()=>new Promise(resolve=>setImmediate(resolve));

/** Whether a finalizer of this process still runs. */
async function finalizersRun(){
    const seen = { ran: 0 };
    const registry = new FinalizationRegistry(()=>seen.ran++);
    for (let look = 0; look < 40 && seen.ran === 0; look++)
    {
        (()=>registry.register({}, 0))();
        await turn();
        collect();
        for (let wait = 0; wait < 50 && seen.ran === 0; wait++)
        {
            await turn();
        }
    }
    return seen.ran > 0;
}

test('weak instances dropped once theirs are dead leave the thread\'s finalizers running',
    async()=>{
        /** @type {ReturnType<typeof createWeakInstances> | null} */
        let held = createWeakInstances();
        (()=>held.set('key', {}))();
        await turn();
        // Found dead by one collection; the next, before any turn, takes what held it.
        collect();
        held = null;
        collect();
        assert.ok(await finalizersRun());
    });

test('a runtime dropped once a module of its is dead leaves the thread\'s finalizers running',
    async()=>{
        /** @type {ReturnType<typeof machine> | null} */
        let m = machine({ dispatch: false });
        m.write(0x2000, piece(3, 50, 3).code);
        m.runtime.noteHot(0x2000, 0, 2);
        await translateUntil(m, ()=>/** @type {any} */ (m).runtime.entryOf(0x2000) >= 0);
        m.runtime.invalidatePage(2);
        await m.runtime.flush();
        await turn();
        collect();
        m = null;
        collect();
        assert.ok(await finalizersRun());
    });

test('a runtime dropped is collected with its memory: the thread\'s registry holds none',
    async()=>{
        /** @type {WeakRef<object>[]} */
        const dropped = [];
        for (let made = 0; made < 4; made++)
        {
            await (async()=>{
                const m = machine({ dispatch: false });
                m.write(0x2000, piece(3, 50, 3).code);
                m.runtime.noteHot(0x2000, 0, 2);
                await translateUntil(m, ()=>m.runtime.entryOf(0x2000) >= 0);
                await m.runtime.flush();
                dropped.push(new WeakRef(m.memory), new WeakRef(m.runtime));
            })();
        }
        for (let look = 0; look < 20 && dropped.some(ref=>ref.deref()); look++)
        {
            await turn();
            collect();
        }
        assert.equal(dropped.filter(ref=>ref.deref()).length, 0);
    });
