/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The lending across two threads as a game drives it: the program's thread lends
 * ranges of buffers it writes again and again and claims them - a copy in one room of
 * the stash or in pieces - sending its records before a claim waits; the
 * played side's thread is told each lend (`in-place.js`) and reads them, those made ahead
 * only where a read reaches them: those hold their copy's room from the lend, so no claim
 * waits for their read. Every lend a record carries is lent when its call is played,
 * whatever claim ran meanwhile.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';

const SIZE = 24 << 20;
const BUFFER = 512 << 10;

test('lends made, claimed and played on two threads are each lent when their call is played',
    { timeout: 600_000 }, async()=>{
        const { run, ram, lending } = await lendingOver(SIZE);
        const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            Promise.all([import(workerData.inPlace), import(workerData.lending),
                import(workerData.cellar)])
                .then(([{ createInPlace }, { createBorrower }, { openMemory }])=>{
                const { at, size } = workerData;
                const memory = createInPlace({ borrower: createBorrower(workerData.lent,
                    (address, length)=>(address + length <= size ? at + address : -1),
                    openMemory(workerData.lent.memory)), forward: ()=>{} });
                let seed = 99;
                const next = n=>{
                    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
                    return (seed >>> 8) % n;
                };
                parentPort.on('message', batch=>{
                    try
                    {
                        for (const record of batch)
                        {
                            if (record.ahead)
                            {
                                record.lends.forEach(one=>memory.ahead(one.lend, one.address,
                                    one.length));
                                continue;
                            }
                            memory.playing(true);
                            try
                            {
                                record.lends.forEach(one=>memory.take(one.lend, one.address,
                                    one.length));
                                record.lends.forEach(one=>void (next(2) === 0
                                    && memory.readBytes(one.address, one.length)));
                                memory.readBytes(next(size - 0x10000), 1 + next(0x8000));
                            }
                            finally
                            {
                                memory.playing(false);
                                memory.unlend();
                            }
                        }
                    }
                    catch (e)
                    {
                        parentPort.postMessage({ error: String(e.message) });
                    }
                });
                parentPort.postMessage('ready');
            });`, { eval: true, workerData: { lent: lending, at: ram.byteOffset, size: SIZE,
            inPlace: new URL('./in-place.js', import.meta.url).href,
            lending: new URL('./lending.js', import.meta.url).href,
            cellar: import.meta.resolve('@bottlify/cellar') } });
        await new Promise(resolve=>worker.once('message', resolve));
        /** @type {string | null} */
        let error = null;
        worker.on('message', message=>{
            error ??= message.error ?? null;
        });
        /** @type {{ ahead: boolean, lends: { lend: number, address: number, length: number }[] }[]} */
        let batch = [];
        const send = ()=>{
            if (batch.length > 0)
            {
                worker.postMessage(batch);
                batch = [];
            }
        };
        const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
            ramBytes: SIZE, lost: detail=>void (error ??= detail), beforeWait: send });
        let seed = 12345;
        const next = (/** @type {number} */ n)=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return (seed >>> 8) % n;
        };
        try
        {
            for (let step = 0; step < 200_000; step++)
            {
                if (error !== null)
                {
                    break;
                }
                const op = next(10);
                if (op < 6)
                {
                    const ahead = op === 0;
                    const lends = [];
                    for (let k = 0, count = 1 + next(4); k < count; k++)
                    {
                        const length = 1 + next(next(4) === 0 ? BUFFER : 0x20000);
                        const address = next(SIZE / BUFFER) * BUFFER + next(BUFFER - length + 1);
                        const lend = lender.lend(address, length, 'other', ahead);
                        if (lend >= 0)
                        {
                            lends.push({ lend, address, length });
                        }
                    }
                    batch.push({ ahead, lends });
                    if (next(4) === 0)
                    {
                        send();
                        lender.sent();
                    }
                }
                else if (op < 9)
                {
                    lender.claim(next(SIZE / BUFFER) * BUFFER + next(0x1000), 1 + next(BUFFER));
                }
                else
                {
                    send();
                    lender.sent();
                    await new Promise(resolve=>setImmediate(resolve));
                }
            }
            send();
            await new Promise(resolve=>setTimeout(resolve, 500));
        }
        finally
        {
            await worker.terminate();
        }
        assert.equal(error, null);
        const figures = lender.diagnostics();
        // A claim's copy that finds no room (`roomless`) is lending.test.js's: here the
        // copies are read as fast as they are made, and the stash never fills.
        assert.ok(figures.stashed > 0 && figures.waited > 0,
            `every way a lend goes was taken: ${JSON.stringify(figures)}`);
        assert.equal(figures.pieced, 0, 'none is read by number in pieces');
    });
