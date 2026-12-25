/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A frame another thread gives the program, in memory it has just grown, while the interpreter
 * is in the middle of a run: its bytes are read and written there, though every view this
 * thread has was made before and ends short of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { PAGE_BYTES, mapFrame } from '@bottlify/cellar';
import { blockState, interpret } from './interp.js';
import { blockState64, interpret64 } from './interp64.js';
import { STATE_BLOCK_SIZE_64, frameTableOf, mmuAt, ownLayout, tablesSize }
    from './runtime/layout.js';

const [LOW, FAR] = [0x400000, 0x10000000];
const [CODE, READY, GO] = [LOW, LOW + 0x2000, LOW + 0x2004];
const WORDS = 0x12345678;

/** The other thread: a page more, its bytes, the program's frame there, and then the word. */
const GIVER = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { memory, ready, go, entryAt, entry, value } = workerData;
    const words = new Int32Array(memory.buffer);
    parentPort.postMessage('here');
    while (Atomics.load(words, ready / 4) === 0);
    const at = memory.grow(1) * ${PAGE_BYTES};
    const grown = new DataView(memory.buffer);
    grown.setUint8(at, 0x5a);
    grown.setUint32(at + 4, value, true);
    Atomics.store(words, entryAt / 4, entry);
    Atomics.store(words, go / 4, 1);
`;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a frame another thread gave in memory it grew is read and written, at ${bits} bits`,
        async t=>{
            const layout = ownLayout({ ramSize: 2 ** 32, ramBase: 0, bits, stateAt: PAGE_BYTES,
                ...bits === 64 ? { space: 2 ** 33 } : {} });
            const low = Math.ceil((layout.tables + tablesSize(layout) + STATE_BLOCK_SIZE_64)
                / PAGE_BYTES);
            const memory = new WebAssembly.Memory({ initial: low + 1, maximum: low + 8,
                shared: true });
            const table = /** @type {Uint32Array} */ (frameTableOf(memory, layout));
            mapFrame(table, 0, LOW / PAGE_BYTES, low * PAGE_BYTES);
            const [far] = [new Uint32Array(table.length)].map(scratch=>{
                mapFrame(scratch, 0, FAR / PAGE_BYTES, (low + 1) * PAGE_BYTES);
                return scratch[FAR / PAGE_BYTES];
            });
            const there = low * PAGE_BYTES - LOW;
            /** [disp32], as each mode encodes it. @param {number[]} op @param {number} address
             * @param {number[]} tail */
            const on = (op, address, ...tail)=>[...op.slice(0, -1),
                ...bits === 64 ? [op[op.length - 1] - 1, 0x25] : [op[op.length - 1]],
                ...[0, 8, 16, 24].map(shift=>address >>> shift & 0xff), ...tail];
            const look = on([0x80, 0x3d], GO, 0); // cmp byte [GO], 0
            const code = [...on([0xc6, 0x05], READY, 1), // mov byte [READY], 1
                ...look, 0x74, 256 - look.length - 2, // je look
                ...on([0x0f, 0xb6, 0x05], FAR), // movzx eax, byte [FAR]
                ...on([0xc6, 0x05], FAR + 1, 7), // mov byte [FAR+1], 7
                ...on([0x8b, 0x0d], FAR + 4), // mov ecx, [FAR+4]
                0xf4];
            new Uint8Array(memory.buffer).set(code, CODE + there);
            const view = new DataView(memory.buffer);
            view.setUint32(layout.eip, CODE, true);
            view.setUint32(layout.eflags, 0x202, true);
            const ports = { trapPort: 0xb077, read: ()=>0, write: ()=>{} };
            const state = /** @type {any} */ (bits === 64 ? blockState64({ memory, layout, ports })
                : blockState({ memory, layout, ports }));
            const giver = new Worker(GIVER, { eval: true, workerData: { memory,
                ready: READY + there, go: GO + there, entry: far | 0, value: WORDS,
                entryAt: mmuAt(layout) + FAR / PAGE_BYTES * 4 } });
            t.after(()=>giver.terminate());
            await once(giver, 'message');
            state.syncIn();
            state.halted = false;
            (bits === 64 ? interpret64 : interpret)(state, 2 ** 31);
            state.syncOut();
            assert.ok(state.halted);
            const width = bits / 8;
            const now = new DataView(memory.buffer);
            assert.deepEqual([now.getUint32(layout.regs, true),
                now.getUint32(layout.regs + width, true),
                now.getUint8((low + 1) * PAGE_BYTES + 1)], [0x5a, WORDS, 7]);
        });
}
