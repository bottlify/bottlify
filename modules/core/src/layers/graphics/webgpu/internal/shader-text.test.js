/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShaderTexts } from './shader-text.js';
import { createShaderCache } from './shaders.js';
import { createFakeDevice } from './checked-device.fixture.js';

test('a text goes once its module is built, and is made anew only where no module lives',
    async()=>{
        const gpu = createFakeDevice();
        const shaders = createShaderCache({ device: gpu.device });
        const texts = createShaderTexts(detail=>assert.fail(detail));
        const text = texts.of('fn main() {}', ()=>'fn main() {}');
        assert.deepEqual(texts.stats(), { living: 1, held: 1, heldCharacters: 12, madeAnew: 0 });
        const module = await shaders.build({ text, label: 'a' });
        assert.equal(gpu.of('createShaderModule')[0].descriptor.code, 'fn main() {}');
        assert.deepEqual(texts.stats(), { living: 1, held: 0, heldCharacters: 0, madeAnew: 0 });
        // Another shader of the same text, and one told by its code, find the module by it.
        const same = texts.of('fn main() {}', ()=>assert.fail('not asked'));
        assert.equal(await shaders.build({ text: same, label: 'b' }), module);
        assert.equal(await shaders.build({ code: 'fn main() {}', label: 'c' }), module);
        assert.equal(texts.stats().held, 0, 'nor is a text kept whose module was there');
        assert.equal(await shaders.build({ text, label: 'a' }), module);
        assert.equal(texts.stats().madeAnew, 0);
        assert.equal(text.read(), 'fn main() {}');
        assert.equal(texts.stats().madeAnew, 1);
    });

test('a text that comes out another is a loss, and the new one is what is built', async()=>{
    const gpu = createFakeDevice();
    const shaders = createShaderCache({ device: gpu.device });
    /** @type {string[]} */
    const losses = [];
    const texts = createShaderTexts(detail=>losses.push(detail));
    const state = { fog: 1 };
    const make = ()=>`const fog = ${state.fog};`;
    const text = texts.of(make(), make);
    text.letGo();
    state.fog = 2;
    await shaders.build({ text, label: 'a' });
    assert.match(losses.join(), /made anew is another/);
    assert.equal(gpu.of('createShaderModule')[0].descriptor.code, 'const fog = 2;');
    await shaders.build({ text, label: 'a' });
    assert.equal(gpu.count('createShaderModule'), 1, 'found by its new name');
    assert.equal(losses.length, 1);
});
