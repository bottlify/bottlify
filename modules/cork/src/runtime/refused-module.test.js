/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, piece, random } from '../testing/seeded-pieces.js';
import { fakeCompiler, fakeTranslator } from '../testing/fake-translator.fixture.js';
import { spoiled } from '../testing/spoiled-module.fixture.js';
import { compileFunctions } from './compiled-ahead.js';
import { relinkBatch } from './emit-built.js';
import { EXPORTS, exportsAt, isRegion, sectionsOf } from './module-bytes.js';
import { moduleDigest } from './cache.js';
import { functionIn, soundPart } from './refused-module.js';
import { expectInvalid } from '../testing/valid-modules.js';

expectInvalid();

const later = (/** @type {number} */ ms)=>new Promise(resolve=>setTimeout(resolve, ms));
/** @param {Uint8Array} wasm */
const regionsIn = wasm=>exportsAt(wasm, /** @type {{ from: number }} */ (
    sectionsOf(wasm).find(one=>one.id === EXPORTS)).from).map(one=>one.name).filter(isRegion);

/**
 * A machine whose translator is the test's: `answer` makes each batch asked of it, a relink told
 * by where its functions come from.
 * @param {object} config @param {(batch: any, jobs: any[], relink: boolean) => string[] | void}
 *     change  answers the regions with a large function
 * @param {{ placed?: boolean }} [made]
 */
function program(config, change, made = {}){
    /** @type {string[]} */
    const losses = [];
    const compiler = fakeCompiler();
    const m = machine({ worker: true, translators: 0, formsApart: false, relinkAfter: 0,
        onLoss: (/** @type {string} */ said)=>losses.push(said), openAhead: compiler.open,
        ...config }, made);
    const fake = fakeTranslator();
    m.runtime.attachTranslator?.(fake.adapter);
    let answered = 0;
    /** Batches by what was asked: each its entries. @type {number[][]} */
    const asked = [];
    /** What was asked to be compiled ahead, and how many functions were.
     * @type {{ ahead: string[], functions: number }[]} */
    const compiled = [];
    const turns = async(/** @type {number} */ count)=>{
        for (; count > 0; count--)
        {
            await m.runtime.translatePending();
            await later(1);
            for (const { module, ahead, say } of compiler.asked.splice(0))
            {
                // As the worker does, in an instance of its own.
                const functions = compileFunctions(module, m.memory, m.layout, ahead);
                compiled.push({ ahead, functions });
                say(functions);
            }
            for (; answered < fake.batches.length; answered++)
            {
                const { id, relink, layout, features, options } = fake.batches[answered];
                const batch = relinkBatch(relink, layout, features, options);
                asked.push(relink.jobs.map((/** @type {any} */ job)=>job.entry));
                const large = change(batch, relink.jobs, relink.from !== undefined) ?? [];
                fake.say({ id, batch, large });
            }
        }
    };
    return { m, losses, asked, compiled, turns, figures: ()=>/** @type {any} */ (m.runtime.diagnostics()) };
}

test('the regions at fault are found over seeded batches, and the rest are a module', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        const next = random(seed), count = 1 + Math.floor(next() * 24);
        /** @type {any[]} */
        const batches = [];
        const starts = Array.from({ length: count }, (_, k)=>0x2000 + k * 0x400);
        const { m, turns } = program({ batchRegions: 32 }, batch=>{ batches.push(batch); });
        starts.forEach((at, k)=>m.write(at, piece(seed * 100 + k, 5 + k, 1 + k % 5).code));
        starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
        // The first batch may go before the translator is there, made on this thread.
        await translateUntilTurns(turns, ()=>batches.length > 0);
        const [made] = batches;
        const names = regionsIn(made.module);
        assert.equal(names.length, count);
        const bad = names.filter(()=>next() < (seed % 4) / 6);
        assert.equal(soundPart(made.module, names), null, 'one that is taken');
        const part = soundPart(spoiled(made.module, bad), names);
        if (bad.length === 0)
        {
            assert.equal(part, null);
        }
        else
        {
            assert.deepEqual(part?.refused.sort(), [...bad].sort(), `seed ${seed}`);
            assert.deepEqual(part?.module ? regionsIn(part.module).sort() : [],
                names.filter(name=>!bad.includes(name)).sort());
        }
        const cut = soundPart(made.module.subarray(0, made.module.length >> 1), names);
        assert.deepEqual(cut, { module: null, refused: names }, 'no module at all');
        await m.runtime.flush();
    }
});

