/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { openRunCache } from './run-cache.js';

const PAGE = 65536;
/** The space's frames, past the pages: its first `MAPPED` and the last hold pages that cannot go. */
const FRAMES = 512;
const MAPPED = 8;

/**
 * A run's memory whose pages are short while the machine's account has room, as
 * a run's are where the pages the run placed for itself are none of the account's:
 * a space's frames hold some (no page file, so they cannot go, as frames lent or
 * pinned cannot), a bundle's blocks in the run's cache the rest - blocks that can
 * leave to the disk. No sweep comes: only the keeper's answer to the want gives.
 */
export async function shortOfPages(){
    const { createMemory, framesBytes, mapFrame, openFrames, openQuiet, quietBytes } =
        await import('@bottlify/cellar');
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const { createRunAccount } = await import('../layers/cache/account.js');
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4 });
    const accounts = createRunAccount(run, { machineMemory: 64 << 20, cacheBytes: Infinity });
    const home = await openRunCache({ memory: run.arena, pages: run.pages,
        account: accounts.machine, store: fakeOpfs().root, sweepMs: Infinity });
    const nullFrame = run.place(PAGE);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: null });
    for (let frame = 0; frame < MAPPED; frame++)
    {
        assert.equal(space.map(frame * PAGE, PAGE), 'ok');
    }
    for (let n = 0; n < 400 && run.pages.free() > 0; n++)
    {
        assert.ok(home.reader.put(`blocks/game/${n}`, new Uint8Array(256 << 10).fill(n), 0));
    }
    // What the blocks left, frames: no page is free, and none was asked for.
    let frame = MAPPED;
    for (; run.pages.free() > 0; frame++)
    {
        assert.equal(space.map(frame * PAGE, PAGE), 'ok');
    }
    assert.equal(run.pages.demand(), 0);
    const { openAccount } = await import('@bottlify/cellar');
    assert.ok(openAccount(accounts.machine).fits(16 * PAGE), 'the machine\'s account has room');
    return { run, home, space, frame, close(){
        home.close();
        run.close();
    } };
}

/**
 * The space's frames opened by their place on the account, as another thread opens them.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 */
async function spaceHere(run){
    const { openFrames } = await import('@bottlify/cellar');
    for (let place = 0; ; place++)
    {
        if (run.pages.spaceAt(place) !== null)
        {
            return openFrames({ pages: run.pages, space: place });
        }
    }
}

/**
 * One take short of pages, as the guest's threads take: `frame`, a frame's page (a
 * fault's); `range`, the frames of a heap's grow at once (a run, `backRange`);
 * `place`, a range of the run's own (a ring, a journal). Each asked again through
 * `withRoom` where it was `later`, as cork-host's `roomFor` does. How it ended, and
 * in how many ms.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {'frame' | 'range' | 'place'} what @param {number} frame
 * @param {import('@bottlify/cellar').Frames} [space]  the space, where this thread made it
 */
export async function takeShort(run, what, frame, space){
    const frames = space ?? await spaceHere(run);
    const began = performance.now();
    const ended = (/** @type {object} */ how)=>({ ...how, ms: performance.now() - began });
    try
    {
        if (what === 'place')
        {
            run.place(8 * PAGE);
            return ended({ answer: 'ok' });
        }
        // A heap's grow of 4 MiB (a malloc of 4194312), the frames of its block at once.
        const length = what === 'range' ? 64 * PAGE : PAGE;
        const map = ()=>frames.map(frame * PAGE, length);
        const first = map();
        assert.equal(first, 'later', 'the pages are the blocks\'');
        return ended({ answer: run.pages.withRoom(length / PAGE, ()=>{
            frames.settle();
            const again = map();
            return again === 'later' ? null : again;
        }, ()=>'no page for the frames of a process\'s space') });
    }
    catch (e){
        return ended({ refused: String(/** @type {Error} */ (e)?.message ?? e) });
    }
    finally
    {
        if (space === undefined)
        {
            frames.close();
        }
    }
}
