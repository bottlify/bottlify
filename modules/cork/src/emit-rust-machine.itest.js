/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The package's own machine (`createMachine`) translated by the Rust: it leaves the JavaScript
 * nothing, forms by itself where it is alone, and the program ends the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from './machine.js';

const DATA = 0x80000;
const TURNS = 20_000;
const LOOPS = 40;

/** mov ecx, n; L: add eax, [ebx]; mov [ebx + 4], eax; dec ecx; jnz L; hlt */
const LOOP = [0xb9, TURNS & 0xff, TURNS >> 8, 0, 0, 0x03, 0x03, 0x89, 0x43, 0x04, 0x49, 0x75, 0xf8,
    0xf4];

/** The same loop at one place after another, till a translator has come and taken `some`.
 * @param {boolean | 'counted' | 'alone'} emitRust */
async function run(emitRust){
    const m = await createMachine({ ramSize: 1 << 20,
        config: { worker: true, translators: 1, emitRust } });
    m.load(DATA, [3, 0, 0, 0]);
    const ends = [];
    for (let k = 1; k <= LOOPS; k++)
    {
        const at = 0x1000 * k;
        m.load(at, LOOP);
        m.setReg('ebx', DATA);
        m.setReg('eax', k);
        m.setReg('eip', at);
        const { reason } = await m.run();
        ends.push([reason, m.reg('eax'), m.reg('ecx'), ...m.read(DATA + 4, 4)]);
        await new Promise(resolve=>setTimeout(resolve, 25));
    }
    const { emitters, refused } = /** @type {any} */ (m.diagnostics());
    await m.dispose();
    return { ends, emitters, refused };
}

test('the package\'s machine is translated by the Rust, to the same end', async()=>{
    const script = await run('counted');
    assert.ok(script.emitters.left.regions > 0, 'the JavaScript, in its place');
    for (const emitRust of /** @type {const} */ ([true, 'alone']))
    {
        const rust = await run(emitRust);
        assert.deepEqual(rust.ends, script.ends);
        assert.ok(rust.emitters.taken.regions > 0, 'the Rust emitted');
        assert.ok(rust.emitters.formed.regions > 0, 'and formed');
        assert.equal(rust.emitters.left.regions, 0, JSON.stringify(rust.emitters.why));
        assert.deepEqual(rust.refused, {});
    }
    assert.equal(script.ends[0][1], 1 + 3 * TURNS);
});