test('a batch the engine refuses loses the region at fault alone, asked for once more and no more',
    async()=>{
        const starts = Array.from({ length: 9 }, (_, k)=>0x2000 + k * 0x400), bad = starts[4];
        const { m, losses, asked, turns, figures } = program({}, (batch, jobs)=>{
            const row = jobs.findIndex(job=>job.entry === bad);
            batch.module = row < 0 ? batch.module : spoiled(batch.module, [`r${row}`]);
        });
        starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
        const without = ()=>starts.filter(at=>m.runtime.entryOf(at) < 0);
        const askAll = async(/** @type {number} */ count)=>{
            without().forEach(at=>m.runtime.noteHot(at, 0, 64));
            await turns(count);
        };
        await translateUntilTurns(askAll, ()=>losses.length > 1 && without().length === 1);
        // And no more, however long it is met.
        await askAll(20);
        assert.deepEqual(without(), [bad]);
        for (const at of starts.filter(one=>one !== bad))
        {
            m.setReg(4, 0x80000);
            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e5).kind, 'halt');
        }
        assert.equal(asked.filter(jobs=>jobs.includes(bad)).length, 2, 'asked for twice');
        assert.equal(losses.length, 2, losses.join('; '));
        losses.forEach(loss=>assert.match(loss,
            /1 regions of \d+ .* at 0x3000: the wasm engine refused it: Compile/));
        const { emitFailures, refusedModules, refusedRegions } = figures();
        assert.deepEqual({ emitFailures, refusedModules, refusedRegions },
            { emitFailures: 1, refusedModules: 2, refusedRegions: 2 });
        // Written over, it is another's code: asked for again.
        m.write(bad, piece(77, 20, 3).code);
        m.runtime.codeWritten(bad, 16);
        m.runtime.noteHot(bad, 0, 64);
        await translateUntilTurns(turns,
            ()=>asked.filter(jobs=>jobs.includes(bad)).length === 3);
        await m.runtime.flush();
    });

test('a region refused for bytes changed on the way runs as it is made again, and that is said',
    async()=>{
        const starts = Array.from({ length: 4 }, (_, k)=>0x2000 + k * 0x400), bad = starts[1];
        let changed = 0, place = 0, was = 0;
        const { m, losses, turns, figures } = program({}, (batch, jobs)=>{
            const name = `r${jobs.findIndex(job=>job.entry === bad)}`;
            const one = functionIn(batch.module, name);
            if (one === null || changed++ > 0)
            {
                return;
            }
            // One byte of it, as another thread's write into its page would.
            batch.digest = moduleDigest(batch.module);
            for (place = one.at + 8; WebAssembly.validate(batch.module); place++)
            {
                was = batch.module[place];
                batch.module[place] = 0xff;
                WebAssembly.validate(batch.module) && (batch.module[place] = was);
            }
            place--;
        });
        starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
        // The host tells of each once.
        starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
        await translateUntilTurns(turns, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(bad), 1e5).kind, 'halt');
        assert.equal(losses.length, 2, losses.join('; '));
        assert.match(losses[0], /its bytes are NOT as they were made, \d+ of their own/);
        const [, count, first, before, after] = /** @type {RegExpExecArray} */ (
            /0x2400 is taken as .* (\d+) of \d+, the first at 0x(\w+): ([\w ]+), made as ([\w ]+)/
                .exec(losses[1]));
        assert.deepEqual([count, Number(`0x${first}`)], ['1', place]);
        assert.deepEqual([before.split(' ')[4], after.split(' ')[4]],
            ['ff', was.toString(16).padStart(2, '0')]);
        assert.equal(figures().emitFailures, 0);
        await m.runtime.flush();
    });

