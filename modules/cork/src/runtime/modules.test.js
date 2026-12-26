/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A runtime's region modules are linked with one imports object, not one made for each. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';

const MODULES = 4;

test('every region module of a runtime is given the same imports', async t=>{
    /** @type {Set<unknown>} */
    const given = new Set();
    let linked = 0;
    t.mock.property(WebAssembly, 'Instance', new Proxy(WebAssembly.Instance, {
        construct(target, args){
            // A region's: the helpers' own module is given the memory alone.
            if (args[1]?.env?.rdtsc !== undefined)
            {
                linked++;
                given.add(args[1]);
            }
            return Reflect.construct(target, args);
        },
    }));
    const m = await createMachine({ ramSize: 4 << 20, config: { worker: false } });
    try
    {
        for (let n = 0; n < MODULES; n++)
        {
            const at = 0x1000 * (n + 1);
            m.load(at, [0x40, 0xf4]); // inc eax; hlt
            m.setReg('eip', at);
            await m.run({ maxInstructions: 10 });
            m.runtime.noteHot(at, 0);
            await m.runtime.translatePending();
        }
        assert.equal(linked, MODULES);
        assert.equal(given.size, 1);
    }
    finally
    {
        await m.dispose();
    }
});
