/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createShaderCache } from './shaders.js';
import { createFakeDevice } from './checked-device.fixture.js';

/** @param {Record<string, any[]>} compilationMessages */
function cache(compilationMessages = {}){
    const gpu = createFakeDevice({ compilationMessages });
    return { gpu, shaders: createShaderCache({ device: gpu.device }) };
}

test('every module build asks the compiler what it thought', async()=>{
    const { gpu, shaders } = cache();

    await shaders.build({ code: 'fn main(){}', label: 'blit' });

    assert.equal(gpu.count('createShaderModule'), 1);
    assert.equal(gpu.count('getCompilationInfo'), 1,
        'a silently degraded module is invisible until the frame is wrong');
});

test('a warning is recorded and the module is still usable', async()=>{
    const { shaders } = cache({
        blit: [{ type: 'warning', message: 'unused binding', lineNum: 3, linePos: 1 }],
    });

    const module = await shaders.build({ code: '', label: 'blit' });

    assert.ok(module);
    const [entry] = shaders.messages();
    assert.equal(entry.label, 'blit');
    assert.equal(entry.type, 'warning');
    assert.equal(entry.message, 'unused binding');
    assert.equal(entry.count, 1);
});

test('a rejected module fails loudly instead of drawing a wrong frame', async()=>{
    const { shaders } = cache({
        lit: [{ type: 'error', message: 'unresolved identifier', lineNum: 12, linePos: 4 }],
    });

    await assert.rejects(()=>shaders.build({ code: '', label: 'lit' }), /unresolved identifier/);
    assert.equal(shaders.messages()[0].type, 'error', 'and the message is kept, not just thrown');
    assert.equal(shaders.stats().errors, 1);
});

test('the same message from repeated builds is counted, not repeated', async()=>{
    const { shaders } = cache({
        blit: [{ type: 'info', message: 'lowered to fp16', lineNum: 1, linePos: 1 }],
    });

    await shaders.build({ code: 'a', label: 'blit' });
    await shaders.build({ code: 'b', label: 'blit' });
    await shaders.build({ code: 'c', label: 'blit' });

    assert.equal(shaders.messages().length, 1, 'a de-duplicating ring, not a log');
    assert.equal(shaders.messages()[0].count, 3);
});

test('the ring drops the oldest distinct message rather than growing without bound', async()=>{
    const gpu = createFakeDevice({
        compilationMessages: {
            a: [{ type: 'info', message: 'first', lineNum: 1, linePos: 1 }],
            b: [{ type: 'info', message: 'second', lineNum: 1, linePos: 1 }],
            c: [{ type: 'info', message: 'third', lineNum: 1, linePos: 1 }],
        },
    });
    const shaders = createShaderCache({ device: gpu.device, ringSize: 2 });

    await shaders.build({ code: 'fn a() {}', label: 'a' });
    await shaders.build({ code: 'fn b() {}', label: 'b' });
    await shaders.build({ code: 'fn c() {}', label: 'c' });

    assert.deepEqual(shaders.messages().map((/** @type {any} */ entry)=>entry.message),
        ['second', 'third']);
    assert.equal(shaders.stats().dropped, 1, 'and says how many it dropped');
});

test('of many modules asked for at once two are made at a time, in their order',
    async()=>{
        /** @type {{ code: string, answer: (messages?: any[]) => void }[]} */
        const asked = [];
        const shaders = createShaderCache({ device: /** @type {any} */ ({
            createShaderModule: (/** @type {{ code: string }} */ { code })=>({ code,
                getCompilationInfo: ()=>new Promise(resolve=>{
                    asked.push({ code, answer: (messages = [])=>resolve({ messages }) });
                }) }) }) });
        const turn = ()=>new Promise(resolve=>setImmediate(resolve));
        const built = ['a', 'b', 'c', 'd', 'e'].map(code=>shaders.build({ code, label: code }));
        const again = shaders.build({ code: 'e' });
        const refused = assert.rejects(built[0], /no such thing/);
        await turn();
        assert.deepEqual(asked.map(({ code })=>code), ['a', 'b'], 'the others wait');
        assert.equal(shaders.stats().waitedMost, 3);
        asked[0].answer([{ type: 'error', message: 'no such thing', lineNum: 1, linePos: 1 }]);
        await refused;
        await turn();
        assert.deepEqual(asked.map(({ code })=>code), ['a', 'b', 'c'], 'one ends, one begins');
        for (let at = 1; at < 5; at++)
        {
            asked[at].answer();
            await turn();
        }
        assert.deepEqual(asked.map(({ code })=>code), ['a', 'b', 'c', 'd', 'e']);
        const modules = await Promise.all(built.slice(1));
        assert.deepEqual(modules.map(({ code })=>code), ['b', 'c', 'd', 'e']);
        assert.equal(await again, modules[3], 'asked for while it waited: the same one');
    });

test('a text let go of by another while its module waits its turn is compiled all the same',
    async()=>{
        const { shaders } = cache();
        let gone = false;
        const text = /** @type {any} */ ({ name: 'shared', letGo: ()=>{
            gone = true;
        }, read: ()=>{
            assert.equal(gone, false, 'its shader is released: it cannot be made again');
            return 'fn main(){}';
        } });
        const before = ['a', 'b'].map(code=>shaders.build({ code }));
        const [one, other] = await Promise.all([shaders.build({ text }), shaders.build({ text })]);
        assert.equal(one, other);
        await Promise.all(before);
    });

test('one shader\'s code is compiled once, however many pipelines ask for it', async()=>{
    const gpu = createFakeDevice();
    let clock = 0;
    const shaders = createShaderCache({ device: gpu.device, now: ()=>(clock += 5) });
    const first = await shaders.build({ code: 'fn main() {}', label: 'vs#1' });
    const again = await shaders.build({ code: 'fn main() {}', label: 'vs#2' });
    await shaders.build({ code: 'fn other() {}', label: 'vs#1' });
    assert.equal(again, first, 'the same module');
    assert.equal(gpu.count('createShaderModule'), 2);
    assert.deepEqual([shaders.stats().builds, shaders.stats().reused, shaders.stats().buildMs],
        [2, 1, 10], 'and the compiler\'s time counted for the two it made');
});

test('a module nothing builds from any more is not held, and its shader compiles again', async()=>{
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    const alive = { count: 0 };
    const freed = new FinalizationRegistry(()=>alive.count--);
    const shaders = createShaderCache({ device: /** @type {any} */ ({ createShaderModule: ()=>{
        const module = { getCompilationInfo: async()=>({ messages: [] }) };
        alive.count++;
        freed.register(module, undefined);
        return module;
    } }) });
    const used = await shaders.build({ code: 'used' });
    for (let k = 0; k < 20; k++)
    {
        await shaders.build({ code: `shader ${k}` });
    }
    for (let turn = 0; turn < 50 && alive.count > 1; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        collect();
    }
    assert.equal(alive.count, 1, 'the one still built from');
    assert.equal(await shaders.build({ code: 'used' }), used);
    const { builds } = shaders.stats();
    await shaders.build({ code: 'shader 3' });
    assert.equal(shaders.stats().builds, builds + 1);
});
