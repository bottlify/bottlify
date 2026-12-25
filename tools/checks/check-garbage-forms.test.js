/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { against, hotForms, rareClosures } from './check-garbage-forms.mjs';

const found = (/** @type {string} */ text)=>rareClosures(text).map(one=>one.what);

test('a closure reached only sometimes is found, on each road that is not always taken', ()=>{
    assert.deepEqual(found(`
        const branch = (a, b)=>{ if (a) { return b.then(()=>a); } return a; };
        const ternary = (a, b)=>(a ? b.map(one=>one + a) : null);
        function guarded(a, b){ if (!a) { return null; } return b.map(one=>one + a); }
        const caught = (a, b)=>{ try { return b(a); } catch { return ()=>a; } };
        const table = { method(a, b){ return a && b.find(one=>one === a); } };
        const chosen = (a, b)=>{ switch (a) { case 1: return ()=>b; default: return b; } };
    `), ['branch', 'ternary', 'guarded', 'caught', 'table.method', 'chosen']);
});

test('one made at every call, one that catches nothing of its function, a factory are not', ()=>{
    assert.deepEqual(found(`
        const always = (a, b)=>b.map(one=>one + a);
        const nothing = (a, b)=>{ if (a) { return b.map(one=>one + 1); } return b; };
        const own = a=>{ if (a) { const c = a + 1; return ()=>c; } return a; };
        const mixed = (a, b)=>{ const f = ()=>a; if (b) { return ()=>b; } return f; };
        const createThing = a=>{ if (!a) { return null; } return { get: ()=>a }; };
        const later = async(a, b)=>{ if (a) { await b.then(()=>a); } };
        const apart = (a, b)=>(a ? rare(a, b) : b);
        const rare = (a, b)=>b.then(()=>a);
    `), []);
});

test('two variables changed over by a list are found, a list taken apart is not', ()=>{
    assert.deepEqual(found('let a = 1; let b = 2; [a, b] = [b, a]; const [c] = [a]; [a] = f(c);'),
        ['a list to change over']);
});

test('the list lets be what is on it, as often as it is, and says what is gone', ()=>{
    assert.deepEqual(against(['read', 'read', 'write'], ['read', 'write', 'stat']),
        { over: ['read'], gone: ['stat'] });
    assert.deepEqual(against(['read']), { over: ['read'], gone: [] });
});

test('a hot function is told of each form that makes an object at a call, a cold one of none', ()=>{
    const text = `
        const seen = new Set();
        const matched = a=>/x/.test(a);
        const given = ({ a } = {})=>a;
        const spread = a=>[...a, 1];
        const copied = a=>({ ...a });
        const gathered = (...rest)=>rest.length;
        function pairs(map){ for (const [key, value] of map) { key(value); } }
        function keys(map){ for (const key of map.keys()) { key(); } }
        const each = list=>list.some(one=>one > 1);
        const forgets = key=>{ seen.add(key); seen.delete(key); };
        const past = a=>{ if (!a) { return null; } return /x/.exec(a); };
        const table = { method(a){ return /x/.test(a); } };`;
    const names = ['matched', 'given', 'spread', 'copied', 'gathered', 'pairs', 'keys', 'each',
        'forgets', 'past', 'table.method'];
    assert.deepEqual(hotForms(text, new Set(names)).map(one=>one.what), [
        'matched: a regular expression', 'given: a default made',
        'spread: a list or an object spread', 'copied: a list or an object spread',
        'gathered: the rest gathered', 'pairs: a table walked', 'keys: a table walked',
        'each: a closure given', 'forgets: a table whose keys come and go',
        'past: a regular expression', 'table.method: a regular expression']);
    assert.deepEqual(hotForms(text, new Set(['other'])), []);
});

test('a form on a branch of a hot function is let be, and what makes nothing', ()=>{
    assert.deepEqual(hotForms(`
        const DIGITS = /[0-9]/;
        const branch = a=>{ if (a) { return /x/.test(a); } return a ?? [...a]; };
        const plain = (a, b)=>{ for (const one of a) { DIGITS.test(one); } b.delete(1, 2); };`,
    new Set(['branch', 'plain'])), []);
});
