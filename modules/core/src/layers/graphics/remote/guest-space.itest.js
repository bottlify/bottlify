/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics thread reading a program's memory where it lies (`guest-space.js`): what the
 * program wrote is read from frames that are there and from those put out to the disk; a held one
 * stays while the program goes on short; and the space ends once all is let go of.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { fullOfFrames } from '../../../process/full-of-frames.fixture.js';

const FRAME = 65536;
/** The frames the program writes, all of them there at once. */
const WRITTEN = 64;

/** The graphics thread: each message a range to bring and read, or to let go of. */
const READER = `
    const { parentPort, workerData } = require('node:worker_threads');
    Promise.all([workerData.cellar, workerData.cache, workerData.space].map(url=>import(url)))
        .then(async([{ joined }, { channelSpace }, { openGuestSpace }])=>{
        const run = await joined();
        const channel = channelSpace(run.extra.joined, run.extra.served,
            { pages: run.pages, identity: run.identity });
        let space = null;
        const at = { open(place){
            space = openGuestSpace(run, place, channel.pageFile);
            return space.told > 0;
        }, read: address=>(space.bring(address, 65536)
            ? new Uint32Array(run.memory.buffer, space.where(address), 2)[1] : null),
        letGo: address=>space.letGo(address, 65536), async close(){
            space.close();
            await channel.close();
            return true;
        } };
        parentPort.on('message', async([name, ...args])=>{
            try
            {
                parentPort.postMessage({ said: await at[name](...args) });
            }
            catch (e){
                parentPort.postMessage({ failed: e.stack });
            }
        });
        parentPort.postMessage({ said: 'ready' });
    }).catch(e=>parentPort.postMessage({ failed: e.stack }));`;

test('a program\'s frames are read in place by the graphics thread, those out on the disk too',
    { timeout: 60_000 }, async()=>{
        const worker = new Worker(READER, { eval: true, workerData: {
            cellar: import.meta.resolve('@bottlify/cellar'),
            cache: new URL('../../cache/module.js', import.meta.url).href,
            space: new URL('./guest-space.js', import.meta.url).href } });
        /** @type {(e: Error) => void} */
        let broken = ()=>{};
        /** @returns {Promise<any>} */
        const heard = ()=>new Promise((resolve, reject)=>{
            worker.once('message', ({ said, failed })=>(failed ? reject(new Error(failed))
                : resolve(said)));
            broken = reject;
        });
        worker.on('error', e=>broken(e));
        /** @param {any[]} asked */
        const ask = (...asked)=>{
            const said = heard();
            worker.postMessage(asked);
            return said;
        };
        const { home, run, space, close } = await fullOfFrames(async(cache, over)=>{
            const ready = heard();
            await over.attach(worker, { extra: { joined: cache.join(),
                served: cache.serve('texels') } });
            assert.equal(await ready, 'ready');
        }, 16 << 20);
        const gives = setInterval(()=>space.settle(), 1);
        try
        {
            /** @param {number} frame */
            const mine = async frame=>{
                for (let tries = 0; tries < 200; tries++)
                {
                    if (space.fault(frame) === 'ok' && space.pinFrames(frame, 1) === 'ok')
                    {
                        return;
                    }
                    space.settle();
                    await new Promise(resolve=>setTimeout(resolve, 1));
                }
                throw new Error(`no page for frame ${frame}`);
            };
            /** @param {number} frame */
            const write = async frame=>{
                await mine(frame);
                new Uint32Array(run.memory.buffer, space.where(frame * FRAME), 2)
                    .set([7, frame + 1]);
                assert.ok(space.releaseFrames(frame, 1));
            };
            for (let frame = 0; frame < WRITTEN; frame++)
            {
                await write(frame);
            }
            assert.equal(await ask('open', space.place), true);
            assert.equal(await ask('read', 3 * FRAME), 4);
            // What the reader holds stays where it is, whatever the program is short of.
            const at = space.where(3 * FRAME);
            for (let round = 0; round < 3; round++)
            {
                space.evictNow(0, WRITTEN * FRAME);
                await new Promise(resolve=>setTimeout(resolve, 5));
                space.settle();
            }
            const { onDisk } = space.figures();
            assert.ok(onDisk >= WRITTEN - 8, `${onDisk} frames are out on the disk`);
            assert.equal(space.where(3 * FRAME), at);
            assert.equal(new Uint32Array(run.memory.buffer, at, 2)[1], 4);
            for (let frame = 0; frame < WRITTEN; frame++)
            {
                assert.equal(await ask('read', frame * FRAME), frame + 1, `frame ${frame}`);
                assert.equal(await ask('letGo', frame * FRAME), true);
            }
            assert.equal(await ask('read', 1023 * FRAME), null, 'no memory of the program\'s');
            assert.equal(space.figures().pinsNow, 1);
            assert.throws(()=>space.close({ end: true }), /1 pins/);
            assert.equal(await ask('letGo', 3 * FRAME), true);
            await ask('close');
            assert.equal(space.close({ end: true }), true, 'nobody holds it: it ends');
        }
        finally
        {
            clearInterval(gives);
            await worker.terminate();
            home.close();
            close();
        }
    });
