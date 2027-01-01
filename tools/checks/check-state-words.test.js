/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shared, wordsOwned } from './check-state-words.mjs';

/** @param {Record<string, string>} files */
const wrong = files=>shared(wordsOwned(files));

test('two names taken from the end of one are of one word, in whichever modules', ()=>{
    const files = {
        framebuffer: `const ONLY: usize = 40;
            const ATTACHED: usize = ONLY + 1;
            fn f(s: &mut State) { s[ONLY] = 0; s[ATTACHED..ATTACHED + 4].fill(0); }`,
        // The boxes are words by their step alone: no one indexes by the name.
        raster: 'pub const BOXES: usize = framebuffer::ONLY + 1;',
    };
    assert.equal(wrong(files).length, 1);
    assert.match(wrong(files)[0], /BOXES .41 to 41. and framebuffer::ATTACHED .41 to 44/);
    assert.deepEqual(wrong({ ...files,
        raster: 'pub const BOXES: usize = framebuffer::ATTACHED + 4;' }), []);
});

test('a name inside the words another is indexed by is shared, unless it is a part of it', ()=>{
    /** @param {string} index */
    const of = index=>wrong({ vao: `const EDGE: usize = 10; const INDEX: usize = ${index};
        fn f(s: &State) -> u32 { s[EDGE + 7] + s[INDEX] }` });
    assert.equal(of('13').length, 1);
    assert.deepEqual(of('EDGE + 3'), []);
    assert.deepEqual(of('18'), []);
});

test('a place made by a table\'s count is read, and one that is not read is an error', ()=>{
    const [, after] = wordsOwned({ texture: `const KINDS: [u32; 3] = [1, 2, 3];
        const AT: usize = 20; const AFTER: usize = AT + 2 * KINDS.len();
        fn f(s: &State) -> u32 { s[AT] + s[AFTER] }` });
    assert.equal(after.from, 26);
    assert.throws(()=>wordsOwned({ texture: `const AT: usize = of();
        fn f(s: &State) -> u32 { s[AT] }` }), /not read/);
});
