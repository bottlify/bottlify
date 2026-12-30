/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** thread-kinds - a thread of a node run by what it does: by the name it was opened with. */

/** The run's first thread's name among those of its workers. */
export const MAIN = 'main';

/** @param {string} name */
export const kindOf = name=>(name === MAIN ? 'engine' : name.startsWith('executor') ? 'executor'
    : name.startsWith('fake-graphics-worker') ? 'graphics'
        // What compiles functions ahead is the translator's too, and let go of as it is.
        : name.startsWith('translator') || name.startsWith('ahead') ? 'translator' : name);
