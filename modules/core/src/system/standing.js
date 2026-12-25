/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether what a link's calls are for stands: a process still being made cannot take a key,
 * and one coming down has nobody to take it, though its link answers through both.
 *
 * A handler made by `told` runs while it stands. Before, its calls are kept and run in their
 * order as it comes to stand; after, they do nothing, as told to a closed link (`tellOpen`).
 */
export function createStanding(){
    /** @type {'made' | 'stands' | 'gone'} */
    let phase = 'made';
    /** @type {{ run: () => any, resolve: (value: any) => void, reject: (e: unknown) => void }[]} */
    let kept = [];
    /** @param {(...args: any[]) => any} handler @param {any[]} args @returns {Promise<any>} */
    const keep = (handler, args)=>new Promise((resolve, reject)=>{
        kept.push({ run: ()=>handler(...args), resolve, reject });
    });
    return {
        /**
         * @template {any[]} A @template R
         * @param {(...args: A) => R} handler
         * @returns {(...args: A) => R | Promise<Awaited<R> | undefined> | undefined}
         *     a call kept answers, or fails, as it is run
         */
        told: handler=>(...args)=>{
            if (phase === 'stands')
            {
                return handler(...args);
            }
            return phase === 'gone' ? undefined : keep(handler, args);
        },
        /** It stands: what was told it while it was made is run, before anything told later. */
        stands(){
            for (let at = 0; at < kept.length; at++)
            {
                const { run, resolve, reject } = kept[at];
                try
                {
                    resolve(run());
                }
                catch (e){
                    reject(e);
                }
            }
            kept = [];
            phase = 'stands';
        },
        /** It is gone, or was never made. */
        gone(){
            phase = 'gone';
            kept.forEach(({ resolve })=>resolve(undefined));
            kept = [];
        },
    };
}
