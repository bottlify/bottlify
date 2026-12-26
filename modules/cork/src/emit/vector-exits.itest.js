/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The vector and the MMX registers on a way out written before the code that writes them: a `ret`
 * inside a loop, its callee formed in, that leaves for an address outside, and a write to the
 * host's port in one. Each beside the interpreter: what the code after it reads is what the loop
 * wrote last.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { CLASSES, CODE, DATA, PORT, TURNS, portProgram, program }
    from '../testing/vector-exits.fixture.js';

/** @param {ReturnType<typeof program>} pieces @param {Record<string, unknown>} config */
async function sumOf(pieces, config){
    const m = await createMachine({ ramSize: 16 << 20, trapPort: PORT,
        config: { hotThreshold: 2, ...config } });
    try
    {
        pieces.forEach(({ at, code })=>m.load(at, code));
        m.setReg('esp', 0xf00000);
        m.setReg('eip', CODE);
        let [reason, retired, translated] = ['trap', 0, 0];
        while (reason === 'trap')
        {
            const stop = await m.run({ maxInstructions: 1_000_000 });
            reason = stop.reason;
            retired += stop.retired;
            translated += stop.translated;
        }
        return { reason, retired, translated,
            sum: Buffer.from(m.read(DATA, 4)).readUInt32LE(0) };
    }
    finally
    {
        m.dispose();
    }
}

for (const [name, of] of Object.entries(CLASSES))
{
    const all = TURNS * (TURNS + 1) / 2;
    /** @type {[string, ReturnType<typeof program>, number][]} */ ([
        ['a ret that leaves a loop', program(of), all],
        // The last turn's is never read.
        ['a write to the port in one', portProgram(of), all - 1],
    ]).forEach(([way, pieces, sum])=>test(`${name}: ${way} has what it wrote after`, async()=>{
        const wanted = await sumOf(pieces, { translate: false });
        assert.equal(wanted.sum, sum);
        for (const config of [{}, { formDepth: 0 }, { leafCalls: false }, { callReturn: false }])
        {
            const { translated, ...got } = await sumOf(pieces, config);
            assert.deepEqual(got, { reason: wanted.reason, retired: wanted.retired,
                sum: wanted.sum }, JSON.stringify(config));
            assert.ok(translated > wanted.retired / 2, `${translated} translated`);
        }
    }));
}
