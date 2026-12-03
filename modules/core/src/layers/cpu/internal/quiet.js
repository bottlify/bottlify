/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Work that waits until no other executor holds what it loaded before the work
 * was asked for (`roadmap/mmu.md`, step 5): translated code keeps a frame's
 * delta in a local for as long as a region runs, so a frame taken from the
 * table is given back to the allocator only once every executor that was inside
 * a slice has ended it. Each executor's epoch word is odd inside a slice; one
 * that was even, or has moved on, holds nothing from before. Nothing is added
 * to an access, and nobody waits: the work runs at a later `settle`.
 *
 * @param {(executor: number) => number} epochOf  an executor's epoch word now
 * @param {number[]} others  the executors besides the one that asks
 */
export function createQuiet(epochOf, others){
    /** @type {{ held: [number, number][], work: () => void }[]} */
    let pending = [];
    /** Runs the pending work no executor holds back any longer. */
    const settle = ()=>{
        if (pending.length === 0)
        {
            return;
        }
        const ready = pending.filter(one=>one.held.every(([executor, epoch])=>
            epochOf(executor) !== epoch));
        if (ready.length === 0)
        {
            return;
        }
        pending = pending.filter(one=>!ready.includes(one));
        for (const one of ready)
        {
            one.work();
        }
    };
    return {
        /**
         * Runs `work` once every other executor inside a slice now has ended it:
         * at once where none is.
         *
         * @param {() => void} work
         */
        after(work){
            /** @type {[number, number][]} */
            const held = [];
            for (const executor of others)
            {
                const epoch = epochOf(executor);
                if (epoch % 2 !== 0)
                {
                    held.push([executor, epoch]);
                }
            }
            if (held.length === 0)
            {
                work();
                return;
            }
            pending.push({ held, work });
        },
        settle,
        /** How much work waits. */
        waiting: ()=>pending.length,
    };
}
