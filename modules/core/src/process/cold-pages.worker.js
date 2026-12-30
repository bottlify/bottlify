/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined, openFrames } from '@bottlify/cellar';
import { queueAt, recordPaging, takeHint } from './cold-hints.js';

/** @type {ReturnType<typeof openFrames> | null} */
let frames = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
let stopped = false;
const release = ()=>{
    frames?.close();
    frames = null;
};
joined({ left: ()=>{
    stopped = true;
    clearTimeout(timer);
    release();
} }).then(here=>{
    // These three internal Cellar operations are part of the scanner's
    // lifetime protocol and are omitted from the public declarations.
    const pages = /** @type {typeof here.pages & {
     *     lookIn(): boolean, lookOut(): void, spaceAt(place: number): {space: number}|null
     * }} */ (here.pages);
    const words = queueAt(here.memory, here.extra);
    let current = -1;
    let next = 0;
    let lastSweep = 0;
    let high = 0;
    let idle = 0;
    let burst = 0;
    // The generation, not merely the reusable directory slot, identifies
    // the space. The look protects its head until all accesses finish.
    /** @param {number} space */
    const select = space=>{
        if (space !== current)
        {
            release();
            current = space;
            next = 0;
            high = 0;
            lastSweep = 0;
            idle = 0;
            burst = 0;
        }
        const place = space % pages.spaces;
        if (space < 0 || pages.spaceAt(place)?.space !== space)
        {
            release();
            current = -1;
            return null;
        }
        frames ??= openFrames({ pages, space: place, deferWrites: true });
        return frames;
    };
    /** @param {number} space @param {number} first @param {number} end */
    const cool = (space, first, end)=>{
        const view = select(space);
        if (first < end)
        {
            view?.evictNow(first * 65536, (end - first) * 65536);
            burst += end - first;
        }
    };
    const tick = ()=>{
        if (stopped)
        {
            return;
        }
        const entered = pages.lookIn();
        const start = performance.now();
        let more = false;
        try
        {
            while (takeHint(words, cool))
            {
                if (performance.now() - start > 4)
                {
                    more = true;
                    break;
                }
            }
            if (current >= 0 && start >= next)
            {
                const view = select(current);
                next = start + 850;
                if (view)
                {
                    const figures = view.figures();
                    recordPaging(words, figures);
                    // Repeatedly writing back the same working set buys no space.
                    // Slow the clock once the number on disk stops growing.
                    // A fresh burst of staging data restarts normal scanning.
                    if (burst >= 64 || figures.onDisk > high + 64)
                    {
                        idle = 0;
                        high = figures.onDisk;
                    }
                    burst = 0;
                    const interval = idle < 4 ? 850 : idle < 6 ? 3400 : 10200;
                    if (start - lastSweep >= interval || !lastSweep)
                    {
                        lastSweep = start;
                        idle++;
                        view.trim(pages.count);
                        view.evictCold(512);
                    }
                }
            }
        }
        finally
        {
            if (entered)
            {
                pages.lookOut();
            }
        }
        timer = setTimeout(tick, more ? 1 : 40);
    };
    tick();
});
