/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OPENGL32 in Rust, recorded and played as a program has it, answers seeded programs of every call
 * it exports as the one in JavaScript does: two games' calls stopped it that no test made.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { calledAlike } = await import('./calls-alike.fixture.js');

/** Where they may part, and why; how many programs ended by each is told. */
const ALLOWED = /** @type {const} */ ([
    [/^gl(Readn?Pixels|CopyPixels|CopyTex\w+)\(.*: error 0x0 \| 0x50[26]$/,
        'JavaScript reads where nothing is to be read: no buffer chosen, no whole framebuffer'],
    [/^glReadn?Pixels\(.* 0x8227, .*: error 0x500 \| 0x0$/,
        'JavaScript reads no red and green, a format since 3.0'],
    [/^glReadn?Pixels\(.* 0x(1902|1901|84f9), .*: error 0x50[02] \| 0x0$/,
        'JavaScript reads no depth of the window, and neither a stencil, a loss Rust says'],
    [/^glTex(ture)?(Sub)?Image\dD\(.* 0x(1902|84f9), .*: error 0x0 \| 0x50[02]$/,
        'JavaScript takes depths for an image of colours, which is an error'],
    [/^glTextureStorage2D\(0x3, .*: error 0x0 \| 0x502$/,
        'JavaScript gives a rectangle levels, which is an error'],
    [/^glGetCompressedTex\w*Image(ARB)?\(.*: error 0x0 \| 0x502$/,
        'blocks let go of once they are on the device are not read back (docs/core/limits)'],
    [/^gl(GetTexImage|ClearTexImage)\(.*: error 0x0 \| 0x50[12]$/,
        'an image of no size is kept as none'],
    [/^glGet(n|ture)?Tex\w*Image\(\w+, 0x[1-3], .*: (error 0x50[12] \| 0x0|memory .*)$/,
        'a level that fits no chain is a loss, and there is none to read'],
    [/^glGetTexture\w*Image\(\w+, 0x0, .*: error 0x502 \| 0x0$/,
        'a format is not judged for an image of no size'],
    [/^gl(Compressed)?TexImage2D\(0x84f5, .*: error 0x50[012] \| 0x0$/,
        'no rectangle is kept for the name 0'],
    [/^glReadn?Pixels\(\w+, \w+, (0x0, \w+|\w+, 0x0), .*: memory/,
        'JavaScript writes where no pixels are asked for'],
    [/^glCompressedTexImage2D\(0x(806f|8c1a|de0), .*: error 0x0 \| 0x50[02]$/,
        'JavaScript takes blocks of two dimensions for a volume, an array and a line'],
    [/^glMultiDraw\w+\(.*: error 0x0 \| 0x505$/, 'more in a list than it holds'],
    [/^glCopyTex(Sub)?Image2D\(0x(de0|8c1a), .*: error 0x0 \| 0x500$/,
        'JavaScript copies rows into a line or an array, which is an error'],
    [/^glTex(Sub)?Image1D\(.*: error 0x50[012] \| 0x0$/,
        'a line\'s image in a list is not kept: a loss Rust says'],
    [/: error 0x506 \| 0x0$/,
        'JavaScript finds a framebuffer of the formats since 3.0 not whole'],
    [/^gl(Named)?RenderbufferStorage(Multisample)?\(.*: error 0x500 \| 0x0$/,
        'JavaScript has no renderbuffers of the formats since 3.0'],
    [/^glSecondaryColorPointer(EXT)?\(0x3, 0x8(368|d9f), .*: error 0x500 \| 0x0$/,
        'JavaScript takes no packed secondary colours'],
    [/^gl(ArrayElement|(Multi)?Draw\w+Indirect)\(.*(RangeError|: error 0x0 \| 0x501)/,
        'an array\'s element past the end of memory'],
]);

test('seeded programs are answered alike by the two', { timeout: 300_000 }, async t=>{
    const { unlike, made, good, names, taken, ended } = await calledAlike({ programs: 300,
        calls: 400, allowed: ALLOWED });
    t.diagnostic(`${made} calls of ${names} functions, ${good} with no error, ${taken} functions`
        + ` taken; ended: ${JSON.stringify([...ended])}`);
    assert.deepEqual(unlike, []);
    assert.ok(made > 100_000 && good > 40_000 && taken > 650, 'they are programs still');
});
