/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settled } from './settled.js';

/** Doom 3's demo from its start into a level, one executor, 512 MB: the second of the run, the
 * milliseconds of work and the regions made for the first time. The level opens at 60 s. */
const DOOM_3 = [
    [5, 110, 395], [9, 1300, 863], [10, 1852, 1144], [13, 3919, 1443], [16, 4471, 1746],
    [19, 6148, 1947], [20, 8251, 1989], [23, 10436, 2133], [26, 11502, 2621], [28, 12632, 2852],
    [30, 13709, 3083], [34, 15375, 3359], [37, 17494, 3491], [39, 19761, 3553], [41, 21910, 3656],
    [44, 23998, 3765], [46, 26149, 3777], [47, 28369, 3780], [49, 30595, 3783], [50, 32787, 3791],
    [52, 34977, 3792], [60, 36949, 5189], [64, 37483, 5561], [72, 39120, 5780], [80, 41329, 5803],
    [87, 43422, 5826], [94, 45522, 5844], [101, 47640, 5850], [107, 49680, 5855],
    [115, 51776, 5863], [121, 53838, 5864], [128, 55879, 5873], [135, 57916, 5876],
    [142, 60132, 5879], [149, 62251, 5883], [158, 64438, 5886], [166, 66561, 5887],
];

test('a program is settled once its load is over, not in a pause of it, though code still comes',
    ()=>{
        const settled = new Settled();
        const seconds = DOOM_3.filter(([, work, made])=>settled.at(work, made, 10000))
            .map(([second])=>second);
        assert.ok(seconds[0] > 70, `settled at ${seconds[0]} s, the level just open`);
        assert.ok(seconds[0] < 150, `settled at ${seconds[0]} s`);
        assert.equal(seconds.at(-1), DOOM_3.at(-1)?.[0], 'and stays so');
    });

test('a program that loads again is not settled', ()=>{
    const settled = new Settled();
    assert.equal(settled.at(0, 1000, 100), false);
    assert.equal(settled.at(200, 1010, 100), true);
    assert.equal(settled.at(210, 1200, 100), false);
    assert.equal(settled.at(409, 1200, 100), false);
    assert.equal(settled.at(410, 1210, 100), true);
});
