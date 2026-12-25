/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes a frame being recorded may hold, with what was let go of beside it, before it is
 * sent in its middle, one rule for every API. A choice between a frame split, which costs a
 * submit, and what is held: a frame of 690 draws holds 1 MB, and uniform pages must fit a small
 * run's cache. In bytes, not commands: a 1 MB buffer written again for each draw is held each time.
 */
export const RECORDING_BYTES = 32 << 20;
/** What a command of a recording weighs with its records. */
export const COMMAND_BYTES = 640;

/**
 * Where a renderer leaves the sending of a recording that held its fill, and the root's caller
 * takes it, once.
 */
export function createFilled(){
    /** @type {Promise<any> | null} */
    let sending = null;
    return {
        /** @param {Promise<any>} sent */
        leave: sent=>{
            sending = sent;
        },
        /** @returns {Promise<any> | null} */
        take: ()=>{
            const sent = sending;
            sending = null;
            return sent;
        },
    };
}

/**
 * What a played root does with a batch that filled a recording: it is spent once that is on the
 * queue. The calls after it wait in the ring, where a shader still compiling let them all be
 * recorded.
 *
 * @param {{ spent: (buffer: ArrayBufferLike, give: () => void) => void }} played
 * @param {() => Promise<any> | null | undefined} filled  the recording's sending, asked once
 * @returns {(buffer: ArrayBufferLike, give: () => void) => void}  its `spent`
 */
export function spentOnceSent(played, filled){
    /** Apart, as what it closes over would be made at every batch.
     * @param {Promise<any>} sent @param {ArrayBufferLike} buffer @param {() => void} give */
    const spentAfter = (sent, buffer, give)=>{
        // Whatever became of it: a batch never given back stops the ring for good.
        const spent = ()=>played.spent(buffer, give);
        sent.then(spent, spent);
    };
    return (buffer, give)=>{
        const sent = filled();
        sent ? spentAfter(sent, buffer, give) : played.spent(buffer, give);
    };
}