test('a relink the engine refuses moves the others, and what it was refused for runs on', async()=>{
    const starts = Array.from({ length: 6 }, (_, k)=>0x2000 + k * 0x400), bad = starts[2];
    let relinks = 0;
    const { m, losses, turns, figures } = program({ batchRegions: 2, maxBatchRegions: 2,
        relinkAfter: 6, relinkQuiet: 0, relinkUnrun: true }, (batch, jobs, relink)=>{
        const row = relink ? jobs.findIndex(job=>job.entry === bad) : -1;
        relinks += row < 0 ? 0 : 1;
        batch.module = row < 0 ? batch.module : spoiled(batch.module, [`r${row}`]);
    });
    starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    await translateUntilTurns(turns, ()=>figures().relinked === starts.length - 1);
    // New code brings the next relink: it is left out of that.
    const more = Array.from({ length: 6 }, (_, k)=>0x8000 + k * 0x400);
    more.forEach((at, k)=>m.write(at, piece(40 + k, 20, 3).code));
    more.forEach(at=>m.runtime.noteHot(at, 0, 64));
    await translateUntilTurns(turns, ()=>figures().relinked === 2 * starts.length - 1);
    assert.equal(relinks, 1);
    assert.equal(losses.length, 1, losses.join('; '));
    for (const at of [...starts, ...more])
    {
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e5).kind, 'halt');
    }
    await m.runtime.flush();
});

/** @param {(count: number) => Promise<void>} turns @param {() => boolean} done */
async function translateUntilTurns(turns, done){
    for (let round = 0; round < 200 && !done(); round++)
    {
        await turns(5);
    }
    assert.ok(done());
}

test('a batch made and compiled on this thread loses the region at fault alone too', async()=>{
    const Module = WebAssembly.Module;
    const starts = Array.from({ length: 6 }, (_, k)=>0x2000 + k * 0x400);
    /** @type {string[]} */
    const losses = [];
    const m = machine({ relinkAfter: 0, onLoss: (/** @type {string} */ said)=>losses.push(said) });
    starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    let made = 0;
    WebAssembly.Module = /** @type {any} */ (class extends Module {
        /** @param {Uint8Array<ArrayBuffer>} bytes */
        constructor(bytes){
            // As the emitter would have made it: the runtime's own bytes, before they are read.
            made++ === 0 && bytes.set(spoiled(bytes, ['r2']));
            super(bytes);
        }
    });
    try
    {
        await m.runtime.translatePending();
    }
    finally
    {
        WebAssembly.Module = Module;
    }
    const left = starts.filter(at=>m.runtime.entryOf(at) < 0);
    assert.equal(left.length, 1);
    assert.equal(losses.length, 1, losses.join('; '));
    assert.ok(losses[0].includes(`1 regions of 6 are left as they were, the first at 0x${
        left[0].toString(16)}`), losses[0]);
    for (const at of starts.filter(one=>one !== left[0]))
    {
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e5).kind, 'halt');
    }
    left.forEach(at=>m.runtime.noteHot(at, 0, 64));
    await m.runtime.translatePending();
    const { modules, refusedRegions } = /** @type {any} */ (m.runtime.diagnostics());
    assert.deepEqual([modules, refusedRegions], [2, 1], 'made once more, and taken');
    assert.ok(starts.every(at=>m.runtime.entryOf(at) >= 0));
    await m.runtime.flush();
});

