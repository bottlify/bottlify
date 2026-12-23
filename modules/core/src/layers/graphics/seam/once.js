/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `make` builds, made when first asked for: a process that never calls a library
 * never makes its seam. `made` answers it only when made, for a report that must not
 * make one.
 *
 * @template T
 * @param {() => T} make
 * @returns {(() => T) & { made: () => T | null }}
 */
export function once(make){
    /** @type {T | null} */
    let value = null;
    let done = false;
    const get = ()=>{
        if (!done)
        {
            done = true;
            value = make();
        }
        return /** @type {T} */ (value);
    };
    return Object.assign(get, { made: ()=>value });
}
