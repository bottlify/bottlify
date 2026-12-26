/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSettings, settingsOf, settingsText } from './settings-option.mjs';

test('Infinity is a number a command line can give, and goes on as one', ()=>{
    const given = { sliceMs: Infinity, least: [-Infinity, 3], said: 'Infinity and "Infinity"' };
    const text = settingsText(given);
    assert.equal(text, '{"sliceMs":Infinity,"least":[-Infinity,3],'
        + '"said":"Infinity and \\"Infinity\\""}');
    assert.deepEqual(parseSettings(text), given);

    assert.deepEqual(new Function(`return ${text}`)(), given);
    assert.equal(settingsOf(['--cork-config', '{"sliceMs": Infinity}'], '--cork-config').sliceMs,
        Infinity);
});

test('a name the engine does not have, or a value it does not take, stops the tool', ()=>{
    /** @param {string} flag @param {string} text */
    const given = (flag, text)=>()=>settingsOf([flag, text], flag);
    for (const [flag, text, named] of /** @type {const} */ ([
        ['--cork-config', '{"timings":true,"timngs":true}', /--cork-config: timngs is no setting/],
        ['--cork-config', '{"timings":1}', /timings is 1, where it takes boolean/],
        ['--cork-config', '{"clock":"virtul"}', /clock is "virtul", where it takes "host" or/],
        ['--cpu-config', '{"core":1}', /cpu\.core is no setting/],
        ['--win32-config', '{"handleWords":"no"}', /win32\.handleWords is "no"/],
        ['--graphics-config', '{"maxFrameLatncy":0}', /graphics\.maxFrameLatncy is no setting/],
        ['--audio-config', '{"mp3":null}', /audio\.mp3 is null/],
        ['--cork-config', '{timings}', /--cork-config \{timings\}: /]]))
    {
        assert.throws(given(flag, text), named, text);
    }
    assert.equal(settingsOf([], '--cork-config'), null);
    assert.deepEqual(settingsOf(['--cork-config', '{"clock":"virtual","leaveOut":["fpu"]}'],
        '--cork-config'), { clock: 'virtual', leaveOut: ['fpu'] });
});
