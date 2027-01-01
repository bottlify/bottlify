/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placeSleeps } from '../system/sleeps.js';
import { watchStalls } from './stall-watch.js';

/** A watch over a run whose frames and clock the test moves.
 * @param {(limit?: number) => Promise<any>} [work] */
async function watched(work){
    const run = await createMemory({ memory: { hot: 4 << 20 }, threads: 2 });
    const at = placeSleeps(run);
    /** @type {string[]} */
    const said = [];
    let [clock, frames] = [0, 0];
    /** @type {() => void} */
    let look = ()=>{};
    const stop = watchStalls({ memory: run.memory, at, shown: ()=>frames, now: ()=>clock, work,
        say: line=>said.push(line), every: each=>{
            look = each;
            return ()=>{};
        } });
    /** @param {number} ms @param {number} [every]  a frame each so many ms, none by default */
    const goOn = async(ms, every = Infinity)=>{
        for (let past = 25; past <= ms; past += 25)
        {
            clock += 25;
            frames += Math.floor(past / every) - Math.floor((past - 25) / every);
            look();
        }
        await new Promise(resolve=>setImmediate(resolve));
    };
    return { said, goOn, close(){
        stop();
        run.close();
    } };
}

test('a stop with few frames since the one before is told of too', async()=>{
    const { said, goOn, close } = await watched();
    await goOn(2000, 50);
    await goOn(1200);
    // Two frames, and it stands for nineteen seconds.
    await goOn(100, 50);
    await goOn(19_000);
    await goOn(100, 50);
    assert.deepEqual(said.map(line=>line.replace(/ms.*/, 'ms')), [
        'no new frame for 300 ms', 'frames go on after 1250 ms',
        'no new frame for 1000 ms', 'frames go on after 19050 ms']);
    // A slow screen after it: three frames a second are its own pace, two seconds with none not.
    const told = said.length;
    await goOn(6000, 400);
    assert.equal(said.length, told);
    await goOn(2000);
    await goOn(50, 50);
    assert.equal(said.length, told + 2);
    close();
});

test('the line that ends a stop says what the program did in it', async()=>{
    let asked = 0;
    const { said, goOn, close } = await watched(async()=>{
        asked++;
        return { processes: [{ id: 4, image: 'C:\\Game\\game.exe',
            at: asked * 1000, instructions: asked * 5e6, interpreted: asked * 1e6,
            waiting: asked * 10, roomMs: asked * 2,
            threads: [[1, 'main', asked * 4e6], [2, 'loader', asked * 1e6], [3, 'idle', 7]],
            calls: [['KERNEL32.dll!ReadFile', asked * 300], ['A', asked * 20], ['B', asked],
                ['C', asked * 100], ['D', 5]],
            paces: [{ translatedMs: 3, interpretedMs: 0, hostMs: 0, instructions: 2e6, ms: 3,
                entry: 0x401000, own: 2e6, ownMs: 3 }, { translatedMs: 700, interpretedMs: 90,
                hostMs: 150, instructions: 5e6, ms: 20, entry: 0x402000, own: 1e6,
                ownMs: 15 }] }] };
    });
    await goOn(2000, 50);
    assert.equal(asked, 0, 'nothing is asked of a program at play');
    await goOn(1000);
    await goOn(50, 50);
    assert.equal(asked, 2);
    assert.equal(said.at(-1), 'frames go on after 1050 ms: no thread had slept through it.'
        + ' game.exe (4) in 1000 ms of it: 5.0 M instructions, 1.0 M interpreted;'
        + ' main 4.0 M, loader 1.0 M; 20 addresses wait for a translation, 10 at its start;'
        + ' 421 host calls: KERNEL32.dll!ReadFile 300, C 100, A 20; 2 ms waited for pages; of its'
        + ' busiest executor 700 ms in translated code, 90 in slices interpreted for a tenth or'
        + ' more, 150 in host calls, the rest between slices; 75 % of 20 ms of slices with no call'
        + ' in the region at 0x00402000, 15.00 ns an instruction, the rest 1.25 ns');
    close();
});

test('where what it did is not told, the line says why', async()=>{
    const { said, goOn, close } = await watched(()=>Promise.reject(new Error('gone')));
    await goOn(2000, 50);
    await goOn(1000);
    await goOn(50, 50);
    assert.match(said.at(-1) ?? '', /slept through it\. What it did is not measured: gone$/);
    close();
});

test('a program none of whose counts grew is not told as one that did nothing', async()=>{
    const { said, goOn, close } = await watched(async()=>({ processes: [
        { id: 4, image: 'C:\\Game\\game.exe', at: performance.now(), instructions: 5e6,
            interpreted: 0, waiting: 0, roomMs: 0, threads: [[1, 'main', 5e6]], calls: [['A', 3]] },
        { id: 8, image: 'C:\\Game\\helper.exe', why: 'the process is over' }] }));
    await goOn(2000, 50);
    await goOn(1000);
    await goOn(50, 50);
    assert.match(said.at(-1) ?? '', /What it did is not measured: nothing counted grew in \d+ ms: game\.exe \(4\) has 1 threads and 5\.0 M instructions so far; helper\.exe \(8\) not measured, the process is over$/);
    close();
});

test('each process says for itself what it did, the one that ran most first', async()=>{
    let asked = 0;
    /** @type {(number | undefined)[]} */
    const limits = [];
    /** @param {number} id @param {string} image @param {number} ran */
    const one = (id, image, ran)=>
        ({ id, image: `C:\\Game\\${image}`, at: asked * 1000, instructions: asked * ran,
            interpreted: 0, waiting: 0, roomMs: 0, threads: [[1, 'main', asked * ran]],
            calls: [], paces: null });
    const { said, goOn, close } = await watched(async limit=>{
        limits.push(limit);
        asked++;
        return { processes: [one(4, 'launcher.exe', 0), one(8, 'helper.exe', 2e6),
            one(12, 'game.exe', 9e6)] };
    });
    await goOn(2000, 50);
    await goOn(1000);
    await goOn(50, 50);
    assert.match(said.at(-1) ?? '', /\. game\.exe \(12\) in 1000 ms of it: 9\.0 M instructions.*its executors did not answer in time\. helper\.exe \(8\) in 1000 ms of it: 2\.0 M .*\. launcher\.exe \(4\) in 1000 ms of it: nothing counted grew$/);
    assert.equal(limits[0], undefined, 'the first answer may come as late as the stop ends');
    assert.ok(Number(limits[1]) > 0, 'the last is waited for no longer than so');
    close();
});
