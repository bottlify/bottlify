/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A publisher may still own a guest count cell after the last Release.
// Its callback belongs to this process even when the object is a proxy.
export const AFTER_UNBIND = Symbol('afterUnbind');

/** What an object nothing binds any more is told. @param {any} object */
export function leftUnbound(object){
    object.unbound?.();
    const settled = object[AFTER_UNBIND];
    if (settled)
    {
        object[AFTER_UNBIND] = undefined;
        settled();
    }
}

/** @param {any} object */
export function dropBinding(object){
    if (object && object.bound > 0 && --object.bound === 0)
    {
        leftUnbound(object);
    }
}

/**
 * The hidden counts views are bound with; none named, each keeps its own.
 *
 * @param {readonly any[] | null | undefined} views
 * @param {ArrayLike<number> | null | undefined} counts
 */
export const countsSet = (views, counts)=>{
    const count = views?.length ?? 0;
    for (let index = 0; index < count; index++)
    {
        views?.[index]?.setInitialCount?.(counts?.[index] ?? 0xffffffff);
    }
};
