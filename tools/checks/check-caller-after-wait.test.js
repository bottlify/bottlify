/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedAfterWait } from './check-caller-after-wait.mjs';

/** @param {string} text */
const places = text=>askedAfterWait(text).map(({ line, what })=>`${line} ${what}`);

test('what runs after an await does not ask whose call it is', ()=>{
    assert.deepEqual(places(`const f = async host=>{
        const before = host.currentThread();
        await host.read();
        return before ?? host.currentThread();
    };`), ['4 currentThread']);
});

test('nor what a loop does, once a round of it has waited', ()=>{
    assert.deepEqual(places(`const f = async(host, all)=>{
        const [first] = [host.callerThread()];
        for (const one of all)
        {
            await host.addRef(one, host.callerThread());
        }
    };`), ['5 callerThread']);
});

test('nor what is handed to then, through the functions it calls', ()=>{
    assert.deepEqual(places(`const make = kernel32=>{
        const look = next=>{
            const settle = base=>(base === 0 ? look(next + 1) : base);
            return kernel32.LoadLibraryW.handler([next]).then(settle);
        };
        return look;
    };`), ['3 look (handler)']);
});

test('each call after a wait is a place, whatever they share; what a parameter is given is none', ()=>{
    assert.deepEqual(places(`const make = host=>{
        const fail = code=>{ host.setLastError(code); return 0; };
        const wait = (at, tell)=>{ fail(at); void host.read(at).then(tell); };
        return async path=>{
            const file = await host.open(path);
            if (!file) return fail(2);
            await wait(file);
            return file.size > 0 ? 1 : fail(5);
        };
    };`), ['6 fail (setLastError)', '7 wait (setLastError)', '8 fail (setLastError)']);
});

test('a caller taken before the wait, or named after it, is right', ()=>{
    assert.deepEqual(places(`const f = (host, bridge, entry)=>{
        const thread = host.callerThread();
        return host.read().then(()=>bridge.answering(thread, ()=>entry.handler([1])));
    };
    const g = async host=>{
        const thread = host.callerThread();
        await host.read();
        return host.call(thread);
    };`), []);
});

test('a library told who called is told how to go on as them', ()=>{
    assert.deepEqual(places(`const one = createA({ guest, callerThread });
    const both = createB({ callerThread, answering });`), ['1 callerThread alone']);
});
