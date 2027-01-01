/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A C runtime's memset stopped after any count of its instructions: eight stores a turn, the
 * pointer moved on after the third and the turns counted before the sixth, its flags read after
 * the last. After so many instructions the loop has one state, and each slice's end is compared
 * with it, registers and every byte: interpreted, translated, and with the translation made
 * between two slices or begun inside a turn, over a page that is closed beside, held, watched,
 * marked as code, out or trimmed, a page's or a frame's edge at any place of a turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const PAGE = 0x1000, FRAME = 0x10000, CODES = 0x4000000;
const TURNS = 70, OLD = 0xdd, HAS_CODE = 2;
// mov [rcx], rdx; [rcx + 8]; [rcx + 16]; add rcx, 64; mov [rcx - 40], rdx; [rcx - 32]; dec r9;
// mov [rcx - 24], rdx; [rcx - 16]; [rcx - 8]; jnz to the first
const TURN = [[0x48, 0x89, 0x11], [0x48, 0x89, 0x51, 8], [0x48, 0x89, 0x51, 16],
    [0x48, 0x83, 0xc1, 64], [0x48, 0x89, 0x51, 0xd8], [0x48, 0x89, 0x51, 0xe0],
    [0x49, 0xff, 0xc9], [0x48, 0x89, 0x51, 0xe8], [0x48, 0x89, 0x51, 0xf0],
    [0x48, 0x89, 0x51, 0xf8], [0x75, 0xd8]];
/** Where each instruction begins, and the end of the last. */
const STARTS = TURN.reduce((starts, one)=>[...starts, starts[starts.length - 1] + one.length], [0]);
/** Stores a turn has made before each. */
const STORED = [0, 1, 2, 3, 3, 4, 5, 5, 6, 7, 8];
const CODE = [...TURN.flat(), 0xf4];
/** Every length up to where a slice ends in each instruction of several turns, and then some. */
const LENGTHS = [...Array.from({ length: 60 }, (_, k)=>k + 1),
    ...Array.from({ length: 40 }, (_, k)=>71 + k * 17)];
/** The instruction a translation begins at, made before the loop or after a slice of it.
 * @type {Record<string, { first?: number, then?: number }>} */
const MODES = { interpreted: {}, translated: { first: 0 }, 'begun in a turn': { first: 7 },
    'made meanwhile': { then: 0 }, 'made of a turn\'s middle meanwhile': { then: 4 } };

/** After `count` instructions. @param {number} count @param {number} to */
function stateAfter(count, to){
    const turn = Math.min(Math.floor(count / TURN.length), TURNS);
    const over = turn === TURNS;
    const k = over ? 0 : count % TURN.length;
    return { eip: over ? STARTS[TURN.length] : STARTS[k], rcx: to + 64 * (turn + (k > 3 ? 1 : 0)),
        r9: TURNS - turn - (k > 6 ? 1 : 0), stores: turn * 8 + STORED[k] };
}

