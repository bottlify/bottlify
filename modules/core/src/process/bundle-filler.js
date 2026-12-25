/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the program reads is weighed over so long, and looked at so often. */
const WEIGHED_MS = 1000;
const LOOK_MS = 250;
/**
 * Bytes a second the program reads from which on it loads: between a game in play, which reads
 * its sound and what comes into sight, and a level that takes all it can get. Chosen, not
 * measured in a game. A filler beside a load shared its line and its thread: 96 MB behind
 * 256 MB of other files took 10.8 s for 7.3 (200 Mbit, 30 ms).
 */
export const LOADING_BYTES = 4 << 20;

/** @typedef {{ index: number, offset: number, packed: number }} Asked */

/**
 * `absent`: neither here nor on its way; `requestBytes`: how much to ask for at once; `full`:
 * nowhere to keep more; `taken`: the bytes the program has read; `loading`: how many a second
 * make a load; `order`: what comes first.
 *
 * @typedef {{ count: number, block: (index: number) => { offset: number, packed: number },
 *     absent: (index: number) => boolean, bring: (blocks: Asked[]) => Promise<void>,
 *     requestBytes: () => number, full: () => unknown, taken: () => number,
 *     loading?: () => number, order?: number[] }} FillerDeps
 */

/**
 * Brings in the blocks nobody asked for, a request at a time, while the program does not load:
 * first what the last run asked for (`order`), then what follows the program's last read, round
 * the whole bundle. Each block is asked for once.
 *
 * @param {FillerDeps} deps
 */
export function createFiller({ count, block, absent, bring, requestBytes, full, taken,
    loading = ()=>LOADING_BYTES, order = [] })
{
    const asked = new Uint8Array(count);
    let stopped = false;
    let waiting = 0;
    /** What had been read when, the last second's and one from before it. */
    const looks = [{ at: performance.now(), bytes: taken() }];
    /** Where the program read last since the filler looked, -1 where nowhere. */
    let readBlock = -1;
    /** @type {(() => void) | null} */
    let wake = null;
    const woken = ()=>{
        wake?.();
        wake = null;
    };

    /** Whether the program loads, as it stands now: not known before a second is weighed. */
    const loads = ()=>{
        const at = performance.now();
        const bytes = taken();
        looks.push({ at, bytes });
        while (looks.length > 2 && looks[1].at <= at - WEIGHED_MS)
        {
            looks.shift();
        }
        const [{ at: since, bytes: before }] = looks;
        return at - since < WEIGHED_MS || (bytes - before) / (at - since) * 1000 >= loading();
    };
    const standsAside = ()=>!stopped && (waiting > 0 || loads());
    /** Settles once the program neither waits for a read nor loads, or the filler is stopped. */
    const idle = async()=>{
        while (standsAside())
        {
            /** @type {any} */
            let timer;
            await /** @type {Promise<void>} */ (new Promise(resolve=>{
                wake = resolve;
                if (waiting === 0)
                {
                    timer = setTimeout(resolve, LOOK_MS);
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
                await idle();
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
        },
        /** A read waits for a request of its own. */
        readWaits(){
            waiting++;
        },
        /** It waits no more. */
        readGoesOn(){
            waiting--;
            woken();
        },
        stop(){
            stopped = true;
            woken();
        },
    };
}
