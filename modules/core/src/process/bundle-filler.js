/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long the program has read nothing before the filler asks for anything. A level's loading
 * works between its reads, and a request made in that gap shares the line with the next read:
 * a load of 96 MB behind 256 MB of other files took 10.8 s for 7.3 (200 Mbit, 30 ms).
 */
export const QUIET_MS = 1000;

/**
 * `count`: the bundle's blocks; `absent`: neither here nor on its way; `requestBytes`: how much
 * to ask for at once; `full`: whether there is nowhere to keep more; `order`: what comes first.
 *
 * @typedef {{ count: number, block: (index: number) => { offset: number, packed: number },
 *     absent: (index: number) => boolean,
 *     bring: (blocks: { index: number, offset: number, packed: number }[]) => Promise<void>,
 *     requestBytes: () => number, full: () => unknown, order?: number[],
 *     quietMs?: number }} FillerDeps
 */

/**
 * Brings in the blocks nobody asked for, a request at a time, while the program reads nothing:
 * first what the last run asked for (`order`), then what follows the program's last read, round
 * the whole bundle. Each block is asked for once.
 *
 * @param {FillerDeps} deps
 */
export function createFiller({ count, block, absent, bring, requestBytes, full, order = [],
    quietMs = QUIET_MS })
{
    const asked = new Uint8Array(count);
    let stopped = false;
    let waiting = 0;
    let readAt = performance.now();
    /** Where the program read last since the filler looked, -1 where nowhere. */
    let readBlock = -1;
    /** @type {(() => void) | null} */
    let wake = null;
    const woken = ()=>{
        wake?.();
        wake = null;
    };

    /** How long until the program has read nothing for `quietMs`, as it stands now. */
    const untilQuiet = ()=>{
        if (stopped)
        {
            return 0;
        }
        return waiting > 0 ? Infinity : readAt + quietMs - performance.now();
    };
    /** Settles once it has, or the filler is stopped. */
    const quiet = async()=>{
        for (let left = untilQuiet(); left > 0; left = untilQuiet())
        {
            /** @type {any} */
            let timer;
            await /** @type {Promise<void>} */ (new Promise(resolve=>{
                wake = resolve;
                if (left !== Infinity)
                {
                    timer = setTimeout(resolve, left);
                    // A run's timer is not what keeps a host's process alive.
                    timer.unref?.();
                }
            }));
            clearTimeout(timer);
        }
    };
    /** @param {number} index */
    const wanted = index=>asked[index] === 0 && absent(index);
    /** The first block wanted from `from` on, round the bundle, or -1. @param {number} from */
    const nextWanted = from=>{
        for (let step = 0; step < count; step++)
        {
            const index = (from + step) % count;
            if (wanted(index))
            {
                return index;
            }
        }
        return -1;
    };
    /** Those wanted from `first` on that one request's bytes reach. @param {number} first */
    const reached = first=>{
        const start = block(first).offset;
        const end = start + requestBytes();
        const blocks = [];
        for (let index = first, before = -1; index < count; index++)
        {
            const { offset, packed } = block(index);
            // A neighbour by index may lie anywhere in a bottle an installation wrote.
            if (offset <= before || (index > first && offset + packed > end))
            {
                break;
            }
            before = offset;
            if (wanted(index))
            {
                asked[index] = 1;
                blocks.push({ index, offset, packed });
            }
        }
        return blocks;
    };

    return {
        /** Until there is nothing left to bring, no room, or `stop`. A failed request rejects. */
        async run(){
            let last = 0;
            for (let at = 0; ;)
            {
                await quiet();
                if (stopped || full())
                {
                    return;
                }
                while (at < order.length && !wanted(order[at]))
                {
                    at++;
                }
                if (at === order.length && readBlock >= 0)
                {
                    last = readBlock;
                    readBlock = -1;
                }
                const first = at < order.length ? order[at] : nextWanted(last);
                if (first < 0)
                {
                    return;
                }
                const blocks = reached(first);
                last = blocks[blocks.length - 1].index;
                await bring(blocks);
            }
        },
        /** The program read of block `index`. @param {number} index */
        read(index){
            readBlock = index;
            readAt = performance.now();
        },
        /** A read waits for a request of its own. */
        readWaits(){
            waiting++;
        },
        /** It waits no more. */
        readGoesOn(){
            waiting--;
            readAt = performance.now();
            woken();
        },
        stop(){
            stopped = true;
            woken();
        },
    };
}
