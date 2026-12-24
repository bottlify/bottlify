/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedBeside, collectOften, collectionsAsked, frameShown, madeCode, releasedCode,
    runsJavaScriptCore, runsV8 } from './gc-nudge.js';

const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15'
    + ' (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const CHROME_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15'
    + ' (KHTML, like Gecko) CriOS/141.0.0.0 Mobile/15E148 Safari/604.1';
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
    + ' (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const EDGE = `${CHROME} Edg/141.0.0.0`;
const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

test('JavaScriptCore is told by the agent: Safari and every iOS browser, not Blink', ()=>{
    assert.equal(runsJavaScriptCore(SAFARI), true);
    assert.equal(runsJavaScriptCore(CHROME_IOS), true);
    assert.equal(runsJavaScriptCore(CHROME), false);
    assert.equal(runsJavaScriptCore(EDGE), false);
    assert.equal(runsJavaScriptCore(FIREFOX), false);
    assert.equal(runsJavaScriptCore('Node.js/22'), false);
});

test('V8 is told by the agent: Blink and node, and no engine that is not known', ()=>{
    assert.deepEqual([CHROME, EDGE, 'Node.js/24'].map(agent=>runsV8(agent)), [true, true, true]);
    assert.deepEqual([SAFARI, CHROME_IOS, FIREFOX, ''].map(agent=>runsV8(agent)),
        [false, false, false, false]);
    assert.equal(runsV8(), true, 'this node');
});

test('JavaScriptCore is told by its errors\' mark, whatever the agent says', ()=>{
    const marked = Object.assign(new Error(), { sourceURL: 'here.js' });
    assert.equal(runsJavaScriptCore('Bun/1.5.0', marked), true);
    assert.equal(runsJavaScriptCore('Bun/1.5.0', new Error()), false);
});

test('a thread asks for collections on JavaScriptCore alone: by its period, by a load, after a'
    + ' frame where it draws', ()=>{
    const { ArrayBuffer: Real } = globalThis;
    const { now } = performance;
    let clock = 0;
    let refuses = false;
    /** What making one takes. */
    let slow = 0;
    /** @type {ArrayBuffer[]} */
    const made = [];
    /** @type {{ work: () => void, ms: number }[]} */
    const timers = [];
    let held = 0;
    const every = (/** @type {() => void} */ work, /** @type {number} */ ms)=>{
        timers.push({ work, ms });
        held++;
        return { unref: ()=>held-- };
    };
    /** What a look `ms` on asked with: how many buffers. @param {number} ms */
    const look = ms=>{
        const before = made.length;
        clock += ms;
        timers[0].work();
        return made.length - before;
    };
    performance.now = ()=>clock;
    // Of a length a test may make: what is asked for is seen by its being let go.
    globalThis.ArrayBuffer = /** @type {any} */ (class extends Real {
        constructor(){
            if (refuses)
            {
                throw new RangeError('no room');
            }
            super(64);
            clock += slow;
            made.push(this);
        }
    });
    try
    {
        collectOften(10_000, { needed: false, every });
        assert.equal(timers.length, 0, 'nothing on any other engine');
        collectOften(0, { needed: true, every });
        assert.equal(timers.length, 0, 'nothing with a period of 0');
        collectOften(10_000, { needed: true, every });
        collectOften(10_000, { needed: true, every });
        assert.deepEqual(timers.map(({ ms })=>ms), [2000]);
        assert.equal(held, 0, 'and it holds no process');
        let besides = 0;
        /** @type {number[]} */
        const rows = [];
        const runtime = { collectTranslators: (/** @type {number} */ times)=>{
            besides++;
            rows.push(times);
        } };
        askedBeside(runtime);
        assert.equal(look(2000), 0);
        assert.equal(look(8000), 1, 'one in play');
        assert.equal(besides, 1);
        // A little code is no load, a megabyte is, and so is a run's worth of it let go.
        madeCode(1000);
        assert.equal(look(2000), 0);
        madeCode(1 << 20);
        assert.equal(look(2000), 4, 'a row in a load');
        assert.equal(look(2000), 0);
        releasedCode(33 << 20);
        assert.equal(made.length, 5, 'no nudge of its own beside the asks');
        // One that took as long as a collection does ends the row.
        slow = 1.5;
        assert.equal(look(2000), 1);
        slow = 0;
        // One that draws: one after the next frame, or a row at once where none was shown.
        collectOften(10_000, { framed: true, needed: true, every });
        frameShown();
        assert.equal(look(10_000), 0);
        const before = made.length;
        frameShown();
        frameShown();
        assert.equal(made.length - before, 1);
        assert.equal(look(2000), 0);
        assert.equal(look(10_000), 4);
        assert.ok(made.every(({ byteLength })=>byteLength === 0), 'each let go at once');
        refuses = true;
        look(10_000);
        assert.equal(besides, 6);
        assert.deepEqual(rows, [1, 4, 4, 1, 4, 4]);
        assert.deepEqual(collectionsAsked(), { everyMs: 10_000, refused: 1,
            load: { asked: 3, ms: 1.5, longestMs: 1.5 }, play: { asked: 2, ms: 0, longestMs: 0 } });
        collectOften(0, { needed: true, every });
        refuses = false;
        assert.equal(look(60_000), 0, 'the period set to 0 ends it');
    }
    finally
    {
        globalThis.ArrayBuffer = Real;
        performance.now = now;
    }
});
