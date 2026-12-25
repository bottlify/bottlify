/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What reaches an executor's worker while it runs guest code, and by which way. The ring lies in
 * shared memory and is read by a pump, with no turn of the event loop. The rest comes by the event
 * loop alone, whose every turn is a promise the browser makes: a turn is given while something is
 * due (`turnDue`), and seldom otherwise. Whoever adds a message puts it in one of the two.
 */
export const ARRIVES = Object.freeze({
    /** The process's words to it, taken by the pump. */
    ring: Object.freeze(['translator.cancel', 'translator.lend', 'translator.recall',
        'worker.diagnostics']),
    /** By the event loop, each with what says it is due. */
    loop: Object.freeze({
        'translator-port': 'a loan told on the ring whose port is not here (`owed`)',
        'a translator\'s answer': 'the runtime\'s translators (`answersDue`)',
        'a module compiled by the browser': 'the runtime\'s compiles (`answersDue`)',
        'an answer of the store': 'the asks out across the link (`asksOut`)',
        'a report put off to the slice\'s end': 'the reports owed (`asksOut`)',
    }),
});

/** How often the ring is read, and a turn given while one is due, by an executor that runs on. */
export const LOOK_MS = 4;
/** How often a turn is given with nothing due: the net for what nobody announced. */
export const TURN_MS = 100;

/** Whether a turn of the event loop is to be given. @param {boolean} due
 * @param {number} sinceMs  since the last one */
export const turnDue = (due, sinceMs)=>due || sinceMs >= TURN_MS;

/**
 * Throws where the worker answers a message of the process's that is not among the ring's.
 * @param {Record<string, Record<string, unknown>>} handlers  as its side of the link has them
 */
export function checkArrivals(handlers){
    const answered = Object.entries(handlers).flatMap(([target, methods])=>
        Object.keys(methods).map(method=>`${target}.${method}`));
    const unknown = answered.filter(name=>!ARRIVES.ring.includes(name));
    const gone = ARRIVES.ring.filter(name=>!answered.includes(name));
    if (unknown.length > 0 || gone.length > 0)
    {
        throw new Error(`executor: ${[...unknown.map(name=>`${name} is not in ARRIVES`),
            ...gone.map(name=>`${name} of ARRIVES is answered by nobody`)].join('; ')}`);
    }
}
