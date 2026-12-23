/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Work that calls the guest back step by step, written once and run two ways:
 * by the bridge in the slice the work began in (`bridge.drive`), or through
 * promises here.
 */

/**
 * One guest call a step asks for; `stackAtRest` and `registers` as `callGuest`
 * takes them, for a routine run below a record or in another's frame.
 *
 * @typedef {{ entry: number, args: number[], thread?: any, stackAtRest?: number,
 *     registers?: Record<string, number> }} GuestCall
 */

/**
 * Steps: a generator that yields a guest call, is handed back what it returned
 * (EAX, signed), and returns the host call's answer. One that waits on something
 * besides the guest yields its promise: what is left of it runs through promises.
 *
 * @typedef {Generator<GuestCall | Promise<any>, any, any>} Steps
 */

/** @param {any} value @returns {value is Promise<any>} */
export const isPromise = value=>typeof value?.then === 'function';

/**
 * Runs steps through promises: each guest call through `callGuest`, awaited.
 *
 * @param {Steps} steps
 * @param {(call: GuestCall) => Promise<number>} callGuest
 * @param {Promise<any>} [waited]  What steps begun elsewhere are waiting on.
 * @returns {Promise<any>}
 */
export async function stepsThroughPromises(steps, callGuest, waited){
    // Begun once the handler has returned and its caller is parked, as a
    // handler's promise always began: a step's guest call names its thread.
    let returned = await (waited ?? null);
    for (;;)
    {
        const next = steps.next(returned);
        if (next.done)
        {
            return next.value;
        }
        returned = await (isPromise(next.value) ? next.value : callGuest(next.value));
    }
}
