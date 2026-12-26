/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a process's thread and one of its executors in a worker of its own
 * share beside their link (Cellar's `link.js`, its word calls): the process
 * asks for a slice (a word call of its budget, answered with what the slice
 * retired and how it ended), and the executor asks back for every trap it
 * reaches (a word call of the value written to the port, answered with
 * `Said` flags) and every fault it takes (a value call, the record). The
 * handlers are the process's, Win32 and the kernel, run there over the
 * executor's registers.
 */

import { doorbellBytes } from '@bottlify/cellar';

/**
 * An executor's state, Cellar words (`openWords`) both threads open. `EPOCH` counts its runs of
 * guest code, odd while one is on - a slice, not a trap's wait in it - which the write watch reads
 * (`write-clock.js`). `RETIRED` is what the slice out has retired so far. `PLAYS` is the processor
 * it plays, one more than its number, while not its own (the kernel trades them), else zero, set
 * between slices. `EMITTED` is the milliseconds its translator emitted on its own thread: what a
 * pool lending it a worker reads as a want. `GIVEN` is when the process gave it the slice
 * (`stampUs`).
 */
export const Word = Object.freeze({ EPOCH: 0, RETIRED: 1, PLAYS: 2, EMITTED: 3, STOPPED: 4,
    GIVEN: 5, INTERPRETED: 6, MODULES: 7, TRANSLATED: 8, EXITS: 9 });
export const STATE_WORDS = 10;

/**
 * The words that say what an executor's own interpreters and translator did since it opened, each
 * running on past 2^32 from zero: instructions interpreted, modules made, microseconds spent
 * translating on its thread, and its code's leaves for the runtime. A frame's record is told by
 * them why it was long (`work` in `executor.js`).
 */
export const WORK_WORDS = Object.freeze(/** @type {number[]} */ ([Word.INTERPRETED,
    Word.MODULES, Word.TRANSLATED, Word.EXITS]));

/**
 * Says in word `at` that it is now: microseconds on the clock every thread shares, in 31 bits.
 * A plain store, which the message sent after it publishes: an atomic one of a number past 2^30
 * makes two objects. @param {Int32Array} view @param {number} at
 */
export const stampUs = (view, at)=>{
    view[at] = Math.floor((performance.timeOrigin + performance.now()) * 1000 % 2 ** 31);
};
/** Microseconds since `stampUs`, whole for half an hour; never less than none, as two threads'
 * clocks may differ by some. @param {Int32Array} view @param {number} at */
export const sinceUs = (view, at)=>Math.max(0,
    Math.floor((performance.timeOrigin + performance.now()) * 1000 % 2 ** 31) - view[at] | 0);

/**
 * The link itself wakes a worker waiting for an answer, so the acknowledgement
 * has to travel outside the closed link.
 * @param {ReturnType<typeof import('@bottlify/cellar').openWords>} words
 */
export function signalStopped(words){
    words.store(Word.STOPPED, 1);
    words.wake(Word.STOPPED);
}

/** The bits of a reply's flags or a slice's end: the executor halted, its turn is to end, the
 * process's handler took the fault, a fault no handler took ended the slice. */
export const Said = Object.freeze({ HALTED: 1, STOPPED: 2, CLAIMED: 4, FAULTED: 8 });

/** Each way's ring of an executor's link: a fault's record, many times over. */
export const LINK_BYTES = 64 * 1024;

/**
 * The page file's names of a space's frames begin with this: `space`, the page of the run's
 * memory its frames' state lies at.
 *
 * @param {number} space
 */
export const framesPrefix = space=>`frames/${space}/`;

/**
 * An executor's calls of its frames' page file, which is the process's, as numbers of a fixed
 * schema (Cellar's `methods`): the space, the frame, its generation, and its page's place
 * and length. A name for each would be garbage on both sides at every fault.
 */
export const FRAME_CALLS = Object.freeze({ frames: {
    evict: { args: /** @type {('f64' | 'u32')[]} */ (['u32', 'u32', 'u32', 'f64', 'u32']),
        answer: /** @type {'u32'} */ ('u32') },
    restore: { args: /** @type {('f64' | 'u32')[]} */ (['u32', 'u32', 'u32', 'f64', 'u32']),
        answer: /** @type {'u32'} */ ('u32') },
    drop: { args: /** @type {('f64' | 'u32')[]} */ (['u32', 'u32', 'u32']),
        answer: /** @type {'void'} */ ('void') },
} });

/**
 * How long a side looks at its doorbell before it sleeps on it, in ms: the
 * other side mostly answers within microseconds, and a sleeping thread's wake
 * costs tens of them on a loaded machine - two a slice, two a host call.
 */
export const SPIN_MS = 0.05;

/**
 * How long a side looks while the host has a core to spare (`lookFor`): an
 * answer slept through comes a wake later, some 100 us on a loaded machine,
 * and costs the answering side a notify. A render thread's frame on a stand,
 * two executors on four cores, took 5.25 ms looking 1 ms against 5.49 looking
 * 0.05; three executors on the same cores, 7.24 against 6.59: with no core to
 * spare the looking side holds one the process's own executor wants.
 */
export const SPARE_SPIN_MS = 1;

/**
 * The threads beside the executors' slices that keep a core of the host busy:
 * the process's own executor, which answers them, and the graphics worker.
 */
export const BUSY_BESIDE = 2;

/**
 * The bounds, in microseconds, an executor counts its waits for the process's
 * answers by (`answerWaits` in its account): how many a look of each length
 * before the sleep would have caught.
 */
export const ANSWER_BOUNDS_US = Object.freeze([10, 25, 50, 100, 200, 500, 1000, 5000]);

/** The words of a Cellar doorbell's place: all Cellar's, whichever of them it uses. */
const DOORBELL_WORDS = doorbellBytes() / 4;
/**
 * The words of the process's bell, as indices of its Cellar words: a Cellar
 * doorbell (the count of turns rung first), and past its place whether an
 * executor may go on with its thread past a slice (`goOn`, `hold` in
 * `executor.js`), the executors with a slice out (`lookFor`), how often a program's thread rang
 * to have what it wrote taken (`FILLED`), and the traps it rings by, 0 for none (`FILLS`).
 */
export const Bell = Object.freeze({ RUNG: 0, GO_ON: DOORBELL_WORDS, RUNNING: DOORBELL_WORDS + 1,
    FILLED: DOORBELL_WORDS + 2, FILLS: DOORBELL_WORDS + 3 });
export const FILL_TRAPS = 8;
export const BELL_WORDS = DOORBELL_WORDS + 3 + FILL_TRAPS;

/**
 * Whether a trap only rings the process's bell: an executor answers it where it stands.
 *
 * @param {import('@bottlify/cellar').Words} bell @param {number} id
 */
export const ringsBell = (bell, id)=>{
    for (let at = 0; at < FILL_TRAPS; at++)
    {
        const trap = bell.load(Bell.FILLS + at);
        if (trap === 0 || trap === id)
        {
            return trap !== 0;
        }
    }
    return false;
};

/**
 * How long a wait looks before it sleeps, asked as each wait begins:
 * `SPARE_SPIN_MS` while the slices out and the threads beside them
 * (`BUSY_BESIDE`) leave one of the host's `processors` free, and `SPIN_MS`
 * when they do not - or when the host does not say how many it has.
 *
 * @param {import('@bottlify/cellar').Words | null} bell  the process's bell's words
 *     (`Bell.RUNNING`)
 * @param {number | undefined} processors  the host's (`navigator.hardwareConcurrency`)
 * @returns {() => number}
 */
export function lookFor(bell, processors){
    if (bell === null || processors === undefined || !(processors > 0))
    {
        return ()=>SPIN_MS;
    }
    return ()=>(bell.load(Bell.RUNNING) + BUSY_BESIDE < processors
        ? SPARE_SPIN_MS : SPIN_MS);
}
