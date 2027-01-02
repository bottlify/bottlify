/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread asleep by itself on another executor (`sched-rust/sleeps.rs`) is ended by another: what
 * is given from then on is for somebody alive, before its executor knows of it too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Word } from '../cpu/internal/executor-channel.js';
import { wordsAt } from '../../system/placed-words.js';
import * as guestCode from '../win32/kernel32/sync-guest.js';
import { schedKernelOf } from './internal/sched-kernel.js';
import { TIMEOUT, postedKernel } from './posted.fixture.js';

const ASLEEP = 2;
const WAIT = 9;

for (const [name, which, give] of /** @type {const} */ ([['an event', 0, 'set'],
    ['a semaphore', 4, 'release']]))
{
    test(`one asleep for ${name} is ended: the next signal is for the living`, ()=>{
        const kernel = postedKernel(guestCode);
        const { places, posts, sync, objects, threads, answers, table } = kernel;
        const [giver, thread, living] = threads;
        posts.serves(WAIT, 'wait', 0x1000, ()=>{});
        // Somebody waited for it before: it has a place.
        answers.wait(living, { which });
        sync.stopWaiting(living);
        living.state = 'ready';
        thread.seat = { place: places.seat / 4 };
        let rung = 0;
        const sleeper = sync.sleeper(thread, ()=>rung++);
        const record = wordsAt({ memory: places.memory, at: places.record,
            count: Word.SLEEPER + 1 });
        record[Word.TRAP] = WAIT;
        record[Word.ARGUMENTS] = which * 4 + 4;
        record[Word.ARGUMENTS + 2] = -1;
        record[Word.SLEEPER] = sleeper.place;
        const rust = schedKernelOf(places.memory);
        const falls = ()=>rust.answers(places.ring / 4, places.record / 4 + Word.THREAD) === ASLEEP;

        // Alive, it is given what comes.
        assert.ok(falls());
        answers[give](giver, { which, n: 1 });
        assert.deepEqual([rung, rust.sleeps_on(sleeper.place)], [1, 0]);
        assert.equal(rust.sleep_ends(places.ring / 4, sleeper.place), 1);
        assert.equal(answers.poll(living, { which }), TIMEOUT);

        assert.ok(falls());
        assert.equal(objects[which].waiters.count, 1);
        sync.sleeperEnded(sleeper);
        assert.equal(objects[which].waiters.count, 0);
        assert.equal(rust.sleeps_on(sleeper.place), 0, 'its executor finds it over');
        assert.ok(!falls(), 'it asks once more before it knows, and is not put to sleep');
        answers[give](giver, { which, n: 1 });
        assert.equal(answers.poll(living, { which }), 0);
        assert.equal(rust.sleep_ends(places.ring / 4, sleeper.place), 0);
        assert.ok(!falls(), 'nor once it has looked');
        assert.equal(rung, 1);
        sync.unsleeper(sleeper);
        table.settle();
        kernel.close();
    });
}
