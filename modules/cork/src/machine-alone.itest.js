/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `createMachine` as someone who installed the package calls it: in a process of its own, where no
 * test's workspace was placed. The README's example threw there, at its first translation.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const INDEX = JSON.stringify(new URL('./index.js', import.meta.url).href);

/** @param {string} body  over `createMachine`, answering what to print */
async function answerOf(body){
    const { stdout } = await run(process.execPath, ['--expose-gc', '--input-type=module', '-e',
        `import { createMachine } from ${INDEX};
        const answer = await (async()=>{ ${body} })();
        console.log(JSON.stringify(answer));`]);
    return JSON.parse(stdout);
}

/** mov ecx, 100000; L: add eax, ecx; dec ecx; jnz L; hlt, run on `m` */
const LOOP = `m.load(0x1000, [0xb9, 0xa0, 0x86, 1, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4]);
    m.setReg('eip', 0x1000);
    const stop = await m.run();`;

test('a machine with no run placed translates, in one opened for it', async()=>{
    const { reason, translated, eax } = await answerOf(`
        const m = await createMachine({ ramSize: 1 << 20 }); ${LOOP}
        const eax = m.reg('eax');
        await m.dispose();
        return { ...stop, eax };`);
    assert.equal(reason, 'halt');
    assert.equal(eax, 5000050000 % 2 ** 32);
    assert.ok(translated > 100_000, `${translated} translated`);
});

test('a machine disposed of holds none of its memory', async()=>{
    const alive = await answerOf(`
        const memories = [];
        for (let k = 0; k < 8; k++)
        {
            const m = await createMachine({ ramSize: 1 << 20 }); ${LOOP}
            memories.push(new WeakRef(m.memory));
            await m.dispose();
        }
        for (let k = 0; k < 20; k++)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
            gc();
        }
        return memories.filter(memory=>memory.deref() !== undefined).length;`);
    // The engine may keep the last one made in a frame it has not left.
    assert.ok(alive <= 1, `${alive} of 8 memories alive`);
});
