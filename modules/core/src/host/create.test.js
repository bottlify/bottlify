/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whenDetached } from './create.js';

/**
 * A canvas in a shadow tree. Deliver mutations as the browser does, apart
 * from the clock that decides when to let go.
 * @param {import('node:test').TestContext} t
 */
function rig(t){
    let clock = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', ()=>clock);
    const armed = t.mock.method(globalThis, 'setTimeout');
    const targets = new Set();
    let changed = ()=>{};
    class Observer {
        /** @param {() => void} tell */
        constructor(tell){
            changed = tell;
        }
        /** @param {object} target */
        observe(target){
            targets.add(target);
        }
        disconnect(){
            targets.clear();
        }
    }
    const page = { defaultView: { MutationObserver: Observer } };
    const parent = { parentNode: page };
    const shadow = { host: { parentNode: parent } };
    const canvas = { isConnected: true, ownerDocument: page, parentNode: shadow };
    let gone = 0;
    const stop = whenDetached(canvas, ()=>gone++);
    /** @param {number} ms */
    const advance = ms=>{
        clock += ms;
        t.mock.timers.tick(ms);
    };
    /** @param {boolean} connected */
    const connect = connected=>{
        canvas.isConnected = connected;
        changed();
    };
    return { canvas, connect, advance, stop, targets, shadow, parent, changed, gone: ()=>gone,
        armed: ()=>armed.mock.callCount() };
}

test('a connected canvas needs no periodic look, even in a shadow tree', t=>{
    const r = rig(t);
    r.advance(60_000);
    assert.equal(r.armed(), 0);
    assert.ok(r.targets.has(r.shadow));
    assert.ok(r.targets.has(r.parent));
    r.stop();
    assert.equal(r.targets.size, 0);
});

test('a brief return between two removals starts a fresh ten seconds', t=>{
    const r = rig(t);
    r.connect(false);
    r.advance(9_000);
    r.connect(true);
    r.advance(1);
    r.connect(false);
    r.advance(6_000);
    r.changed();
    assert.equal(r.gone(), 0);
    r.advance(4_000);
    assert.equal(r.gone(), 1);
    assert.equal(r.targets.size, 0);
    r.advance(60_000);
    assert.equal(r.gone(), 1);
});

test('a canvas reused by another program retires both observation and deadline', t=>{
    const r = rig(t);
    r.connect(false);
    r.advance(5_000);
    r.stop();
    r.changed();
    r.advance(60_000);
    assert.equal(r.gone(), 0);
    assert.equal(r.targets.size, 0);
});

test('a return to a different tree just before expiry keeps the host', t=>{
    const r = rig(t);
    r.connect(false);
    r.advance(9_999);
    r.canvas.isConnected = true;
    r.advance(1);
    assert.equal(r.gone(), 0);
    r.connect(false);
    r.advance(10_000);
    assert.equal(r.gone(), 1);
});

test('a canvas that cannot say where it is is not watched', ()=>{
    let gone = 0;
    const stop = whenDetached({}, ()=>gone++);
    stop();
    assert.equal(gone, 0);
});
