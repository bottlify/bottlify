/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What was translated from the last run's list is there when the program comes to it: a film plays
 * before a battle, whose code nothing enters meanwhile, while a relink begins and modules go that
 * nothing ran in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, piece, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';

const COUNT = 200, FILM = 64;
const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));
/** @param {number} i */
const at = i=>0x2000 + i * 0x40;

/** @param {Uint8Array[]} list @param {Record<string, unknown>} [config] */
async function program(list, config = {}){
    let now = 0;
    const m = machine({ worker: true, translators: 1, absorb: false, batchRegions: 8,
        maxBatchRegions: 8, relinkQuiet: 0, relinkAfter: 40, coldMs: 1, mergeAfter: 0, ...config },
    { now: ()=>now });
    for (let i = 0; i < COUNT; i++)
    {
        m.write(at(i), piece(i, 20, 3).code);
    }
    await untilTranslatorsLoaded(m, 1);
    const known = /** @type {any} */ (m.runtime).knownCode;
    for (let n = 0; n < list.length && known.begin(list[n]); n++);
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    const there = (/** @type {number} */ i)=>m.runtime.entryOf(at(i)) >= 0;
    const step = async(/** @type {number} */ turns)=>{
        for (; turns > 0; turns--)
        {
            // A tenth of a second of the program's.
            now += 100;
            await m.runtime.translatePending();
            await turn();
        }
    };
    /** Runs a start, translated first where it has no entry. @param {number} i */
    const comeTo = async i=>{
        while (!there(i))
        {
            m.runtime.noteHot(at(i), 0, 64);
            await step(1);
        }
        m.setReg(4, 0x80000);
        assert.equal(m.runtime.run(m.runtime.entryOf(at(i)), 1e5).kind, 'halt');
    };
    return { m, known, figures, there, step, comeTo };
}

/** The list a run leaves. */
async function lastRun(){
    const { m, known, comeTo } = await program([], { relinkAfter: 0, coldMs: 0 });
    /** @type {Uint8Array[]} */
    const kept = [];
    try
    {
        for (let i = 0; i < COUNT; i++)
        {
            await comeTo(i);
        }
        known.kept((/** @type {Uint8Array} */ body)=>kept.push(body.slice()) > 0);
    }
    finally
    {
        await m.runtime.flush();
    }
    return kept;
}

/** All of a battle's code, and as much of it as there is room for: some 2 KB a region. */
for (const [knownHeld, all] of /** @type {const} */ ([[48 << 20, true], [100_000, false]]))
{
    test(`what the last run's list had translated is held through a film, ${knownHeld
    } bytes at the most`, { timeout: 120_000 }, async()=>{
        const { m, known, figures, there, step, comeTo } = await program(await lastRun(),
            { knownHeld });
        try
        {
            const battle = Array.from({ length: COUNT - FILM }, (_, k)=>FILM + k);
            const left = ()=>battle.filter(there).length;
            // The film runs for long, and is relinked.
            const fewest = all ? COUNT : 0;
            for (let turns = 0; turns < 400 || figures().relinks === 0
                || figures().knownCode.came < fewest; turns++)
            {
                await comeTo(turns % FILM);
                await step(1);
                assert.ok(known.figures().waiting <= knownHeld + 8 * 2000);
            }
            const before = left();
            assert.ok(all ? before === battle.length : before > 10 && before < battle.length / 2,
                `${before} of ${battle.length}`);
            // The farthest: on the list, and not asked for.
            await comeTo(COUNT - 1);
            assert.equal(known.noRoom(), all ? 0 : 1);
            // It goes on, and the list with it: the most of it is there before it is come to.
            let ready = 0;
            for (const i of battle)
            {
                await step(4);
                ready += Number(there(i));
                await comeTo(i);
            }
            assert.ok(ready > battle.length * 0.8, `${ready} of ${battle.length} were ready`);
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}

// A load comes to nine in ten of what the last one did, or goes round a whole part of it.
for (const [how, skips] of /** @type {[string, (i: number) => boolean][]} */ ([
    ['by', i=>i % 10 === 9], ['round', i=>i >= FILM && i < 2 * FILM]]))
{
    test(`what the program passed ${how} goes, and the code it ran beside it`, { timeout: 120_000 },
        async()=>{
            const { m, figures, there, step, comeTo } = await program(await lastRun());
            try
            {
                while (figures().knownCode.came < COUNT)
                {
                    await step(1);
                }
                const load = Array.from({ length: COUNT }, (_, i)=>i);
                for (const i of load.filter(one=>!skips(one)))
                {
                    await comeTo(i);
                }
                const left = ()=>load.filter(there).length;
                for (let turns = 0; left() > COUNT / 4; turns++)
                {
                    await comeTo(turns % 5);
                    await step(1);
                }
            }
            finally
            {
                await m.runtime.flush();
            }
        });
}
