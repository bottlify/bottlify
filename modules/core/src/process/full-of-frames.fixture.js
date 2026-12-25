/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { openRunCache } from './run-cache.js';

/** The bodies that take what room the keeper's segments still have: a block of a bundle's. */
const STAY = 4096;

/**
 * A run's cache in a run's memory whose RAM a space of frames holds whole, its
 * cold frames going to that cache's disk as Cellar's frames put them out; the
 * space gives for a taker's demand at its slow path, run here while the
 * thread waits. `close` ends all of it.
 *
 * @param {(home: Awaited<ReturnType<typeof openRunCache>>, run: any) => void | Promise<void>}
 *     [first]  what is put in the cache, or joins the run, while there is room
 * @param {number} [hot]  the RAM
 */
export async function fullOfFrames(first, hot = 8 << 20){
    const { createMemory, framesBytes, mapFrame, openFrames, openQuiet, quietBytes, reserveFlags,
        serveWhileWaiting } = await import('@bottlify/cellar');
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const run = await createMemory({ memory: { hot, limit: 3 * hot }, threads: 4 });
    const home = await openRunCache({ memory: run.arena, pages: run.pages,
        store: fakeOpfs().root, sweepMs: Infinity });
    const frames = 1024;
    // The keeper's index grown first for the names the frames are put out under,
    // as Cellar's own test of this does: grown under a full RAM, it would take
    // the pages a put-out frees, and a put-out needing it fails.
    for (let n = 0; n < 2 * frames; n++)
    {
        assert.equal(home.reader.put(`warm/${n}`, new Uint8Array(16), 0), true);
    }
    for (let n = 0; n < 2 * frames; n++)
    {
        home.reader.drop(`warm/${n}`);
    }
    await first?.(home, run);
    const nullFrame = run.place(65536);
    const table = new Uint32Array(run.memory.buffer, run.place(frames * 4), frames);
    for (let frame = 0; frame < frames; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table,
        at: run.place(framesBytes({ count: frames, pageCount: run.pages.count })),
        nullFrame, pages: run.pages, quiet,
        pageFile: /** @type {any} */ (home.pageFile) });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(space.map(frame * 65536, 65536), 'ok');
    }
    // What room the keeper's segments still had taken by bodies that cannot leave.
    const stay = reserveFlags({ onlyCopy: true, disk: 'never' });
    for (let n = 0; home.reader.put(`stay/${n}`, new Uint8Array(STAY), stay); n++)
    {
        // Until the keeper has no room left of its own.
    }
    const stop = serveWhileWaiting(()=>space.settle());
    return { home, space, run, close(){
        stop();
        run.close();
    } };
}
