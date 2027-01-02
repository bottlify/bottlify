/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * SPIR-V written as GLSL by Rust and by the JavaScript: every entry point of the tests' modules, as
 * they are, specialized, and with words of theirs changed at random, gives the same text or
 * makes no
 * shader in either. Where the JavaScript throws it reads past what an instruction has.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SPIRV_FIXTURES, spirvBytes } from '../../opengl/spirv-fixtures.js';
import { GATE_FIXTURES } from '../../../../../../../tools/gates/spirv-gate-fixtures.mjs';
import { readSpirv } from '../../opengl/spirv-module.js';
import { EXECUTION_MODELS, liftSpirv, specIdsOf } from '../../opengl/spirv-glsl.js';
import { compileShader } from '../../opengl/context-glsl.js';
import { STAGES, rustLanguage } from './gate.fixture.js';
import { randomOf } from './random.fixture.js';

/** @type {Awaited<ReturnType<typeof rustLanguage>>} */
let rust;
before(async()=>{
    rust = await rustLanguage(readFileSync(new URL('gate.wasm', import.meta.url)));
});

const MODULES = Object.entries({ ...SPIRV_FIXTURES, ...GATE_FIXTURES }).map(([name, { binary }])=>
    ({ name, words: new Uint32Array(Uint8Array.from(spirvBytes(binary)).buffer) }));

/** @param {Uint32Array} words @param {string} entry @param {import('./gate.fixture.js').Stage} stage
 * @param {[number, number][]} constants @returns {string | null} */
function inJavaScript(words, entry, stage, constants){
    try
    {
        const read = readSpirv(new Uint8Array(words.buffer));
        const made = 'module' in read
            ? liftSpirv(read.module, { entry, stage, constants: new Map(constants) }) : null;
        return made?.ok ? made.source : null;
    }
    catch {
        return null;
    }
}

/** Each entry point of a module both ways. @param {Uint32Array} words @param {string} what
 * @param {(n: number) => number} random @returns {number} how many were taken */
function compared(words, what, random){
    const read = readSpirv(new Uint8Array(words.buffer));
    if (!('module' in read))
    {
        assert.equal(rust.lift(words, 'main', 'vertex', []).ok, false, what);
        return 0;
    }
    let taken = 0;
    /** @type {[number, number][]} */
    const constants = [...specIdsOf(read.module)].filter(()=>random(2)).map(id=>
        [id, [0, 1, 7, 0xfffffffe, 0x3fc00000][random(5)]]);
    for (const { model, name } of read.module.entryPoints)
    {
        const stage = STAGES.find(one=>EXECUTION_MODELS[one] === model);
        if (!stage)
        {
            continue;
        }
        const expected = inJavaScript(words, name, stage, constants);
        const made = rust.lift(words, name, stage, constants);
        assert.equal(rust.left(), 0, 'its memory comes back');
        if (made.ok && made.text === expected)
        {
            taken++;
            continue;
        }
        // Of an instruction cut short the JavaScript reads what it lacks as nothing.
        if (!made.ok && /^(no module|an instruction lacks an operand)$/.test(made.text))
        {
            continue;
        }
        // What a module that says nonsense is written as need not be one text, but no shader.
        for (const text of [made.ok ? made.text : null, expected])
        {
            assert.equal(text !== null && compileShader([text], stage).ok, false,
                `${what}:\n${made.text}\n~~~\n${expected}`);
        }
    }
    return taken;
}

test('every entry point of the tests\' modules is the same text', ()=>{
    const random = randomOf(3);
    let taken = 0;
    for (const { name, words } of MODULES)
    {
        for (let k = 0; k < 4; k++)
        {
            taken += compared(words, name, random);
        }
        // The same module in the other order of bytes.
        const turned = words.slice();
        new Uint8Array(turned.buffer).forEach((_, at, bytes)=>{
            at % 4 === 0 && bytes.subarray(at, at + 4).reverse();
        });
        taken += compared(turned, `${name}, turned`, random);
    }
    assert.ok(taken > 140, String(taken));
});

test('a number halfway between two as short is the even one, as JavaScript writes it', ()=>{
    const found = MODULES.find(one=>one.name === 'mismatch');
    const words = /** @type {{ words: Uint32Array }} */ (found).words.slice();
    // Its constant of 1.0, in the numbers after that.
    const at = words.indexOf(0x3f800000);
    for (let k = 1; k < 2000; k++)
    {
        words[at] = 0x3f800000 + k;
        assert.equal(compared(words, `1.0 and ${k}`, ()=>0), 1);
    }
});

test('with words changed at random it is the same text, or no shader in either', ()=>{
    const random = randomOf(8);
    let taken = 0;
    for (let k = 0; k < 6000; k++)
    {
        const { name, words } = MODULES[random(MODULES.length)];
        const spoilt = words.slice();
        const at = 5 + random(words.length - 5);
        // Another id, another number, another of the module's words, or an opcode beside it.
        spoilt[at] = [random(words[3]), random(64), words[5 + random(words.length - 5)],
            (words[at] & 0xffff0000) | random(260)][random(4)];
        taken += compared(spoilt, `${name}, word ${at} is ${spoilt[at]}`, random);
    }
    assert.ok(taken > 500, String(taken));
});
