/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { against, rareClosures } from './check-rare-closures.mjs';

const found = (/** @type {string} */ text)=>rareClosures(text).map(one=>one.what);

test('a closure reached only sometimes is found, on each road that is not always taken', ()=>{
    assert.deepEqual(found(`
        const branch = (a, b)=>{ if (a) { return b.then(()=>a); } return a; };
        const ternary = (a, b)=>(a ? b.map(one=>one + a) : null);
        function guarded(a, b){ if (!a) { return null; } return b.map(one=>one + a); }
        const caught = (a, b)=>{ try { return b(a); } catch { return ()=>a; } };
        const table = { method(a, b){ return a && b.find(one=>one === a); } };
        const chosen = (a, b)=>{ switch (a) { case 1: return ()=>b; default: return b; } };
    `), ['branch', 'ternary', 'guarded', 'caught', 'method', 'chosen']);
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

test('a closure that catches nothing but the function\'s `this` is found too', ()=>{
    assert.deepEqual(found(`
        class Hash {
            #read(){ if (!this.done) { this.each(one=>this.add(one)); } return this.sum; }
            deep(){ if (!this.done) { this.each(one=>()=>this.add(one)); } }
            all(){ this.each(one=>this.add(one)); }
            theirs(){ if (!this.done) { this.each(function(){ return this.sum; }); } }
        }
        const arrow = a=>{ if (a) { a.each(()=>this.b); } };
    `), ['read', 'deep']);
});

test('two variables changed over by a list are found, a list taken apart is not', ()=>{
    assert.deepEqual(found('let a = 1; let b = 2; [a, b] = [b, a]; const [c] = [a]; [a] = f(c);'),
        ['a list to change over']);
});

test('a list made to set variables from, and an empty default, are found in what a call runs', ()=>{
    assert.deepEqual(found(`
        const [top, level] = [1, 2];
        const both = a=>{ let [low, high] = [a, 0]; return low + high; };
        const taken = a=>{ const [low] = a; return low; };
        const open = (how = {})=>how;
        const said = (options = {})=>options.a;
        const listed = ({ names = [] })=>names;
        const full = (how = { a: 1 }, one = 2, none = null)=>[how, one, none];
        const createThing = (options = {})=>options;
    `), ['a list to set variables from', 'an empty default of said',
        'an empty default of listed']);
});

test('the list lets be what is on it, as often as it is, and says what is gone', ()=>{
    assert.deepEqual(against(['read', 'read', 'write'], ['read', 'write', 'stat']),
        { over: ['read'], gone: ['stat'] });
    assert.deepEqual(against(['read']), { over: ['read'], gone: [] });
});
