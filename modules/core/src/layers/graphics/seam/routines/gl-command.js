/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * gl-command - the routine of an OpenGL call its thread's ring carries (`opengl/commands.js`), for
 * a process of either width: one record, whichever wrote it.
 */

import { GL_COMMANDS } from '../../opengl/commands.js';
import { GL_SIGNATURES } from '../../opengl/registry.js';
import { compiledAt } from '../../../../system/guest-code.js';
import { COMPILED } from '../gl-inguest.calls.js';
import { I386, functionWidth } from './assemble.js';
import { commandCode } from './command.js';

/**
 * The arguments, by their dword, a 64-bit process passes wider than a record keeps them: every
 * pointer or size but the ones the record copies from.
 *
 * @param {string} letters @param {readonly (number | undefined)[]} copied
 */
const widerThanKept = (letters, copied)=>{
    /** @type {number[]} */
    const wider = [];
    let word = 0;
    for (const letter of letters)
    {
        if ((letter === 'p' || letter === 'z') && !copied.includes(word))
        {
            wider.push(word);
        }
        word += letter === 'd' || letter === 'l' ? 2 : 1;
    }
    // cold: a routine is assembled once.
    return { wider, words: word };
};

/** What a routine leaves goes on to guest code of the call's own, where it has some. */
const FURTHER = /** @type {Record<string, import('../../../../system/guest-code.js').GuestFunction
    | undefined>} */ (COMPILED);

/**
 * Where the code has the displacement of its jump to the trap.
 *
 * @param {string} name @param {32 | 64} bits @param {Uint8Array} code
 */
export const trapJump = (name, bits, code)=>{
    const further = FURTHER[name]?.at(bits);
    return further?.host === undefined ? code.length - 4
        : code.length - further.code.length + further.host;
};

/**
 * @param {number} at @param {number} trap @param {string} name @param {32 | 64} [bits]
 * @returns {Uint8Array}
 */
export function glCommandCode(at, trap, name, bits = 32){
    const further = FURTHER[name]?.at(bits);
    if (!further)
    {
        return laidCode(at, trap, name, bits);
    }
    // One after the other: how long the first is hangs on neither address.
    const { length } = laidCode(at, trap, name, bits);
    const code = new Uint8Array(length + further.code.length);
    code.set(laidCode(at, at + length, name, bits));
    code.set(compiledAt(further, at + length, trap), length);
    return code;
}

/**
 * The part laid from the call's shape, which a call with more to it goes on from.
 *
 * @param {number} at @param {number} trap @param {string} name @param {32 | 64} [bits]
 */
export function laidCode(at, trap, name, bits = 32){
    // cold: with it.
    const shape = { ...GL_COMMANDS.COMMANDS[name], slot: GL_COMMANDS.commandSlot(name),
        thread: true };
    if (bits === 32)
    {
        return commandCode(at, trap, shape, I386);
    }
    const letters = GL_SIGNATURES[name].split(':')[1];
    const { wider, words } = widerThanKept(letters, [shape.pointer, shape.second]);
    if (words !== (shape.given ?? shape.args))
    {
        throw new Error(`opengl: ${name} takes ${words} dwords, its record `
            + (shape.given ?? shape.args));
    }
    // What a parameter holds already is not kept there: each call makes its record.
    // cold: with it.
    return commandCode(at, trap, { ...shape, repeats: undefined, below4: wider },
        functionWidth(letters));
}
