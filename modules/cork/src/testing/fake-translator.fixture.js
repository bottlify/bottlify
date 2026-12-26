/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A translator a test answers for: the batches posted to it, and the word it sends back.
 * @param {Int32Array} [progress]
 * @returns {{ adapter: import('../runtime/translator.js').WorkerAdapter, batches: any[],
 *     say: (data: any) => void, terminated: () => boolean }}
 */
export function fakeTranslator(progress = undefined){
    /** @type {(data: any) => void} */
    let heard = ()=>{};
    /** @type {any[]} */
    const batches = [];
    let terminated = false;
    return {
        batches,
        say: data=>heard(data),
        terminated: ()=>terminated,
        adapter: {
            post(message, transfer){
                if (message.ready === true)
                {
                    setTimeout(()=>heard({ ready: true, indexed: !!progress, progress }), 0);
                    return;
                }
                batches.push({ ...message, transfer });
            },
            onMessage(listener){ heard = listener; },
            onLost(){},
            terminate(){ terminated = true; },
        },
    };
}
