/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import * as engine from '@bottlify/cork';
import { createMemory } from '@bottlify/cellar';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { spinProgram } from '../../../../../../tools/fixtures/spin-program.mjs';
import { createApp } from '../../../app.js';
import { createRunAccount } from '../../cache/account.js';
import { createCorkHost } from './cork-host.js';
import { openStretch, packStretch, playStretch, stretchRecorder, trimStretch }
    from './stretch.js';

/** @param {string} name */
const fixture = name=>new URL(`../../../../test/fixtures/${name}`, import.meta.url);
/** The same program at both widths. */
const ARCHIVES = { 32: 'archive.exe', 64: 'archive64.exe' };
/** Where the state's first x87 register lies, past the registers, both EIPs and the flags. */
const X87_REGISTER = 44;
/** Where the stretch begins in the run and how long it is, in instructions. */
const FROM = 2e6;
const LENGTH = 2e6;
/** Where stretch64.exe keeps what its threads share: 9 GiB. */
const FAR = 0x240000000;

/** A run of two threads racing for an archive's shared state, begun with stretches on.
 * @param {32 | 64} [bits] */
const started = async(bits = 32)=>createApp({
    executable: new Uint8Array(readFileSync(fixture(ARCHIVES[bits]))),
    exitNotice: false, commandLine: 'archive.exe |opens 500 20000 1',
    cpu: { cores: 1, stretch: true }, cork: { config: { clock: 'virtual' } } });

/** A stretch of that run, its memory summed at every trap, as its file's bytes.
 * @param {32 | 64} [bits] */
async function recorded(bits){
    const app = await started(bits);
    const asked = app.debug.stretch({ from: FROM, instructions: LENGTH, proof: 1 });
    await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
    const { record, instructions } = await asked;
    await app.dispose();
    assert.ok(instructions >= LENGTH);
    return Buffer.concat(packStretch(record));
}

/**
 * The host a record's program ran on, with nothing in it.
 * @param {any} record @param {Record<string, any>} cork
 */
async function bareHost(record, cork){
    const run = await createMemory({ memory: { hot: 2 ** 28, window: 2 ** 31 } });
    const { routines, ...config } = record.header.config;
    return createCorkHost({ ...config, engine, run, memoryBudget: createRunAccount(run),
        cork: { clock: 'virtual', worker: false, sliceMs: Infinity, helpersAlso: routines,
            ...cork } });
}

