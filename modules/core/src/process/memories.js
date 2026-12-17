/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from '../system/byte-range.js';
import { openAccount } from '@bottlify/cellar';
import { claimRunHolder, releaseRunHolder } from '../layers/cache/account.js';

/**
 * A process can exhaust either the machine's account or the pages backing
 * the run. Recognise the latter before crossing to a different JS realm.
 * @param {unknown} error
 */
export const memoryRefused = error=>roomDenied(error)
    || /** @type {{ code?: unknown } | null} */ (error)?.code === 'MACHINE_MEMORY';

/**
 * memories - each process's part of the machine's memory and the tab's, held on a holder
 * of its own and given back whole when it is gone. A process is a space of the run's
 * memory: the frames it held come back by Cellar as its space ends.
 */

/**
 * @param {Record<string, any>} deps  the parts of the process it works on, by the names
 *     `app.js` gives them
 */
export function processMemories(deps){
    const { options } = deps;
    /** @param {number} holder */
    const tabView = holder=>openAccount(options.memoryBudget.tab, { holder });
    /**
     * Each process's holder, and whether the run claimed it (a process started
     * in a worker holds what its parent claimed for it).
     *
     * @type {Map<any, { holder: number, own: boolean }>}
     */
    const holderOf = new Map();
    /**
     * A holder of the run's accounts for a new process. With every one held
     * the process is refused: sharing the run's holder would count it on the
     * run, and its end would give nothing back.
     */
    const claimHolder = ()=>{
        const holder = claimRunHolder(options.memoryBudget);
        if (holder < 0)
        {
            throw new Error('process: every holder of the machine\'s memory is held,'
                + ' one per process running');
        }
        return holder;
    };
    /**
     * Everything a process held of both accounts given back.
     *
     * @param {number} holder
     */
    const dropHolder = holder=>releaseRunHolder(options.memoryBudget, holder);
    /**
     * Only the tab has a per-process charge. The CPU takes the tables
     * and frames from the machine as they are placed.
     * @param {number} holder
     */
    const roomForProcess = holder=>{
        if (!tabView(holder).take(PROCESS_ENGINE_BYTES, 'engine'))
        {
            throw Object.assign(new Error(
                `tab: no room for the process engine (${PROCESS_ENGINE_BYTES} bytes)`),
            { code: 'MACHINE_MEMORY' });
        }
    };
    /**
     * A machine disposed: what its process held given back, where the run claimed its
     * holder (a process in a worker of its own: its parent, in another thread, does).
     *
     * @param {any} gone
     */
    const processGone = gone=>{
        const held = holderOf.get(gone);
        holderOf.delete(gone);
        if (held !== undefined && held.own)
        {
            dropHolder(held.holder);
        }
    };

    return {
        claimHolder, dropHolder, holderOf, processGone,
        roomForProcess,
    };
}

/**
 * What a process costs the tab past its guest's memory and its translations,
 * while it stands: its layers' state on the JavaScript heap, its translator's
 * arena, its buffers (`roadmap/decisions.md` A245).
 */
const PROCESS_ENGINE_BYTES = 32 << 20;
