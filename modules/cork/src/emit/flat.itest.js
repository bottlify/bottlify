/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Flat addressing (`ModuleContext.flat`): while the frame table is the identity, translated
 * code reads no entry, and once a host maps a frame elsewhere and says so
 * (`framesWritten`), the flat code goes and what is formed from then on reads the table. A
 * program runs a loop over a frame flat, stops half way at a trap, has that frame mapped
 * onto other bytes, and runs the same loop again: translated and interpreted, every
 * register and byte the same. Flat code left running after the map would read the frame's
 * old bytes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapFrame } from '@bottlify/cellar';
import { createMachine } from '../machine.js';
import { ramAt } from '../testing/frames.js';
import { frameTableOf, nullFrameOf } from '../runtime/layout.js';

const CODE = 0x401000;
const STACK = 0xf00000;
const PORT = 0xb077;
/** The frame the loops walk, and the RAM's frame it is mapped onto half way. */
const AREA = 0x30000;
const ELSEWHERE = 0x500000;
const FRAME = 0x10000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/** xor edi, edi; mov ecx, 3000; L: mov eax, [edi*4 + AREA]; add ebx, eax; rol ebx, 3;
 * mov [edi*4 + AREA + 0x8000], ebx; inc edi; and edi, 0x1fff; dec ecx; jnz L */
const loop = ()=>{
    const code = [0x31, 0xff, 0xb9, ...le(3000)];
    const top = code.length;
    code.push(0x8b, 0x04, 0xbd, ...le(AREA), 0x01, 0xc3, 0xc1, 0xc3, 0x03,
        0x89, 0x1c, 0xbd, ...le(AREA + 0x8000), 0x47, 0x81, 0xe7, ...le(0x1fff), 0x49);
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)));
    return code;
};
// The loop, out to the trap port, the loop again, hlt.
const PROGRAM = [...loop(), 0xba, ...le(PORT), 0xef, ...loop(), 0xf4];

/** @param {Record<string, unknown>} config */
async function run(config){
    const m = await createMachine({ ramSize: 16 << 20, trapPort: PORT,
        config: { hotThreshold: 2, ...config } });
    try
    {
        m.load(CODE, PROGRAM);
        m.load(AREA, Array.from({ length: FRAME }, (_, i)=>(i * 13 + 5) & 0xff));
        m.load(ELSEWHERE, Array.from({ length: FRAME }, (_, i)=>(i * 29 + 11) & 0xff));
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const first = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(first.reason, 'trap');
        const flatBefore = m.runtime.diagnostics().framesMapped === false;
        mapFrame(frameTableOf(m.memory, m.layout), nullFrameOf(m.layout), AREA / FRAME,
            ramAt(m.layout) + ELSEWHERE);
        m.runtime.framesWritten?.(AREA / FRAME - 1, AREA / FRAME + 1);
        const second = await m.run({ maxInstructions: 1_000_000 });
        const { framesMapped, mapSwitches } = m.runtime.diagnostics();
        return {
            observed: {
                stop: second.reason,
                registers: REGISTERS.map(name=>m.reg(name) >>> 0),
                area: [...m.read(AREA, FRAME)],
                elsewhere: [...m.read(ELSEWHERE, FRAME)],
            },
            translated: [first.translated, second.translated],
            flatBefore, framesMapped, mapSwitches,
        };
    }
    finally
    {
        m.dispose();
    }
}

test('a run flat until a frame is mapped half way leaves what the interpreter leaves', async()=>{
    const interpreted = await run({ translate: false });
    const translated = await run({});
    assert.equal(interpreted.observed.stop, 'halt');
    assert.deepEqual(translated.observed, interpreted.observed);
    assert.ok(translated.translated[0] > 0 && translated.translated[1] > 0,
        `translated code ran in both halves: ${translated.translated}`);
    assert.ok(translated.flatBefore, 'flat on the identity table');
    assert.equal(translated.framesMapped, true, 'the table read once a frame was mapped');
    assert.equal(translated.mapSwitches, 1);
});
