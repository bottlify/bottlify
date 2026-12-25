/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the host's stack says of an error the engine could not go past: its top frames, and whose
 * calls spent the stack where it ran out - the program's, nested in translated code, or a
 * function of the engine's that calls itself.
 */

/** The frames told, and looked at for one that comes again. */
const FRAMES = 8;

/** A frame of WebAssembly, as V8 and as JavaScriptCore write one. */
const isWasm = (/** @type {string} */ frame)=>/wasm-function|wasm:\/\/|\[wasm code\]/.test(frame);

/**
 * An error's top frames, innermost first, without the name and message V8 begins with.
 *
 * @param {any} error @returns {string[]}
 */
export function topFrames(error){
    const lines = String(error?.stack ?? '').split('\n').map(line=>line.trim());
    // V8's frames begin with `at`, after a message of any number of lines; JavaScriptCore's are
    // all of its stack.
    const v8 = lines.filter(line=>line.startsWith('at '));
    return (v8.length > 0 ? v8 : lines.filter(line=>line !== '')).slice(0, FRAMES);
}

/** Whether the error is the host's stack run out, in any engine's words. @param {any} error */
export const isStackSpent = error=>error instanceof RangeError
    && /call stack|too much recursion/i.test(error.message);

/**
 * The frame of the engine's that comes again with no translated code between: it calls itself,
 * straight or through others. Null where none does.
 *
 * @param {string[]} frames
 */
export function ownRecursion(frames){
    let from = 0;
    for (let at = 0; at < frames.length; at++)
    {
        if (isWasm(frames[at]))
        {
            from = at + 1;
        }
        else if (frames.slice(from, at).includes(frames[at]))
        {
            return frames[at];
        }
    }
    return null;
}

/**
 * Why a slice could not go on, after the place it stopped at.
 *
 * @param {any} error
 */
export function hostFailure(error){
    const frames = topFrames(error);
    const again = isStackSpent(error) ? ownRecursion(frames) : null;
    const why = !isStackSpent(error) ? ''
        : again !== null ? `the engine's own code calls itself without end (${
            again.replace(/^at /, '')}), and no setting helps: `
            : frames.some(isWasm) ? 'translated code\'s nested calls (callDepth) overran this'
                + ' thread\'s native stack; the engine measures callDepth at start, a run may name'
                + ' a lower one: '
                : 'whose calls spent this thread\'s native stack its top frames do not say: ';
    return `${why}the host said: ${error.name}: ${error.message} ${
        frames.length > 0 ? `at ${frames.map(frame=>frame.replace(/^at /, '')).join(' < ')}`
            : 'with no stack'}`;
}
