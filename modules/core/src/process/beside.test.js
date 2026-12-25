/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portableOptions, processesBeside, withWorkerImage } from './beside.js';
import { readImageNow, CapturedProgram } from './image-resources.js';
import { trackedRun } from '../system/byte-range.fixture.js';
import { NoRoom } from '@bottlify/cellar';
import { classServers } from './servers.js';
import { liesIn } from '../system/buffer-now.js';

test('a process in a worker of its own starts with the run\'s Steam account, not its network', ()=>{
    // A Steam game run first in a worker of its own (concurrency 2) was told no
    // client was running: the whole of `win32` stayed behind, the account with
    // it, and Steamworks failed to initialise where one process at a time ran.
    const tickets = { 221640: Uint8Array.of(1, 2, 3) };
    const steam = { steamId: '76561197960287930', accountName: 'player', apps: [221640],
        appId: 221640, ownershipTickets: tickets };
    const crossing = /** @type {any} */ (portableOptions(/** @type {any} */ ({
        windows: 'win7',
        win32: { steam, trustedRoots: ['AAAA'], handleWords: false,
            network: { connect: ()=>null, name: 'relay' } },
    })));
    assert.deepEqual(crossing.win32.steam, steam);
    assert.deepEqual(crossing.win32.trustedRoots, ['AAAA']);
    assert.equal(crossing.win32.handleWords, false);
    assert.equal(crossing.win32.network, undefined,
        'the transport is the run\'s, reached across the process\'s link');
    assert.equal(crossing.windows, 'win7');
});

test('a private system program transfers once and an explicit program stays with its caller',
    async()=>{
        for (const owned of [false, true])
        {
            const file = Uint8Array.of(7, 9);
            await withWorkerImage(file, owned, async start=>{
                assert.equal(start.imageRange, undefined);
                assert.equal(start.executable, file);
                const sent = structuredClone(start.executable, { transfer: start.transfer });
                assert.deepEqual(sent, Uint8Array.of(7, 9));
                assert.equal(file.buffer.byteLength, owned ? 0 : 2);
                start.built();
            });
        }
    });

/** @param {import('../system/byte-range.js').ByteRun} run */
function captureOf(run){
    const file = readImageNow({ open: ()=>1, size: ()=>8, close(){},
        /** @param {number} _handle @param {number} length @param {any} put */
        readInto(_handle, length, put){
            if (length < 8)
            {
                return 0;
            }
            put(Uint8Array.of(1, 2, 3), 0);
            return 3;
        } }, 'child.exe', false, run);
    assert.ok(file instanceof CapturedProgram);
    return file;
}

test('the worker borrows its original file until built or until a failed start has ended',
    async()=>{
        const run = await trackedRun();
        const file = captureOf(run);
        await withWorkerImage(file, true, async start=>{
            assert.equal(start.executable, undefined);
            assert.equal(start.transfer, undefined);
            assert.equal(start.imagePlace, undefined);
            assert.deepEqual(start.imageRange, { at: file.at, length: 3 });
            await Promise.resolve();
            assert.equal(run.count(), 1);
            const { at, length } = start.imageRange;
            assert.deepEqual(new Uint8Array(run.memory.buffer, at, length), Uint8Array.of(1, 2, 3));
            start.built();
            assert.equal(run.count(), 0, 'released before the child exits');
        });
        await assert.rejects(withWorkerImage(captureOf(run), false, async()=>{
            try
            {
                throw new Error('worker failed');
            }
            finally
            {
                await Promise.resolve();
                assert.equal(run.count(), 1, 'the worker was still using its image at teardown');
            }
        }), /worker failed/);
        run.close();
    });

test('same-thread child and COM starts return their run range on loader failure', async()=>{
    const run = await trackedRun();
    const besides = new Set();
    let starts = 0;
    const deps = {
        inWorker: ()=>false, audioMemory: ()=>null,
        events: { emit(){} }, starting: { value: 0 }, options: {}, besides, serving: new Set(),
        mediaInstance: {}, noteLogSequence(){}, ownSound: ()=>({ giveBack(){} }),
        newProcessIds: ()=>({ processId: 2 }),
        /** @param {{ executable: Uint8Array }} options */
        async build({ executable }){
            await Promise.resolve();
            assert.equal(run.count(), 1);
            assert.ok(liesIn(executable, run.memory));
            assert.deepEqual(executable, Uint8Array.of(1, 2, 3));
            starts++;
            throw new NoRoom('test', 3, 'held');
        },
    };
    let code = null;
    const parent = { media: { instance: ()=>null },
        readImage: async()=>captureOf(run),
        /** @param {any} _request @param {number} status */
        childExited(_request, status){
            code = status;
        } };
    const { startBeside } = processesBeside(deps);
    startBeside(parent, { id: 8, imagePath: 'child.exe', image: captureOf(run) });
    await Promise.all(besides);
    assert.equal(starts, 1);
    assert.equal(code, 0xc0000017);
    assert.equal(run.count(), 0);
    const { startServer } = classServers(deps);
    await assert.rejects(startServer(parent, { command: 'server.exe', clsid: 'A' }), NoRoom);
    assert.equal(starts, 2);
    run.close();
});

test('the worker receives only the decoder URL when no instance was requested', ()=>{
    const media = { wasmUrl: 'https://example.test/video-decoder.wasm' };
    const crossed = portableOptions(/** @type {any} */ ({ media }));
    assert.deepEqual(crossed.media, media);
});

test('a program ended by its fault is thrown for it once what it started is over, whatever of its'
    + ' own end fails', async()=>{
    const fault = Object.assign(new Error('page fault'), { reason: 'guest-fault' });
    /** @type {(value?: unknown) => void} */
    let end = ()=>{};
    const game = new Promise(resolve=>{
        end = resolve;
    });
    const besides = new Set([game]);
    game.finally(()=>besides.delete(game));
    /** @type {any[]} */
    const told = [];
    const current = { run: async()=>{
        throw fault;
    } };
    const { runProcesses } = processesBeside({ besides, servers: new Set(), standing: new Set(),
        names: new Map(), endServices(){}, options: {},
        mainLine: { current, main: true },
        events: { emit: (/** @type {string} */ name, /** @type {any} */ event)=>
            told.push([name, event.reason, event.error.message]) },
        classTable: { ended: async()=>{
            throw new Error('its link is closed');
        } } });
    let thrown = null;
    const over = runProcesses({}).catch((/** @type {any} */ e)=>{
        thrown = e;
    });
    await new Promise(resolve=>setTimeout(resolve, 5));
    assert.equal(thrown, null, 'the game it started goes on');
    assert.deepEqual(told, [['error', 'teardown', 'its link is closed']]);
    end();
    await over;
    assert.equal(thrown, fault);
});