/** @param {any} record @param {Record<string, any>} cork @param {object} [how] */
const played = async(record, cork, how)=>playStretch(await bareHost(record, cork), record, how);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a stretch of a ${bits}-bit run plays on a bare host, translated in any way or not at all,`
    + ' whatever it counts, and what the host did that the record lacks is found', async()=>{
        await engine.loadInterpreter();
        const bytes = await recorded(bits);
        const record = openStretch(new Uint8Array(bytes));
        const said = await Promise.all([{}, { helpers: false }, { translate: false }]
            .map(cork=>played(record, cork)));
        assert.ok(said[0].crossings > 10, `${said[0].crossings} crossings`);
        for (const one of said)
        {
            assert.equal(one.crossings, said[0].crossings);
            assert.equal(one.instructions, record.header.instructions);
        }

        // One byte of the image otherwise than it was: a store of the host's not recorded.
        const other = openStretch(new Uint8Array(bytes));
        other.image[0][4 + 0x40] ^= 1;
        await assert.rejects(played(other, {}), /stretch: /);
        // And a record of a crossing the program does not make.
        const elsewhere = openStretch(new Uint8Array(bytes));
        // An entry's EIP, after how it stopped, its value and its count.
        elsewhere.journal[0][bits === 64 ? 20 : 16] ^= 1;
        await assert.rejects(played(elsewhere, {}), /stretch: not measured/);
        assert.throws(()=>openStretch(new Uint8Array(bytes.subarray(0, bytes.length - 4))),
            /cut short/);
    });

    test(`a ${bits}-bit stretch without the pages its program never meets plays as the whole one,`
    + ' whatever plays it, and a page kept otherwise than it was is found', async()=>{
        await engine.loadInterpreter();
        const whole = openStretch(new Uint8Array(await recorded(bits)));
        const pagesOf = (/** @type {any} */ { image })=>image.reduce(
            (/** @type {number} */ all, /** @type {Uint8Array} */ piece)=>all + piece.length, 0) / 4100;
        /** @type {Set<number>} */
        const touched = new Set();
        const first = await played(whole, {}, { proof: false, touched });
        const left = trimStretch(whole, touched);
        assert.equal(pagesOf(left), touched.size);
        assert.ok(touched.size > 0 && touched.size < pagesOf(whole),
            `${touched.size} of ${pagesOf(whole)} pages`);
        // Its sums are still the whole memory's.
        await assert.rejects(played(left, {}), /is not the recorded one/);

        await played(left, {}, { proof: 'anew' });
        const bytes = Buffer.concat(packStretch(left));
        for (const cork of [{}, { translate: false }])
        {
            assert.deepEqual(await played(openStretch(new Uint8Array(bytes)), cork), first);
        }
        const other = openStretch(new Uint8Array(bytes));
        other.image[0][4 + 0x40] ^= 1;
        await assert.rejects(played(other, {}), /stretch: /);
    });
}

test('a 64-bit stretch past 8 GiB: stores of the system\'s, pages given, closed and taken back, a'
    + ' loop cut there, and a page that lies 8 GiB off is found', async()=>{
    await engine.loadInterpreter();
    /** @param {{ from: number, instructions: number }} span */
    const taken = async span=>{
        const app = await createApp({
            executable: new Uint8Array(readFileSync(fixture('stretch64.exe'))),
            exitNotice: false, cpu: { cores: 1, stretch: true },
            cork: { config: { clock: 'virtual' } } });
        const asked = app.debug.stretch({ ...span, proof: 1 });
        await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
        // Before the answer is waited for: a run that ended first says so only then.
        await Promise.all([app.dispose(), asked]);
        return Buffer.concat(packStretch((await asked).record));
    };
    const bytes = new Uint8Array(await taken({ from: 0, instructions: 4.5e7 }));
    const { header, journal } = openStretch(bytes);
    assert.equal(header.version, 5);
    // Its first round's registers are the same at every turn, so the memory is asked for.
    const [{ stores }] = header.cutAt;
    assert.ok(header.cuts >= 2 && stores.length > 0 && stores[0] >= FAR, JSON.stringify(stores));
    for (const cork of [{}, { helpers: false }, { flatSpace: false }, { translate: false }])
    {
        const { crossings, sums } = await played(openStretch(bytes), cork);
        assert.ok(crossings > 150 && sums > 100, `${crossings} crossings, ${sums} sums`);
    }
    // A store of the system's there (2, its address, its length), the address's high word lost:
    // made in the block 8 GiB below.
    const lost = openStretch(bytes.slice());
    const words = new Uint32Array(lost.journal[0].slice().buffer);
    const store = words.findIndex((word, k)=>word === 2 && words[k + 2] === FAR / 2 ** 32 >>> 0
        && words[k + 1] - FAR % 2 ** 32 >>> 0 < 0x10000 && words[k + 4] === 0);
    assert.ok(store > 0);
    words[store + 2] = 0;
    await assert.rejects(played({ ...lost, journal: [new Uint8Array(words.buffer),
        ...journal.slice(1)] }, {}), /is not the recorded one/);

    // The page nobody reads again, put 8 GiB on, where the program has one of zeros.
    const moved = openStretch(new Uint8Array(await taken({ from: 3000, instructions: 2.5e7 })));
    const page = FAR / 4096 - 2 ** 21 + 8;
    const view = new DataView(moved.image[0].buffer, moved.image[0].byteOffset,
        moved.image[0].byteLength);
    let at = 0;
    while (view.getUint32(at, true) !== page)
    {
        at += 4100;
    }
    await played(moved, {});
    view.setUint32(at, page + 2 ** 21, true);
    await assert.rejects(played(moved, {}), /is not the recorded one/);
});

test('a record of version 2, kept from the recorder that wrote it, plays', async()=>{
    await engine.loadInterpreter();
    const kept = zstdDecompressSync(readFileSync(fixture('archive.stretch2.zst')));
    for (const cork of [{}, { flatSpace: false }, { translate: false }])
    {
        const record = openStretch(new Uint8Array(kept));
        assert.equal(record.header.version, 2);
        const { crossings, sums, instructions } = await played(record, cork);
        assert.deepEqual([crossings, sums, instructions], [44, 40, 1010169]);
    }
});

for (const turn of /** @type {const} */ (['draws', 'still', 'copies', 'adds',
    'drawsAdds', 'fills', 'moved']))
{
    test('a turn cut in a loop that makes no call goes on, however it is played, at the turn of'
        + ` the loop where it was cut${{ draws: '', still: ', its registers the same at every one',
            copies: ', a rep in every one', adds: ', counting in an SSE register',
            drawsAdds: ', an SSE register with a part in it that others have too',
            fills: ', a ring written round', moved: ', on a stack of its own' }[turn]}`,
    async()=>{
        await engine.loadInterpreter();
        const app = await createApp({ executable: spinProgram({ rounds: 4, turn }),
            exitNotice: false, cpu: { cores: 1, stretch: true },
            cork: { config: { clock: 'virtual' } } });
        const asked = app.debug.stretch({ from: 1000, instructions: 5e7, proof: 1 });
        await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
        const { record } = await asked;
        await app.dispose();
        const { cuts, cutAt } = record.header;
        const tellsInRegisters = !['still', 'copies', 'moved', 'fills'].includes(turn);
        assert.ok(cuts >= 2, `${cuts} cuts`);
        assert.equal(cutAt.length, cuts);
        const bytes = Buffer.concat(packStretch(record));
        for (const cork of [{}, { helpers: false }, { translate: false }])
        {
            await played(openStretch(new Uint8Array(bytes)), cork);
        }
        // Half of an odd number of instructions is no number of them: an interpreter asked for it
        // made none, for good.
        const odd = openStretch(new Uint8Array(bytes));
        odd.header.cutAt.forEach((/** @type {any} */ cut)=>{
            cut.watched |= 1;
        });
        await played(odd, { translate: false });
        // The memory is asked for where some turn's registers are another's alone: a ring's
        // ranges are as many as its words, and what a frame was given uninitialised may be stale.
        const record0 = openStretch(new Uint8Array(bytes));
        const host = await bareHost(record0, {});
        const { readPhysical } = host;
        let reads = 0;
        host.readPhysical = (/** @type {any[]} */ ...args)=>{
            reads++;
            return readPhysical(...args);
        };
        playStretch(host, record0, { proof: false });
        const ranges = cutAt.reduce((/** @type {number} */ all, /** @type {any} */ cut)=>
            all + cut.stores.length / 2, 0);
        // An SSE register may be a stale one, so where it alone tells the memory is asked too.
        assert.equal(ranges === 0, tellsInRegisters && turn !== 'adds', `${ranges} ranges`);
        // What lies under esp is no part of the loop's memory: a known routine leaves it other.
        for (const { state: held, stores } of cutAt)
        {
            const esp = new DataView(Uint8Array.from(held).buffer).getUint32(4 * 4, true);
            const under = stores.some((/** @type {number} */ at, /** @type {number} */ k)=>
                k % 2 === 0 && at < esp && at + stores[k + 1] > esp - 16);
            assert.ok(turn === 'moved' ? stores.length > 0 : !under, 'a store under esp');
        }
        tellsInRegisters && assert.ok(reads <= 4 * ranges + 100,
            `${reads} reads for ${ranges} ranges`);
        // The value of an x87 register that is empty may be a stale one, and is told.
        const empty = openStretch(new Uint8Array(bytes));
        empty.header.cutAt[0].state[X87_REGISTER] ^= 0xff;
        assert.ok((await played(empty, {})).excused.includes('an empty x87 register'));
        // Without the words the loop stores, its registers alone tell one turn of it from
        // another, or do not.
        const bare = openStretch(new Uint8Array(bytes));
        bare.header.cutAt.forEach((/** @type {any} */ cut)=>Object.assign(cut,
            { stores: [], sum: 0 }));
        if (!tellsInRegisters)
        {
            await assert.rejects(played(bare, {}), /stretch: the memory at/);
        }
        else
        {
            await played(bare, {});
        }
        // A byte of an SSE register that has no part in the loop may be a stale one, and is told;
        // a general register is never excused, told by the loop or not.
        const stale = openStretch(new Uint8Array(bytes));
        const [{ state, tells }] = stale.header.cutAt;
        // The SSE registers lie 179 bytes into the state.
        const [EDI, XMM1, XMM7] = [7 * 4, 179 + 16, 179 + 7 * 16];
        assert.ok(!tells.includes(EDI) && !tells.includes(XMM7), 'no part of the loop');
        state[XMM7] ^= 1;
        const { excused } = await played(stale, {});
        assert.ok(excused.includes('xmm'), `${excused}`);
        for (const byte of [EDI, ...tells.slice(0, 1)])
        {
            state[byte] ^= 1;
            await assert.rejects(played(stale, {}), /stretch: not measured/);
            state[byte] ^= 1;
        }
        // What the loop adds up in xmm1 is asked for where it alone tells a turn, and not
        // where eax does as well: a known routine leaves such a register otherwise.
        assert.equal(tells.includes(XMM1), turn === 'adds');
        if (turn === 'adds' || turn === 'drawsAdds')
        {
            state[XMM7] ^= 1;
            state[XMM1] ^= 1;
            await (turn === 'adds' ? assert.rejects(played(stale, {}), /stretch: not measured/)
                : played(stale, {}));
        }
        // Words the loop never has.
        const elsewhere = openStretch(new Uint8Array(bytes));
        elsewhere.header.cutAt[0].sum ^= 1;
        await assert.rejects(played(elsewhere, {}),
            /arrivals at the place, [1-9]\d* in its state, .* the loop's memory other/);
        const other = openStretch(new Uint8Array(bytes));
        // Which turn it was cut in, and so what edi had, is the clock's.
        const had = other.header.cutAt[0].state[EDI];
        other.header.cutAt[0].state[EDI] ^= 0x40;
        await assert.rejects(played(other, {}), new RegExp(', 0 in its state, .* from the count, '
            + `regs\\+28 ${had.toString(16)} for ${(had ^ 0x40).toString(16)}(, |$)`));
    });
}

test('an MMX register read after emms has its value in a play as in the run', async()=>{
    await engine.loadInterpreter();
    // edi = 400; L: movq mm0, [x]; emms; GetACP(); movq [y], mm0; emms; mov eax, [y];
    // add [sum], eax; inc dword [x]; dec edi; jnz L; ExitProcess([sum])
    const executable = buildExe({ imports: { 'KERNEL32.dll': ['GetACP', 'ExitProcess'] },
        codeSize: 0x1000, data: { x: [7, 0, 0, 0, 1, 2, 3, 4], y: new Array(8).fill(0),
            sum: [0, 0, 0, 0] },
        code: ({ iat, at })=>{
            const u32 = (/** @type {number} */ value)=>[...new Uint8Array(
                Uint32Array.of(value).buffer)];
            const turn = [0x0f, 0x6f, 0x05, ...u32(at('x')), 0x0f, 0x77,
                0xff, 0x15, ...u32(iat('GetACP')), 0x0f, 0x7f, 0x05, ...u32(at('y')), 0x0f, 0x77,
                0xa1, ...u32(at('y')), 0x01, 0x05, ...u32(at('sum')), 0xff, 0x05, ...u32(at('x')),
                0x4f];
            return [0xbf, ...u32(400), ...turn, 0x0f, 0x85, ...u32(-(turn.length + 6)),
                0xff, 0x35, ...u32(at('sum')), 0xff, 0x15, ...u32(iat('ExitProcess'))];
        } });
    const app = await createApp({ executable, exitNotice: false, cpu: { cores: 1, stretch: true },
        cork: { config: { clock: 'virtual' } } });
    const asked = app.debug.stretch({ from: 0, instructions: 4000, proof: 1 });
    const code = await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
    const { record } = await asked;
    await app.dispose();
    assert.equal(code, 400 * 7 + 400 * 399 / 2, 'what the loop adds up');
    const bytes = Buffer.concat(packStretch(record));
    for (const cork of [{}, { translate: false }])
    {
        const { crossings } = await played(openStretch(new Uint8Array(bytes)), cork);
        assert.ok(crossings > 100, `${crossings} crossings`);
    }
});

test('a record of another form is refused by name, one from before cuts had theirs is read',
    async()=>{
        await engine.loadInterpreter();
        const { header, ...pieces } = openStretch(new Uint8Array(await recorded()));
        const as = (/** @type {object} */ how)=>openStretch(new Uint8Array(Buffer.concat(
            packStretch({ header: { ...header, ...how }, ...pieces }))));
        assert.throws(()=>as({ version: 2, cutAt: [[1, 2, 3]] }),
            /not measured, a record of version 2 with its cuts in another form/);
        assert.throws(()=>as({ version: 3, cutAt: [{ state: [1] }] }), /in another form/);
        await played(as({ version: 3, cutAt: [] }), {});
        assert.throws(()=>as({ version: 1, cutAt: undefined }), /not measured, .* version 1,/);
        await played(as({ version: 2, cutAt: undefined }), {});
        assert.throws(()=>as({ version: 5 }), /not measured, .* version 5, not 4/);
        assert.throws(()=>as({ version: 4, config: { ...header.config, bits: 64 } }),
            /not measured, .* version 4, not 5/);
    });

test('a run whose writes are watched is not recorded, and says so', async()=>{
    await assert.rejects(createApp({ executable: spinProgram(), exitNotice: false,
        cpu: { cores: 1, stretch: true }, cork: { config: { clock: 'virtual',
            watchWrites: [{ address: 0x401000, length: 4 }] } } }), /recorded without it/);
});

test('no other thread closes a page of a run recorded to read it in place', async()=>{
    await engine.loadInterpreter();
    const { header } = openStretch(new Uint8Array(await recorded()));
    const host = await bareHost({ header }, {});
    assert.equal(host.storesTested(0x400000, 4096), true, 'a page could be held');
    stretchRecorder(host, engine, header.config);
    assert.equal(host.storesTested(0x400000, 4096), false);
});

test('a stretch the run ends before is an answer that says so', async()=>{
    const app = await started();
    const asked = assert.rejects(app.debug.stretch({ from: 1e12, instructions: 1 }),
        /not measured, the run ended first/);
    await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
    await app.dispose();
    await asked;
});

test('a cut whose place was not met again is met, the address before EIP left to the tier',
    async()=>{
        await engine.loadInterpreter();
        // One long loop with a branch of its own in every turn, and no crossing but at the end.
        const executable = buildExe({ imports: { 'KERNEL32.dll': ['GetACP', 'ExitProcess'] },
            codeSize: 0x1000, data: { sum: [0, 0, 0, 0] },
            code: ({ iat, at })=>{
                const u32 = (/** @type {number} */ value)=>[...new Uint8Array(
                    Uint32Array.of(value).buffer)];
                // esi = 9e6 turns; L: imul eax, eax, a; add eax, c; mov edx, eax; shr edx, 28;
                // jnz over; push edx; pop edx; over: add [sum], edx; dec esi; jnz L
                const turn = [0x69, 0xc0, ...u32(1103515245), 0x05, ...u32(12345), 0x89, 0xc2,
                    0xc1, 0xea, 0x1c, 0x75, 0x02, 0x50, 0x5a, 0x01, 0x15, ...u32(at('sum')), 0x4e];
                return [0x31, 0xc0, 0xbe, ...u32(9e6), 0xff, 0x15, ...u32(iat('GetACP')), ...turn,
                    0x0f, 0x85, ...u32(-(turn.length + 6)), 0xff, 0x15, ...u32(iat('GetACP')),
                    0x6a, 0x00, 0xff, 0x15, ...u32(iat('ExitProcess'))];
            } });
        const app = await createApp({ executable, exitNotice: false, cpu: { cores: 1,
            stretch: true },
        cork: { config: { clock: 'virtual' } } });
        const asked = app.debug.stretch({ from: 0, instructions: 5e7, proof: 1 });
        await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
        const { record } = await asked;
        await app.dispose();
        const { cutAt } = record.header;
        assert.ok(cutAt.length > 0);
        // As of a place not met again, where nothing is known to tell nothing.
        cutAt[0].tells = [...cutAt[0].state.keys()];
        const bytes = Buffer.concat(packStretch(record));
        for (const cork of [{}, { translate: false }])
        {
            const { excused } = await played(openStretch(new Uint8Array(bytes)), cork);
            assert.ok(excused.every(what=>what === 'previousIp'), `${excused}`);
        }
    });
