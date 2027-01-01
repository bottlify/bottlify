/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What waits for a thread that a host call has sent into guest code: another call into the guest
 * on it, and the answer of a host call it is in. Sent elsewhere at once, it never ran what it was
 * sent to, and whoever waited for that waited for ever: `exit`, its thread sent to an atexit
 * handler, lost it to a script engine's late word to its site.
 */

import { KeptList } from '../../../system/kept-list.js';

/**
 * @typedef {{ call: any, answers: boolean, by: string, go: () => void }} Later
 *     `call`: the host call the thread was in as it was asked; `answers`: it is that call's answer,
 *     and goes once the thread is back in it
 */

/**
 * @param {{ hostCalls: (thread: any) => KeptList<any>,
 *     callbackFrames: (thread: any) => KeptList<any>,
 *     divergence?: (api: string, detail: string, kind?: string) => void }} how
 */
export function createLaterCalls({ hostCalls, callbackFrames, divergence }){
    /** One that asked for a thread which is gone, or went on without it. @param {Later} one
     * @param {any} thread @param {string} why */
    const dropped = (one, thread, why)=>{
        if (!one.answers)
        {
            divergence?.(one.by, `a call into the program on ${thread.name} was not made: ${why}`,
                'loss');
        }
    };
    return {
        /** Whether `thread` is off in guest code a host call sent it to, or about to be.
         * @param {any} thread */
        isOff: thread=>thread.awaitingHost !== true && hostCalls(thread).count > 0
            && callbackFrames(thread).count > 0,
        /** Whether the answer of `call` finds its thread off so, or in a later call of its own.
         * @param {any} thread @param {any} call */
        isBusy: (thread, call)=>call !== undefined && (hostCalls(thread).last() !== call
            || thread.awaitingHost !== true && callbackFrames(thread).count > 0),
        // cold: two calls into the guest on one thread at once, and so the two below.
        /** @param {any} thread @param {string} by @param {() => void} go */
        call(thread, by, go){
            (thread.laterCalls ??= new KeptList()).push({
                call: hostCalls(thread).last(), answers: false, by, go });
        },
        /** One whose thread has left the call is nobody's answer.
         * @param {any} thread @param {any} call @param {() => void} go */
        answer(thread, call, go){
            hostCalls(thread).has(call) && (thread.laterCalls ??= new KeptList()).push({
                call, answers: true, by: call.name, go });
        },
        /** The next that can go, as the thread waits in a host call: first come, first gone.
         * @param {any} thread */
        next(thread){
            const later = thread.laterCalls;
            if (later === undefined || thread.awaitingHost !== true)
            {
                return;
            }
            const inside = hostCalls(thread).last();
            for (let at = 0; at < later.count; at++)
            {
                const one = later.items[at];
                if (!one.answers || one.call === inside)
                {
                    later.drop(at, 1);
                    one.go();
                    return;
                }
            }
        },
        /** `call` was left by a jump of the thread's own: nothing asked under it is wanted.
         * @param {any} thread @param {any} call */
        left(thread, call){
            const later = thread.laterCalls;
            for (let at = (later?.count ?? 0) - 1; at >= 0; at--)
            {
                const one = later.items[at];
                if (one.call === call)
                {
                    later.drop(at, 1);
                    dropped(one, thread, `${call.name} was left by a jump`);
                }
            }
        },
        /** @param {any} thread */
        ended(thread){
            const { laterCalls } = thread;
            for (let left = laterCalls?.count ?? 0; left > 0; left--)
            {
                dropped(laterCalls.pop(), thread, 'the thread ended first');
            }
        },
    };
}
