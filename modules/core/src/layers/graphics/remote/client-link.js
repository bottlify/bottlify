/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createLinkMemory, linkBytes, linkMemoryAt } from '@bottlify/cellar';
import { linkSide } from '../../../system/run-link.js';

/**
 * @typedef {import('@bottlify/cellar').MemoryHandle} Run
 * @typedef {import('@bottlify/cellar').Link} Link
 * @typedef {(detail: string) => void} Report
 * @typedef {Pick<import('./connect.js').Connection, 'lost' | 'refused' | 'late'>} Listener
 */

const SHAPE = { capacity: 16 << 10, stash: 4096 };

/**
 * The run owns the link across both workers. Stop rendering before the
 * process's ranges go back, then give back the link after the process ends.
 *
 * @param {Run} run @param {Link} graphics @param {number} id
 */
export async function placeGraphicsClient(run, graphics, id){
    const at = run.place(linkBytes(SHAPE), { name: 'link' });
    try
    {
        createLinkMemory({ ...SHAPE, memory: run.memory, at });
        await graphics.call('graphics', 'client', [id, at]);
    }
    catch (e){
        run.give(at);
        throw e;
    }
    return { at, forget: ()=>graphics.call('graphics', 'forget', [id]),
        release: ()=>run.give(at) };
}

/**
 * A process draws on this link. Only the run's own link receives frames
 * and acknowledges them. Remember a device lost before the first root.
 *
 * @param {Run} run @param {number} at @param {Report} lost
 */
export function joinGraphicsClient(run, at, lost){
    /** @type {Set<Listener>} */
    const listeners = new Set();
    /** @type {Parameters<Listener['lost']> | null} */
    let failure = null;
    const handlers = { display: {
        /** @param {Parameters<Listener['lost']>} args */
        lost(...args){
            failure = args;
            for (const listener of listeners)
            {
                listener.lost(...args);
            }
        },
        /** @param {string} message */
        late(message){
            for (const listener of listeners)
            {
                listener.late(message);
            }
        },
        /** @param {string} message @param {number} seen */
        refused(message, seen){
            for (const listener of listeners)
            {
                listener.refused(message, seen);
            }
        },
    } };
    const side = linkSide({ handlers, lost });
    const link = side.open(run.link(linkMemoryAt(run.memory, at).b, side.handlers));
    const serving = link.serve().catch(e=>lost(String(e)));
    return {
        link, handlers,
        /** @param {Listener} listener */
        listen(listener){
            listeners.add(listener);
            if (failure)
            {
                listener.lost(...failure);
            }
            return ()=>listeners.delete(listener);
        },
        async close(){
            link.close();
            await serving;
            await link.whenReleased();
            listeners.clear();
        },
    };
}