for (const layout of ['one run', 'a table'])
{
    for (const edge of ['page', 'frame'])
    {
        test(`a memset stopped anywhere is where its count says: ${layout}, a ${edge}'s edge`,
            async()=>{
                const hot = layout === 'a table' ? 2 ** 26 : 2 ** 29;
                const run = await createMemory({ memory: { hot, limit: 2 * hot,
                    ...layout === 'a table' ? {} : { window: 2 ** 31 } }, threads: 8 });
                /** @type {any} */
                const config = { bits: 64, space: 2 ** 33, memorySize: hot, trapPort: 0x1234,
                    entryVector: 0x7000, initialStack: 0x300000, engine, run,
                    cork: { hashSlots: 1 << 16, sliceMs: Infinity, clock: 'virtual',
                        worker: false, hotThreshold: 2 ** 30 } };
                await loadHostEngine(config);
                const host = createCorkHost({ ...config, memoryBudget: testAccount(),
                    pageFile: testPageFile() });
                // The edge lies between the first page and the second.
                const from = 0x1000000 + (edge === 'page' ? 0 : FRAME - PAGE);
                const second = from + PAGE;
                const frame = second & -FRAME;
                assert.ok(host.back(0xff0000, 0x1030000) && host.back(CODES, CODES + 0x100000));
                // A copy of the loop for each run, so that none is translated by another's.
                const copies = new Uint8Array(0x100000);
                for (let at = 0; at < copies.length; at += 64)
                {
                    copies.set(CODE, at);
                }
                host.writePhysical(CODES, copies);
                const old = new Uint8Array(3 * PAGE).fill(OLD);
                /** @type {Record<string, [() => unknown, (() => unknown)?]>} */
                const pages = {
                    plain: [()=>{}],
                    'closed beside': [()=>host.pageAccess(frame + 0x8000, PAGE, false),
                        ()=>host.pageAccess(frame + 0x8000, PAGE, true)],
                    held: [()=>host.holdPages(second, PAGE, true),
                        ()=>host.holdPages(second, PAGE, false)],
                    watched: [()=>host.takeWrites(second / PAGE, second / PAGE, [])],
                    code: [()=>host.cork().pages.set(second / PAGE, HAS_CODE),
                        ()=>host.cork().pages.clear(second / PAGE, HAS_CODE)],
                    out: [()=>host.frames().evictNow(frame, FRAME)],
                    trimmed: [()=>host.frames().trim(64)],
                };
                host.onHeldPage(()=>{
                    host.holdPages(second, PAGE, false);
                    return true;
                });
                let copy = 0;
                let translated = 0;
                const make = async(/** @type {number} */ at)=>{
                    host.cork().noteHot(at, 0);
                    let left = 1;
                    while (left > 0)
                    {
                        left = await host.cork().translatePending();
                    }
                    translated += host.cork().entryOf(at, 0) >= 0 ? 1 : 0;
                };
                /**
                 * Compares one end of a slice.
                 *
                 * @param {number} count @param {number} code @param {number} to
                 * @param {string} said
                 */
                const compare = (count, code, to, said)=>{
                    const want = stateAfter(count, to);
                    assert.equal(host.fault(), null, said);
                    assert.deepEqual([host.halted() ? want.eip : host.readReg32('eip') - code,
                        Number(host.readReg64('rcx')), Number(host.readReg64('r9'))],
                    [want.eip, want.rcx, want.r9], said);
                    const wanted = old.slice().fill(0, to - from, to - from + want.stores * 8);
                    assert.equal(Buffer.compare(host.readPhysical(from, 3 * PAGE), wanted), 0,
                        said);
                };
                let ends = 0;
                let at = 0;
                for (const length of LENGTHS)
                {
                    for (const [mode, { first, then }] of Object.entries(MODES))
                    {
                        for (const [page, [change, back]] of Object.entries(pages))
                        {
                            const offset = [0, 8, 24, 40, 56][at++ % 5];
                            const code = CODES + 64 * copy++;
                            const to = second - 1024 + offset;
                            host.writePhysical(from, old);
                            first !== undefined && await make(code + STARTS[first]);
                            change();
                            host.frames().settle();
                            host.writeReg64('rcx', BigInt(to));
                            host.writeReg64('rdx', 0n);
                            host.writeReg64('r9', BigInt(TURNS));
                            host.writeReg32('eip', code);
                            const said = `${mode}, ${page}, ${offset} from a turn's start,`
                                + ` slices of ${length}`;
                            let count = 0;
                            let slice = 0;
                            for (let over = false; !over; over = host.halted())
                            {
                                count += host.runSlice(length);
                                ends++;
                                compare(count, code, to, `${said}, after ${count}`);
                                slice++;
                                then !== undefined && slice === 1 + length % 5
                                    && await make(code + STARTS[then]);
                            }
                            back?.();
                        }
                    }
                }
                assert.ok(ends > 20_000 && translated > 1500, `${ends} ends, ${translated} made`);
                run.close();
            });
    }
}
