/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A translator lent as a pool lends one, which says it is ready and then holds
 * every batch it is given: busy for as long as a test wants.
 */
export function heldTranslator(){
    /** @type {any[]} */
    const held = [];
    /** @type {((data: any) => void) | null} */
    let answer = null;
    /** @type {((reason: string) => void) | null} */
    let lost = null;
    return {
        held,
        ready: ()=>answer?.({ ready: true }),
        lose: ()=>lost?.('gone'),
        /** Answers a batch as it says. @param {any} data */
        answer: data=>answer?.(data),
        /** Answers the last batch with none. */
        fail: ()=>answer?.({ id: held.at(-1).id, message: 'failed' }),
        adapter: {
            post: (/** @type {any} */ message)=>{
                if (message?.ready !== true)
                {
                    held.push(message);
                }
            },
            onMessage: (/** @type {(data: any) => void} */ handler)=>{
                answer = handler;
            },
            onLost: (/** @type {(reason: string) => void} */ handler)=>{
                lost = handler;
            },
            terminate: ()=>{},
        },
    };
}
