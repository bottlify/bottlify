/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Throws at a wait for another thread made inside a section of a space's frames (`standing`,
 * modules/core/src/system/sections.js), in every test of core and the workers it starts
 * (`tools/run/test-stages.mjs` loads it). A frame goes only once every thread has left its
 * section, so such a wait and a thread in want of room each stood for the other: 10 s, then a
 * texture lost or bytes written under their reader.
 *
 *     node --import ../cork/src/testing/workspace.preload.js
 *         --import ../../tools/checks/section-waits.preload.mjs --test <files>
 *
 * A wait is known by the functions on its stack. Those listed here may stand there, each with
 * why; `open` is one nobody has shown to be safe, listed so that no other joins it.
 */

import { standing } from '../../modules/core/src/system/sections.js';

/** @type {{ by: string, why: string }[]} */
export const ALLOWED = [
    { by: 'lockOwned', why: 'a lock\'s holder waits for no frame to go' },
    { by: 'restoreRun', why: 'a frame being read back by another thread, which has its page' },
    { by: 'waitBusy', why: 'a frame being written or read by another thread, which has its page' },
    { by: 'peerMarks', why: 'a test\'s own: its peer marks frames to go, and waits for none' },
    { by: 'askSystem', why: 'open: a process asks the run\'s thread across its link' },
    { by: 'askPlace', why: 'open: a process asks the run\'s keeper for room across its link' },
    { by: 'settleThread', why: 'open: a thread taken off another executor before a host call' },
    { by: 'readBack', why: 'a child asks the run\'s thread, which answers it in every wait of its'
        + ' own (`process/beside.js`), and needs no frame to go for it' },
    { by: 'dropCommitted', why: 'as `readBack`: the run\'s keeper lets go of what a child wrote' },
];

/** The entry a stack is allowed by, or null. @param {string} stack */
export const allowedBy = stack=>ALLOWED.find(({ by })=>
    new RegExp(`^\\s*at (?:[\\w$]+\\.)*${by} `, 'm').test(stack)) ?? null;

const { wait } = Atomics;
/** @param {any} words @param {number} index @param {any} value @param {number} [timeout] */
Atomics.wait = (words, index, value, timeout)=>{
    if (standing.sections > 0 && timeout !== 0)
    {
        const { stackTraceLimit } = Error;
        Error.stackTraceLimit = 40;
        const error = new Error('a wait for another thread inside a section of a space\'s frames:'
            + ' outside it, or its pages pinned first (tools/checks/section-waits.preload.mjs)');
        Error.stackTraceLimit = stackTraceLimit;
        if (allowedBy(error.stack ?? '') === null)
        {
            // Said as well as thrown: a catch on the way would hide it.
            console.error(error);
            process.exitCode = 1;
            throw error;
        }
    }
    return wait(words, index, value, timeout);
};
