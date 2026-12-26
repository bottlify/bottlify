/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeLoadWindow, describeOpening, openingOf } from './run-opening.mjs';

/** Seconds made of stretches, `[seconds, frames a second, files a second]` each.
 * @param {number[][]} stretches */
function run(...stretches){
    const seconds = [{ at: 0, frames: 0, files: 0 }];
    for (const [length, frames, files] of stretches)
    {
        for (let n = 0; n < length; n++)
        {
            const last = seconds[seconds.length - 1];
            seconds.push({ at: last.at + 1000, frames: last.frames + frames,
                files: last.files + files });
        }
    }
    return seconds;
}

test('a program began to play once it opened no more files and its frames came', ()=>{
    const seconds = run([20, 9, 100], [15, 0, 0], [40, 5, 200], [30, 24, 0]);
    const opening = openingOf(seconds);
    assert.equal(opening?.at, 76_000, 'not at the still stretch in the load, which has no frame');
    assert.equal(opening?.after, 24);
    assert.match(describeOpening(seconds, opening), /BEGAN TO PLAY at 76 s .*: 24\.0 frames a second/);
    assert.match(describeOpening(seconds, opening), /5\.3 before, of its load and no speed$/);
});

test('a file opened in play now and then, and a long frame, are play still', ()=>{
    const seconds = run([50, 5, 200], [12, 20, 0], [1, 20, 60], [6, 20, 0], [2, 0, 0], [20, 20, 0]);
    assert.equal(openingOf(seconds)?.at, 51_000);
});

test('of several loads the last one ends where the program began to play', ()=>{
    assert.equal(openingOf(run([20, 5, 100], [30, 60, 0], [40, 5, 100], [30, 24, 0]))?.at, 91_000);
});

test('a run that loads to its end, or shows too little of its play, tells of none', ()=>{
    for (const seconds of [run([60, 5, 100]), run([60, 5, 100], [6, 24, 0]), run([60, 0, 0])])
    {
        assert.equal(openingOf(seconds), null);
        assert.match(describeOpening(seconds, null), /NOT TOLD.*no speed of it$/);
    }
    assert.equal(openingOf([]), null);
    assert.match(describeOpening([], null), /not measured$/);
});

test('the one who runs it may name the line it opens by', ()=>{
    const opening = openingOf(run([30, 5, 100], [30, 24, 100]), { at: 30_200, line: 'map loaded' });
    assert.equal(opening?.at, 31_000);
    assert.match(opening?.by ?? '', /"map loaded"/);
});

test('a profile ended by a loading screen that looked like play is no profile of the load', ()=>{
    const whole = run([20, 9, 100], [15, 5, 0], [40, 5, 200], [30, 24, 0]);
    const early = openingOf(whole.slice(0, 33));
    assert.equal(early?.at, 21_000, 'the stretch in the middle, as told while it lasted');
    assert.match(describeLoadWindow(early?.at ?? null, openingOf(whole)),
        /NOT THE LOAD, it ended by 21 s, and the program began to play at 76 s/);
    const late = openingOf(whole.slice(0, 87));
    assert.match(describeLoadWindow(late?.at ?? null, openingOf(whole)), /the whole load, to 76 s/);
    assert.match(describeLoadWindow(null, null), /NOT THE LOAD/);
});

test('an engine that does not publish the files opened is told of, not the program', ()=>{
    const seconds = run([50, 5, 200], [30, 24, 0]).map(({ at, frames })=>({ at, frames }));
    assert.equal(openingOf(seconds), null);
    assert.match(describeOpening(seconds, null), /not measured: this engine does not publish/);
    const opening = openingOf(seconds, { at: 50_200, line: 'map loaded' });
    assert.equal(opening?.at, 51_000, 'a line of the program\'s own needs no files');
    assert.match(describeOpening(seconds, opening), /BEGAN TO PLAY at 51 s/);
});

test('a run that opened no file begins to play where frames flow, not by its loading screen', ()=>{
    // Doom 3's, its files counted in another process: a burst, and one or two a second.
    const loads = run([4, 40, 0], [2, 1200, 0], [30, 1, 0], [8, 3, 0]);
    assert.equal(openingOf(loads), null);
    assert.equal(openingOf(run([4, 40, 0], [2, 1200, 0], [30, 1, 0], [20, 40, 0]))?.at, 37_000);
});
