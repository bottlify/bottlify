/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL_BLOCK, GL_BOUND, GL_DOUBT, GL_POINTERS, GL_PROOFS, GL_REPEATS, GL_RINGS, SHADOW }
    from './block.js';

test('no two words of an OpenGL context\'s block are one, and all lie before its proofs', ()=>{
    // A device's block goes on where an OpenGL context's proofs are: a word added past the ring's
    // own for both lay among them, and an argument proved was in doubt again.
    const { END, TEXTURES, ...bound } = GL_BOUND;
    const { CALL, ...doubt } = GL_DOUBT;
    /** @type {[string, number][]} */
    const words = [['CALL', CALL], ['GL_RINGS', GL_RINGS],
        ...['COMMANDS', 'COMMAND_BYTES', 'COMMAND_HEAD'].map(name=>
        /** @type {[string, number]} */ ([name, /** @type {any} */ (SHADOW)[name]])),
        ...[GL_BLOCK, doubt, GL_REPEATS, bound].flatMap(part=>Object.entries(part))];
    const at = new Map();
    for (const [name, offset] of words)
    {
        assert.equal(at.get(offset), undefined, `${name} at ${offset}`);
        at.set(offset, name);
        assert.ok(offset % 4 === 0 && offset < TEXTURES, `${name} at ${offset}`);
    }
    assert.ok(TEXTURES < END && GL_POINTERS.AT >= END);
    assert.ok(GL_POINTERS.AT + GL_POINTERS.COUNT * GL_POINTERS.WORDS * 4 <= GL_PROOFS);
});
