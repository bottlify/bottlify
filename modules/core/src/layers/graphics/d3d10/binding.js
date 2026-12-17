/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A publisher may still own a guest count cell after the last Release.
// Its callback belongs to this process even when the object is a proxy.
export const AFTER_UNBIND = Symbol('afterUnbind');

/** @param {any} object */
export function dropBinding(object){
    if (object && object.bound > 0 && --object.bound === 0)
    {
        object.unbound?.();
        const settled = object[AFTER_UNBIND];
        if (settled)
        {
            object[AFTER_UNBIND] = undefined;
            settled();
        }
    }
}
