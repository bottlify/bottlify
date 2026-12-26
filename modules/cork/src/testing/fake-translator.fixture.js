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

/**
 * The worker that compiles functions ahead (`openAhead`), a test's to answer for: what it was
 * asked, each with the word sent back, and how many were opened and ended.
 * @returns {{ open: () => Promise<import('../runtime/translator.js').WorkerAdapter>,
 *     asked: { module: WebAssembly.Module, ahead: string[],
 *         say: (compiledAhead: number, aheadError?: string) => void }[],
 *     lose: () => void, workers: { opened: number, ended: number } }}
 */
export function fakeCompiler(){
    /** @type {any[]} */
    const asked = [];
    const workers = { opened: 0, ended: 0 };
    /** @type {(why: string) => void} */
    let lost = ()=>{};
    return {
        asked, workers, lose: ()=>lost('gone'),
        open: async()=>{
            workers.opened++;
            /** @type {(data: any) => void} */
            let heard = ()=>{};
            return {
                post({ compile, module, ahead }){
                    compile === undefined || asked.push({ module, ahead,
                        say: (/** @type {number} */ compiledAhead, aheadError = '')=>
                            heard({ compile, compiledAhead, aheadError }) });
                },
                onMessage(listener){ heard = listener; },
                onLost(listener){ lost = listener; },
                terminate(){ workers.ended++; },
            };
        },
    };
}
