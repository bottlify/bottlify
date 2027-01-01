/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createLinkMemory, linkBytes } from '@bottlify/cellar';
import { sharedNow } from './channel.js';
import { SHOWN_BYTES, openShown } from './shown.js';
import { GRAPHICS_LINK } from './worker.js';

/** The link's shape here: small, as a test's frames are. */
const LINK_SHAPE = { capacity: 64 << 10, stash: 4 << 10 };

/**
 * The run's link between a worker served here and the thread that shows its frames, both
 * sides on this thread, in the run's memory: `run` is the worker's part of the run with its
 * side (`parent`) and `handlers` what the worker fills; `told` keeps every frame and loss the
 * worker told, as a message would have carried it; `showing` tells the worker where frames are said
 * taken (`shown.js`) and answers the call that says one taken.
 *
 * @param {Awaited<ReturnType<import('./lending.fixture.js').lendingOver>>} lent
 */
export function linkedGraphics(lent){
    const at = lent.run.place(linkBytes(LINK_SHAPE));
    const ends = createLinkMemory({ ...LINK_SHAPE, memory: lent.run.memory, at });
    /** @type {any[]} */
    const told = [];
    let format = '';
    const display = {
        /** @param {string} name */
        format: name=>{
            format = name;
        },
        /** @param {number[]} args */
        frame: (...args)=>{
            const [frameIndex, source, place, bytesPerRow, width, height, dropped, serial,
                sentAt, waitedMs, count, ms, maxMs, early] = args;
            const whose = source < 0 ? undefined : source;
            told.push(place < 0 ? { type: 'frame', frameIndex, source: whose } : { type: 'frame',
                pixels: new Uint8Array(lent.run.memory.buffer, place, bytesPerRow * height),
                bytesPerRow, width, height, frameIndex, format, dropped, source: whose, serial,
                sentAt, waitedMs, back: { count, ms, maxMs, early } });
        },
        /** @param {string} reason @param {string} message @param {string[]} recent */
        lost: (reason, message, recent)=>told.push({ type: 'lost', reason, message, recent }),
        /** @param {string} message @param {number} seen */
        refused: (message, seen)=>told.push({ type: 'refused', message, seen }),
        /** @param {string} message */
        unshown: message=>told.push({ type: 'unshown', message }),
        unloaded: (/** @type {string} */ message)=>told.push({ type: 'unloaded', message }),
        late: (/** @type {string} */ message)=>told.push({ type: 'late', message }),
    };
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const receiving = { display };
    const shows = lent.run.link(ends.a, receiving);
    const serving = shows.serve().catch(error=>({ error }));
    /** @type {Record<string, any>} */
    const handlers = {};
    const parent = lent.borrowing.link(ends.b, handlers, GRAPHICS_LINK);
    /** @type {ReturnType<typeof openShown> | undefined} */
    let bell;
    /** @param {number} serial @param {number} [when] */
    const show = (serial, when = sharedNow())=>{
        if (!bell || closing)
        {
            throw new Error('graphics fixture: frame bell is not open');
        }
        bell.show(serial, when);
    };
    /** @type {Promise<void> | undefined} */
    let closing;
    // The test stops the worker's frame watcher before closing the link. A final
    // pump on either end may still be reading its arena when close returns.
    const release = async()=>{
        shows.close();
        parent.close();
        const failure = await serving;
        await Promise.all([shows.whenReleased(), parent.whenReleased()]);
        if (bell !== undefined)
        {
            lent.run.give(bell.at);
        }
        lent.run.give(at);
        if (failure)
        {
            throw failure.error;
        }
    };
    return {
        told,
        handlers,
        shows,
        bridge: { link: shows, handlers: receiving },
        /** @param {number} serial */
        timing: serial=>bell?.timing(serial),
        run: Promise.resolve(Object.assign(Object.create(lent.borrowing), { parent })),
        showing(){
            if (closing)
            {
                throw new Error('graphics fixture: link closed');
            }
            if (!bell)
            {
                const place = lent.run.place(SHOWN_BYTES);
                bell = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                    lent.run.memory.buffer)), place, true);
                shows.tell('graphics', 'showing', [place]);
            }
            return show;
        },
        close: ()=>closing ??= release(),
    };
}
