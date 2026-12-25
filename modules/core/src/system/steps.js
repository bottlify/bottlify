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
 * takes them, for a routine run below a record or in another's frame. `wide`: the
 * step is handed RAX whole, a bigint, where a 64-bit routine answers an address.
 *
 * @typedef {{ entry: number, args: number[], thread?: any, stackAtRest?: number,
 *     registers?: Record<string, number>, wide?: boolean }} GuestCall
 */

/**
 * Steps: a generator that yields a guest call, is handed back what it returned
 * (EAX, signed), and returns the host call's answer. One that waits on something
 * besides the guest yields its promise: what is left of it runs through promises.
 *
 * @typedef {Generator<GuestCall | Promise<any>, any, any>} Steps
 */

/**
 * What a call's step is handed: the dword it returned, or of a `wide` one the
 * quadword, whose high half comes beside it.
 *
 * @param {GuestCall} call @param {number} low @param {number} [high]
 */
export const answerOf = (call, low, high = 0)=>(call.wide
    ? BigInt(high >>> 0) << 32n | BigInt(low >>> 0) : low);

/** @param {any} value @returns {value is Promise<any>} */
export const isPromise = value=>typeof value?.then === 'function';

/**
 * Runs steps through promises: each guest call through `callGuest`, awaited. What
 * comes before the first call runs at once, on the registers and the thread of the
 * handler that began them, and the call once its caller is parked: it names its thread.
 *
 * @param {Steps} steps
 * @param {(call: GuestCall) => Promise<number> & { high?: number }} callGuest
 * @param {Promise<any>} [waited]  What steps begun elsewhere are waiting on.
 * @returns {Promise<any>}
 */
export async function stepsThroughPromises(steps, callGuest, waited){
    let next = waited ? steps.next(await waited) : steps.next();
    await null;
    while (!next.done)
    {
        const step = next.value;
        if (isPromise(step))
        {
            next = steps.next(await step);
            continue;
        }
        const answer = callGuest(step);
        const low = await answer;
        next = steps.next(answerOf(step, low, answer.high));
    }
    return next.value;
}
