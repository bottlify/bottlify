/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker's uncaught error told with its stack. The thread that made the worker is given the
 * error's message alone, and the stack is gone with the worker: so the error is caught here, at
 * the worker's scope, and thrown again as one whose message is the whole text. It goes the way
 * every loss of a worker goes already, with nothing new to listen for. Thrown from a task of its
 * own: a stack run out has unwound by then, and there is room to write.
 *
 * The first import of each worker's entry. `cork/src/runtime/last-words.js` is the same file, for
 * its translators: cork is a package of its own (`last-words.test.js` holds the two together).
 */

/** The name of an error thrown again: `Uncaught in a worker: ...` at the thread it reaches. */
const NAME = 'in a worker';

/** The lines of a stack told: JavaScriptCore keeps a hundred frames of one run out. */
const LINES = 24;

/** V8's stack begins with the name and message, JavaScriptCore's has the frames alone.
 * @param {any} error @returns {string} */
function textOf(error){
    if (error === null || typeof error !== 'object')
    {
        return String(error);
    }
    const head = `${error.name ?? 'Error'}: ${error.message ?? ''}`;
    const stack = String(error.stack ?? '').split('\n').slice(0, LINES).join('\n');
    return stack.startsWith(head) ? stack : `${head}\n${stack}`;
}

/** Thrown in a task, for the thread that made the worker. @param {string} text */
function throwAgain(text){
    const last = new Error(text);
    last.name = NAME;
    throw last;
}

/** @param {any} scope  a worker's */
export function tellLastWords(scope){
    /** What a promise nobody waited for refused with last: no end of the worker, and maybe why
     * it comes to one. */
    let unheard = '';
    scope.addEventListener('unhandledrejection', (/** @type {any} */ event)=>{
        unheard = textOf(event.reason);
    });
    scope.addEventListener('error', (/** @type {any} */ event)=>{
        // Thrown again already, or one with nothing to say of itself: a script not loaded.
        if (event.error === undefined || event.error === null || event.error.name === NAME)
        {
            return;
        }
        event.preventDefault();
        scope.setTimeout(throwAgain, 0, textOf(event.error)
            + (unheard === '' ? '' : `\nand refused before it, unheard: ${unheard}`));
    });
}

// Node's workers have no events of their own, and tell the stack themselves.
if (typeof globalThis.addEventListener === 'function')
{
    tellLastWords(globalThis);
}
