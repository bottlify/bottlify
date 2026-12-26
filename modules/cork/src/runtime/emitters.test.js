/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { WORKER_WORKSPACE_BYTES } from '../emit/workspace.js';
import { formRegion } from '../region.js';
import { batchWords, isBatch, readAnswer, writeRequest } from './batch-record.js';
import { rowMessage, rowOk } from './batch-rows.js';
import { BEFORE } from '../emit-rust.js';
import { RUST_BYTES, addEmitters, noEmitters } from './emitters.js';
import { relinkPages } from './emit-jobs.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { translatorWorkerUrl } from './runtime.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';

before(placeTestWorkspace);

/** The bytes its module is made in. */
const ROOM = 1 << 20;
/** `inc eax; ret`, a loop and a string compare. */
const CODE = [[0x40, 0xc3], [0x49, 0x75, 0xfd, 0xc3], [0x66, 0x0f, 0x3a, 0x63, 0xc0, 0, 0xc3]];

test('a worker given the emitter in Rust answers the same module, and what each emitted',
    { timeout: 20000 }, async()=>{
        // The program's memory, and past it the places the run gives a worker.
        const layout = ownLayout({ ramSize: 4 << 20 });
        const at = 65536 * pagesFor(layout, tablesSize(layout)), lent = at + WORKER_WORKSPACE_BYTES;
        const size = Math.ceil((lent + ROOM + RUST_BYTES) / 65536);
        const memory = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
        const page = new Uint8Array(4096).fill(0xf4);
        CODE.forEach((code, k)=>page.set(code, 64 * k));
        new Uint8Array(memory.buffer).set(page, layout.ramBase + 0x1000);
        const ram = relinkPages(memory.buffer, layout, [1]);
        const read = (/** @type {number} */ address)=>page[address & 0xfff];
        const form = { maxBlocks: 128 };
        const jobs = CODE.map((_, k)=>({ entry: 0x1000 + 64 * k, entryTop: 0,
            hash: formRegion(read, 0x1000 + 64 * k, form).hash }));
        /** @param {{ counts: boolean, layers: boolean, bytes?: number } | null} asked */
        const answerOf = async(asked, emitRust = '')=>{
            const rust = asked === null ? undefined
                : { at: lent + ROOM, bytes: RUST_BYTES, guest: emitRust === 'alone', ...asked };
            if (rust !== undefined)
            {
                // The room may hold what another left there.
                new Uint8Array(memory.buffer, rust.at, RUST_BYTES).fill(0xa5);
            }
            const workspace = { memory, at, bytes: WORKER_WORKSPACE_BYTES };
            const worker = new Worker(new URL(/** @type {string} */ (translatorWorkerUrl(emitRust))));
            try
            {
                worker.postMessage({ ready: true, workspace, rust, setup: { form, options: {},
                    layout, features: { simd: true, tailCalls: true } } });
                await once(worker, 'message');
                const words = batchWords(workspace);
                worker.postMessage(writeRequest(words, { id: 1, keeps: true, ownRam: true,
                    room: [new Uint8Array(memory.buffer, lent, ROOM)],
                    relink: { jobs, form, ram } }));
                let [reply] = await once(worker, 'message');
                while (reply.alive !== undefined)
                {
                    [reply] = await once(worker, 'message');
                }
                assert.ok(isBatch(reply), reply.message);
                const { batch: { module, rows }, emitters } = readAnswer(words, reply, memory);
                return { module: Buffer.from(module),
                    // Written over by the next answer.
                    emitters: /** @type {any} */ (structuredClone(emitters)),
                    failed: jobs.map((_, k)=>(rowOk(rows, k) ? null : rowMessage(rows, k))) };
            }
            finally
            {
                await worker.terminate();
            }
        };
        const plain = await answerOf(null);
        const counted = await answerOf({ counts: true, layers: false });
        const asked = await answerOf({ counts: false, layers: true });
        assert.equal(plain.emitters, undefined);
        assert.ok(plain.module.equals(counted.module) && plain.module.equals(asked.module));
        /** The regions of each of `SIDES`. @param {any} answer */
        const regions = ({ emitters: { counts } })=>[counts[0], counts[3], counts[6]];
        assert.deepEqual(regions(counted).slice(0, 2), [0, 3]);
        assert.deepEqual(regions(asked).slice(0, 2), [3, 0]);
        assert.deepEqual([asked.emitters.why, asked.emitters.layers], [undefined, undefined]);
        // With no emitter in JavaScript what the Rust does not emit is a failure, and why.
        const alone = await answerOf({ counts: false, layers: false }, 'alone');
        assert.ok(alone.module.equals(plain.module));
        assert.deepEqual(regions(alone), [3, 0, 3]);
        const bytes = BEFORE + (26 << 10);
        await assert.rejects(answerOf({ counts: false, layers: false, bytes }, 'alone'),
            /a module's end has no room/);
        await assert.rejects(answerOf(null, 'alone'),
            /the run has no room for the emitter in Rust/);
        const sum = noEmitters();
        addEmitters(sum, counted.emitters);
        addEmitters(sum, asked.emitters);
        addEmitters(sum, { ...asked.emitters, why: [['a routine', 2]], layers: [['routine', 2]] });
        assert.deepEqual([sum.taken.regions, sum.left.regions, sum.left.bytes, sum.why['a routine'],
            sum.layers.routine], [6, 3, counted.emitters.counts[4], 2, 2]);
    });
