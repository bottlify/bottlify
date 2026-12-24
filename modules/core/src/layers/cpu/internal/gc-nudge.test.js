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
    const look = (/** @type {number} */ ms)=>{
        clock += ms;
        timers[0].work();
        return made.length / 4;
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
        const runtime = { collectTranslators: ()=>{
            besides++;
        } };
        askedBeside(runtime);
        assert.equal(look(2000), 0);
        assert.equal(look(8000), 1);
        assert.equal(besides, 1);
        assert.ok(made.every(({ byteLength })=>byteLength === 0), 'let go at once');
        // A little code is no load, a megabyte is, and so is a run's worth of it let go.
        madeCode(1000);
        assert.equal(look(2000), 1);
        madeCode(1 << 20);
        assert.equal(look(2000), 2);
        assert.equal(look(2000), 2);
        releasedCode(33 << 20);
        assert.equal(made.length, 8, 'no nudge of its own beside the asks');
        assert.equal(look(2000), 3);
        // One that draws: after the next frame, or at once where none was shown meanwhile.
        collectOften(10_000, { framed: true, needed: true, every });
        frameShown();
        assert.equal(look(10_000), 3);
        frameShown();
        assert.equal(made.length, 16);
        look(2000);
        assert.equal(look(10_000), 5);
        refuses = true;
        look(10_000);
        assert.equal(besides, 6);
        // One that took as long as a collection does is the last of its ask.
        refuses = false;
        slow = 1.5;
        const before = made.length;
        look(10_000);
        assert.equal(made.length - before, 1);
        slow = 0;
        refuses = true;
        const { asked, refused } = collectionsAsked();
        assert.deepEqual({ asked, refused }, { asked: 6, refused: 1 });
        collectOften(0, { needed: true, every });
        refuses = false;
        const last = made.length;
        look(60_000);
        assert.equal(made.length, last, 'the period set to 0 ends it');
    }
    finally
    {
        globalThis.ArrayBuffer = Real;
        performance.now = now;
    }
});