test('good bytes the engine has no room for are said once, and asked for again', async()=>{
    const compile = WebAssembly.compile;
    const { m, losses, turns, figures } = program({}, ()=>{});
    m.write(0x2000, piece(1, 20, 3).code);
    m.runtime.noteHot(0x2000, 0, 64);
    let left = 2;
    WebAssembly.compile = /** @type {any} */ ((/** @type {any} */ bytes)=>(left-- > 0
        ? Promise.reject(new RangeError('out of memory')) : compile(bytes)));
    try
    {
        await translateUntilTurns(turns, ()=>m.runtime.entryOf(0x2000) >= 0);
    }
    finally
    {
        WebAssembly.compile = compile;
    }
    assert.equal(losses.length, 1, losses.join('; '));
    assert.match(losses[0], /out of memory/);
    assert.equal(figures().refusedRegions, 0);
    await m.runtime.flush();
});

test('of two regions with a large function the one refused is not compiled ahead, the other is',
    async()=>{
        const starts = Array.from({ length: 5 }, (_, k)=>0x2000 + k * 0x400), bad = starts[1];
        const { m, losses, compiled, turns } = program({}, (batch, jobs)=>{
            const row = jobs.findIndex(job=>job.entry === bad);
            batch.module = row < 0 ? batch.module : spoiled(batch.module, [`r${row}`]);
            return [`r${row}`, `r${(row + 1) % jobs.length}`];
        }, { placed: true });
        starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
        starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
        await translateUntilTurns(turns, ()=>starts.every(at=>
            at === bad || m.runtime.entryOf(at) >= 0));
        assert.equal(m.runtime.entryOf(bad), -1);
        assert.deepEqual(compiled.map(one=>one.ahead.length), [1]);
        assert.ok(compiled[0].functions >= 1, 'there in the module that is left');
        // Refused as it is made once more too, if that has come by now.
        assert.ok(losses.length === 1 || losses.length === 2, losses.join('; '));
        await m.runtime.flush();
    });

test('a relink refused for code the program runs has the rest of that compiled ahead', async()=>{
    const starts = Array.from({ length: 4 }, (_, k)=>0x2000 + k * 0x400), bad = starts[2];
    const { m, losses, compiled, turns, figures } = program({ batchRegions: 1,
        maxBatchRegions: 1, relinkAfter: 4, relinkQuiet: 0, relinkUnrun: true, relinkPauseMs: 0 },
    (batch, jobs, relink)=>{
        const row = relink ? jobs.findIndex(job=>job.entry === bad) : -1;
        batch.module = row < 0 ? batch.module : spoiled(batch.module, [`r${row}`]);
    }, { placed: true });
    const runAll = ()=>starts.filter(at=>m.runtime.entryOf(at) >= 0).forEach(at=>{
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at), 1e5).kind, 'halt');
    });
    starts.forEach((at, k)=>m.write(at, piece(k, 20, 3).code));
    // The relink waits for the fourth: the others ran before it is asked for.
    const first = starts.slice(0, 3);
    first.forEach(at=>m.runtime.noteHot(at, 0, 64));
    await translateUntilTurns(turns, ()=>first.every(at=>m.runtime.entryOf(at) >= 0));
    runAll();
    m.runtime.noteHot(starts[3], 0, 64);
    await translateUntilTurns(async count=>{
        await turns(count);
        runAll();
    }, ()=>figures().relinked === starts.length - 1);
    // Named by the relink's places, that of the one left out too: passed over.
    const ahead = compiled.reduce((sum, one)=>sum + one.ahead.length, 0);
    const functions = compiled.reduce((sum, one)=>sum + one.functions, 0);
    assert.ok(functions >= 1, 'those that ran are');
    assert.equal(ahead - functions, compiled.some(one=>one.ahead.length > one.functions) ? 1 : 0);
    assert.equal(losses.length, 1, losses.join('; '));
    assert.ok(starts.every(at=>m.runtime.entryOf(at) >= 0), 'it runs on where it was');
    runAll();
    await m.runtime.flush();
});
