/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a handler does after something it waited for: at once when there was
 * no wait, and after one as the call of the thread it was answering when the
 * wait began.
 *
 * A handler that waited has let its thread go: by the time it goes on, the
 * thread the host reads as the caller is whichever ran last, on a machine of
 * several executors one that is not the caller's at all. A message sent then
 * is sent from that thread - to the caller's own window across threads, and
 * waits for the caller to dispatch it, which is waiting here. So the caller is
 * read when the wait begins and named again when it ends (`host.answering`).
 *
 * @param {{ callerThread?: () => unknown,
 *     answering?: <T>(thread: unknown, fn: () => T) => T }} host
 * @returns {(value: any, then: (answer: any) => any, failed?: (e: any) => any) => any}
 *     `failed`: what it does where the wait failed
 */
export function afterWait(host){
    return (value, then, failed)=>goOn(host, value, then, failed);
}

/**
 * `afterWait` for a function that is handed its host at each call.
 *
 * @param {Parameters<typeof afterWait>[0]} host @param {any} value
 * @param {(answer: any) => any} then @param {(e: any) => any} [failed]
 */
export function goOn(host, value, then, failed){
    return typeof value?.then === 'function' ? stepAfter(host, value, then, failed) : then(value);
}

/**
 * The caller of the call being answered, taken before it waits: what it is given runs as that
 * caller's. For a handler of many waits, each step after one that asks who called.
 *
 * @param {Parameters<typeof afterWait>[0]} host
 * @returns {<T>(step: () => T) => T}
 */
export function asCaller(host){
    const thread = host.callerThread?.() ?? null;
    const { answering } = host;
    return step=>(thread !== null && answering ? answering(thread, step) : step());
}

/**
 * `afterWait` where there is a wait: apart, since what its step keeps is made on entry,
 * and most answers are here already.
 *
 * @param {Parameters<typeof afterWait>[0]} host
 * @param {Promise<any>} value @param {(answer: any) => any} then
 * @param {((e: any) => any) | undefined} failed
 */
function stepAfter(host, value, then, failed){
    const resumed = asCaller(host);
    return value.then(answer=>resumed(()=>then(answer)),
        failed && ((/** @type {any} */ e)=>resumed(()=>failed(e))));
}
