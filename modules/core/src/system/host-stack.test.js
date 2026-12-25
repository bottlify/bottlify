/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostFailure, ownRecursion, topFrames } from './host-stack.js';

/** @param {string} message @param {string} stack */
const spent = (message, stack)=>Object.assign(new RangeError(message), { stack });
const V8 = 'Maximum call stack size exceeded';

/** Whose it is, by the stack as an engine writes it. @type {[string, RegExp, Error][]} */
const CASES = [
    ['a function of ours that calls itself, in V8', /own code calls itself.*\(spin \(/, spent(V8,
        `RangeError: ${V8}\n    at spin (http://x/a.js:1:2)\n    at spin (http://x/a.js:3:4)\n`
        + '    at spin (http://x/a.js:3:4)\n    at spin (http://x/a.js:3:4)')],
    ['two of ours in turn', /own code calls itself/, spent(V8, `RangeError: ${V8}\n`
        + '    at a (a.js:1:1)\n    at b (a.js:2:1)\n    at a (a.js:1:9)\n    at b (a.js:2:1)')],
    ['one of ours in JavaScriptCore, whose stack has no message', /own code calls itself.*spin@/,
        spent('Maximum call stack size exceeded.',
            `spin@http://x/a.js:1:2${'\nspin@http://x/a.js:3:4'.repeat(3)}`)],
    ['the program\'s calls, in V8', /nested calls \(callDepth\)/, spent(V8, `RangeError: ${V8}\n`
        + '    at wasm://wasm/0a1b:wasm-function[3]:0x51\n'
            .repeat(6))],
    ['the program\'s calls, in JavaScriptCore', /nested calls \(callDepth\)/,
        spent('Maximum call stack size exceeded.',
            '<?>.wasm-function[3]@[wasm code]\n'.repeat(6))],
    ['a call into the host at each of the program\'s', /nested calls \(callDepth\)/, spent(V8,
        `RangeError: ${V8}\n${'    at trap (a.js:1:1)\n    at wasm://wasm/0a1b:wasm-function[3]:0x5\n'
            .repeat(4)}`)],
    ['no frame twice', /top frames do not say/, spent(V8,
        `RangeError: ${V8}\n    at a (a.js:1:1)\n    at b (a.js:2:1)`)],
];

for (const [whose, says, error] of CASES)
{
    test(`a stack spent by ${whose} is told as that`, ()=>{
        const said = hostFailure(error);
        assert.match(said, says);
        assert.equal(/callDepth/.test(said), /callDepth/.test(says.source), said);
        assert.match(said, /the host said: RangeError: Maximum call stack size exceeded/);
        assert.ok(said.includes(topFrames(error)[0].replace(/^at /, '')), 'and its frames');
    });
}

test('any other range error names no stack, and tells eight frames of many', ()=>{
    const frames = Array.from({ length: 20 }, (_, k)=>`    at f${k} (a.js:${k}:1)`);
    const error = spent('Array buffer allocation failed',
        ['RangeError: Array buffer allocation failed', ...frames].join('\n'));
    const said = hostFailure(error);
    assert.match(said, /^the host said: RangeError: Array buffer allocation failed at f0 /);
    assert.ok(said.includes('f7 (') && !said.includes('f8 ('), said);
    assert.equal(ownRecursion(topFrames(error)), null);
});
