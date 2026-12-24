/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code a 64-bit process runs from outside its image, through `createApp`
 * (`test/fixtures/src/jit64.c`): a loop in the image, the same bytes copied
 * into pages the program asked for as executable, the heap's own routines and
 * the C runtime's `strlen` - each with the image placed low, where one code
 * block holds everything, and with its relocations stripped, at 0x140000000
 * in the process's space, where the image's block and the one below 4 GiB are each
 * translated by a runtime of their own (cork-host's `twoBlockRuntime`), the
 * calls between them far exits. The answers are the same and so is the count
 * of instructions retired, wherever the code lay; in the space the code
 * below 4 GiB is translated, not left to the interpreter tier. With several cores allowed too:
 * that process then runs on one executor, and one placed low keeps those it was allowed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** @param {Uint8Array} bytes  the fixture as a game ships: no relocations, past 4 GiB */
function stripRelocations(bytes){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const pe = view.getUint32(0x3c, true);
    const optional = pe + 24;
    assert.ok(view.getBigUint64(optional + 24, true) >= 2n ** 32n, 'linked past 4 GiB');
    view.setUint16(pe + 22, view.getUint16(pe + 22, true) | 1, true);
    view.setBigUint64(optional + 112 + 5 * 8, 0n, true);
    view.setUint16(optional + 70, view.getUint16(optional + 70, true) & ~0x40, true);
    return bytes;
}

/**
 * @param {string} how  the fixture's letter
 * @param {boolean} wide
 * @param {number} [cores]
 */
async function run(how, wide, cores = 1){
    const bytes = new Uint8Array(await readFile(
        new URL('../test/fixtures/jit64.exe', import.meta.url)));
    const app = await createApp({ executable: wide ? stripRelocations(bytes) : bytes,
        commandLine: `"C:\\jit64.exe" ${how}`, cpu: { cores } });
    try
    {
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 250000 });
        const cpu = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        return { code, lines: output.join('').split('\r\n').filter(Boolean),
            instructions: cpu?.metrics?.instructions, below: cpu?.metrics?.cork?.belowBlock,
            translated: cpu?.metrics?.cork?.retired ?? 0,
            refused: cpu?.metrics?.executorsRefused };
    }
    finally
    {
        await app.dispose();
    }
}

const WHERE = { i: 'the image', j: 'pages it made executable', h: 'the heap\'s routines',
    s: 'the C runtime' };
for (const [how, what] of Object.entries(WHERE))
{
    test(`a loop in ${what} answers the same with the image past 4 GiB as below it`,
        { timeout: 300000 }, async()=>{
            const low = await run(how, false);
            const wide = await run(how, true);
            assert.equal(low.code, 0, low.lines.join('\n'));
            assert.equal(wide.code, 0, wide.lines.join('\n'));
            const sum = (/** @type {string[]} */ lines)=>lines.find(line=>line.startsWith('sum '));
            assert.ok(sum(low.lines), low.lines.join('\n'));
            assert.equal(sum(wide.lines), sum(low.lines));
            assert.ok(low.instructions > 1e6, `${low.instructions} instructions`);
            assert.equal(wide.instructions, low.instructions);
            if (how === 'j')
            {
                // The pages lie below 4 GiB in both: outside the image's code block.
                assert.ok(wide.lines.includes('code 0'), wide.lines.join('\n'));
            }
            if (how !== 'i')
            {
                // Translated below 4 GiB, its loop's instructions retired there.
                assert.ok(wide.below?.regions > 0, JSON.stringify(wide.below?.exits));
                assert.ok(wide.below?.retired > low.instructions / 4,
                    `${wide.below?.retired} of ${low.instructions} retired below 4 GiB`);
            }
        });
}

for (const how of ['j', 'h', 's'])
{
    test(`a loop in ${WHERE[/** @type {'j' | 'h' | 's'} */ (how)]} is translated as on one core`
        + ' where two are allowed and the image lies past 4 GiB', { timeout: 300000 }, async()=>{
        const one = await run(how, true);
        const two = await run(how, true, 2);
        assert.equal(two.code, 0, two.lines.join('\n'));
        assert.deepEqual(two.lines, one.lines);
        assert.equal(two.instructions, one.instructions);
        const share = (/** @type {typeof one} */ ran)=>(ran.translated
            + (ran.below?.retired ?? 0)) / ran.instructions;
        assert.ok(share(two) > 0.99 * share(one), `${share(two)} translated, ${share(one)} on one`);
        assert.match(String(two.refused), /^2 asked, 1 run: its image lies past 4 GiB/);
        assert.equal(one.refused, null);
    });
}

test('a 64-bit program placed below 4 GiB keeps the executors it is allowed', { timeout: 300000 },
    async()=>{
        const { code, lines, refused, translated, instructions } = await run('j', false, 2);
        assert.equal(code, 0, lines.join('\n'));
        assert.equal(refused, null);
        assert.ok(translated > 0.9 * instructions, `${translated} of ${instructions}`);
    });
