/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-rooms - where a batch's bytes are made: its module, and the functions a
 * translation worker hands over, in ranges of the run's memory lent for the batch.
 * They are compiled, published and stored from there, and the range goes back once
 * no put reads it. An array of its own is made only where the run gives no range.
 */

/** @typedef {import('../emit/workspace.js').WorkspaceRun} WorkspaceRun */

/** The least and the most a batch is lent ahead, as what a job makes is only known after:
 * the rest of one that needs more goes into arrays of its own. */
const LENT_LEAST = 512 << 10;
const LENT_MOST = 4 << 20;

/** @type {boolean | undefined} */
let compiles;

/** Whether this engine compiles a module where it lies in shared memory: an engine
 * may refuse it, and is asked once, with an empty module in a range just lent.
 * @param {Uint8Array} range */
function compilesShared(range){
    if (compiles === undefined)
    {
        const bytes = range.subarray(0, 8);
        bytes.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
        try
        {
            compiles = new WebAssembly.Module(
                /** @type {Uint8Array<any>} */ (bytes)) instanceof WebAssembly.Module;
        }
        catch {
            compiles = false;
        }
    }
    return compiles;
}

/**
 * Takes pieces of the range a worker's batch was lent, one after another. `needed`
 * counts those that did not fit too, so the next batch's range holds them.
 *
 * @param {Uint8Array | null | undefined} range
 */
export function piecesOf(range){
    const room = {
        needed: 0,
        /** @param {number} length @returns {Uint8Array} */
        take(length){
            const at = room.needed;
            room.needed = Math.ceil((at + length) / 8) * 8;
            return range && at + length <= range.length
                ? range.subarray(at, at + length) : new Uint8Array(length);
        },
    };
    return room;
}

/**
 * The ranges one runtime lends its batches.
 *
 * @param {WorkspaceRun | null} run
 * @param {(reason: string) => void} refused  told why a range was not to be had
 */
export function createBatchRooms(run, refused){
    /** By where each begins: its end, and the puts still reading it.
     * @type {Map<number, { end: number, reads: Promise<unknown>[] }>} */
    const lent = new Map();
    /** The bytes the last batches needed and their jobs, each batch weighing less than the
     * next. Begun as eight jobs of 32 KiB: the first batch of a run can be its largest. */
    let made = 8 * (32 << 10), making = 8;

    /** @param {number} length @returns {Uint8Array | null} */
    const lend = length=>{
        if (run === null || typeof SharedArrayBuffer !== 'function'
            || !(run.memory.buffer instanceof SharedArrayBuffer) || compiles === false)
        {
            return null;
        }
        try
        {
            const at = run.place(length);
            const range = new Uint8Array(run.memory.buffer, at, length);
            if (!compilesShared(range))
            {
                run.give(at);
                refused('the engine does not compile from shared memory');
                return null;
            }
            lent.set(at, { end: at + length, reads: [] });
            return range;
        }
        catch (e){
            refused(String(e));
            return null;
        }
    };
    /**
     * Gives a range back after this turn, in which its batch is published, and after the
     * puts of what lies in it. Not sooner: a batch published can have another emitted
     * before its own module is read.
     * @param {Uint8Array} range
     */
    const giveBack = ({ byteOffset: at })=>{
        queueMicrotask(async()=>{
            await Promise.all(lent.get(at)?.reads ?? []);
            lent.delete(at);
            try
            {
                /** @type {WorkspaceRun} */ (run).give(at);
            }
            catch (e){
                // A run closed meanwhile took its ranges with it.
                refused(String(e));
            }
        });
    };
    return {
        /** Room for a module made on this thread and published in this turn.
         * @param {number} length @returns {Uint8Array} */
        here(length){
            const range = lend(length);
            if (range === null)
            {
                return new Uint8Array(length);
            }
            giveBack(range);
            return range;
        },
        /** A range for a worker's batch: twice what the last ones needed a job, as one
         * region can make ten times another's bytes.
         * @param {number} jobs */
        forBatch: jobs=>lend(Math.min(LENT_MOST,
            Math.max(LENT_LEAST, Math.ceil(2 * jobs * made / making)))),
        /** The worker's answer is here: what its batch needed in all.
         * @param {Uint8Array | null | undefined} range @param {number} jobs
         * @param {number | undefined} needed */
        answered(range, jobs, needed){
            if (needed)
            {
                made = made * 0.75 + needed;
                making = making * 0.75 + jobs;
            }
            if (range)
            {
                giveBack(range);
            }
        },
        /** A put reads `bytes` until `done` settles. @param {Uint8Array} bytes
         * @param {Promise<unknown>} done */
        readUntil(bytes, done){
            for (const [at, { end, reads }] of lent)
            {
                if (bytes.buffer instanceof SharedArrayBuffer
                    && bytes.byteOffset >= at && bytes.byteOffset < end)
                {
                    reads.push(done);
                }
            }
        },
        /** Ranges out now. */
        lent: ()=>lent.size,
    };
}
