/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProcessFunctions } from './process.js';
import { fakeMemory } from './harness.test.js';
import { guestWindow } from './guest-window.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { spreadLists } from './variadic.fixture.js';

const EINVAL = 22;
const ENOENT = 2;
const ECHILD = 10;

const build = ()=>{
    /** @type {number[]} */
    const errno = [];
    /** @type {string[]} */
    const said = [];
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: code=>void errno.push(code),
        divergence: api=>void said.push(api),
    }));
    return { fns, errno, said };
};

test('signal answers the handler a signal had, SIG_DFL to begin with', ()=>{
    const { fns, errno } = build();
    const SIGINT = 2;
    const SIGFPE = 8;
    assert.equal(fns.signal.handler([SIGINT, 0x401000]), 0, 'SIG_DFL');
    assert.equal(fns.signal.handler([SIGINT, 1]), 0x401000, 'the one set before');
    assert.equal(fns.signal.handler([SIGINT, 0]), 1, 'SIG_IGN');
    assert.equal(fns.signal.handler([SIGFPE, 0x402000]), 0, 'each signal its own');
    assert.deepEqual(errno, []);
    assert.equal(fns.signal.convention, 'cdecl');
    assert.equal(argBytesOf(fns.signal), 8);
});

test('signal refuses a number it does not know, and the runtime\'s own actions', ()=>{
    const { fns, errno } = build();
    assert.equal(fns.signal.handler([9, 0]), 0xffffffff, 'SIGKILL is no signal here');
    assert.equal(fns.signal.handler([0xffffffff, 0]), 0xffffffff);
    assert.equal(fns.signal.handler([2, 3]), 0xffffffff, 'SIG_SGE');
    assert.equal(fns.signal.handler([2, 4]), 0xffffffff, 'SIG_ACK');
    assert.deepEqual(errno, [EINVAL, EINVAL, EINVAL, EINVAL]);
    assert.equal(fns.signal.handler([2, 0]), 0, 'and a refused one changed nothing');
    for (const known of [4, 11, 15, 21, 22])
    {
        assert.equal(fns.signal.handler([known, 0]), 0, `signal ${known}`);
    }
});

test('at 64 bits signal\'s SIG_ERR is a pointer of -1 whole', ()=>{
    const fns = createProcessFunctions({ errno: ()=>{},
        guest: /** @type {any} */ ({ pointerSize: 8 }) });
    assert.equal(fns.signal.handler([9, 0]), 2n ** 64n - 1n);
});

test('system: there is no interpreter, and a command is ENOENT', ()=>{
    const { fns, errno, said } = build();
    assert.equal(fns.system.handler([0]), 0, 'system(NULL): no command interpreter');
    assert.deepEqual(errno, []);
    assert.equal(fns.system.handler([0x1000]), 0xffffffff);
    assert.equal(fns.system.handler([0x1000]), 0xffffffff);
    assert.deepEqual(errno, [ENOENT, ENOENT]);
    assert.deepEqual(said, ['system'], 'said once');
    assert.equal(fns.system.convention, 'cdecl');
});

test('_spawnl and _spawnv check their arguments as the runtime does', ()=>{
    const { fns, errno, launched } = launching(STRINGS);
    assert.equal(fns._spawnl.handler([5, 0x1000, 0x1100, 0]), 0xffffffff, 'no such mode');
    assert.equal(fns._spawnl.handler([0, 0, 0]), 0xffffffff, 'no image');
    assert.equal(fns._spawnv.handler([5, 0x1000, 0x2000]), 0xffffffff, 'no such mode');
    assert.equal(fns._spawnv.handler([0, 0, 0x2000]), 0xffffffff, 'no image');
    assert.deepEqual([errno, launched], [[EINVAL, EINVAL, EINVAL, EINVAL], []]);
    assert.deepEqual([fns._spawnl.convention, argBytesOf(fns._spawnv)], ['cdecl', 12]);
});

/**
 * A process table with an image `C:\\Game\\bf.exe` and strings in memory,
 * each at its offset in a window placed at `base`, and pointers there of
 * the process's width.
 *
 * @param {Record<number, string>} strings
 * @param {Record<number, number>} [pointers]
 * @param {{ base?: number, pointerSize?: 4 | 8 }} [place]
 */
const launching = (strings, pointers = {}, { base = 0, pointerSize = 4 } = {})=>{
    const guest = guestWindow(new Uint8Array(0x3000), { base, pointerSize });
    for (const [at, text] of Object.entries(strings))
    {
        guest.writeAnsi(base + Number(at), text);
    }
    for (const [at, value] of Object.entries(pointers))
    {
        guest.setPtr(base + Number(at), value === 0 ? 0 : base + value);
    }
    /** @type {Array<{ named: string, line: string, environment?: any }>} */
    const launched = [];
    /** @type {number[]} */
    const closed = [];
    /** @type {number[]} */
    const exited = [];
    /** @type {number[]} */
    const errno = [];
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: code=>void errno.push(code),
        guest,
        launch: (named, line, environment)=>{
            if (!/bf\.exe$/i.test(named))
            {
                return null;
            }
            launched.push({ named, line, ...environment ? { environment } : {} });
            return { handle: 0x40, threadHandle: 0x44 };
        },
        closeHandle: handle=>void closed.push(handle),
        exitProcess: code=>void exited.push(code),
        ended: async()=>7,
        child: handle=>(handle === 0x40 ? { handle } : null),
    }));
    return { guest, fns: spreadLists(fns, guest, base + 0x2f00), launched, closed, exited, errno };
};

const STRINGS = {
    0x1000: 'C:\\Game\\bf.exe', 0x1100: 'bf.exe',
    0x1200: '+restart', 0x1300: '7648' };

test('_spawnl starts the image with its arguments joined by spaces, as the runtime joins them',
    ()=>{
        const { fns, launched, closed } = launching(STRINGS);
        const P_NOWAIT = 1;
        assert.equal(fns._spawnl.handler([P_NOWAIT, 0x1000, 0x1100, 0x1200, 0x1300, 0, 0x9999]),
            0x40, 'the process handle');
        assert.deepEqual(launched, [{ named: 'C:\\Game\\bf.exe', line: 'bf.exe +restart 7648' }]);
        assert.deepEqual(closed, [0x44], 'the thread handle is the runtime\'s to close');
    });

test('_spawnl: _P_NOWAITO and _P_DETACH answer zero; _P_OVERLAY ends the caller',
    ()=>{
        const { fns, closed, exited } = launching(STRINGS);
        assert.equal(fns._spawnl.handler([3, 0x1000, 0x1100, 0]), 0, '_P_NOWAITO');
        assert.equal(fns._spawnl.handler([4, 0x1000, 0x1100, 0]), 0, '_P_DETACH');
        assert.deepEqual(closed, [0x44, 0x40, 0x44, 0x40]);
        fns._spawnl.handler([2, 0x1000, 0x1100, 0]);
        assert.deepEqual(exited, [0], '_P_OVERLAY');
    });

test('_spawnl: an image that is not there is ENOENT', ()=>{
    const { fns, launched, errno } = launching({ ...STRINGS, 0x1400: 'C:\\nothing.exe' });
    assert.equal(fns._spawnl.handler([1, 0x1400, 0x1400, 0]), 0xffffffff);
    assert.deepEqual(errno, [ENOENT]);
    assert.deepEqual(launched, []);
});

test('_P_WAIT answers the child\'s exit code once it ended, and _cwait by its handle', async()=>{
    const { guest, fns, closed, errno } = launching(STRINGS);
    assert.equal(await fns._spawnl.handler([0, 0x1000, 0x1100, 0]), 7);
    assert.deepEqual(closed, [0x44, 0x40]);
    assert.equal(await fns._cwait.handler([0x2000, 0x40, 0]), 0x40);
    assert.equal(guest.u32(0x2000), 7);
    assert.deepEqual(closed, [0x44, 0x40, 0x40]);
    assert.equal(fns._cwait.handler([0, 0x99, 0]), 0xffffffff);
    assert.deepEqual(errno, [ECHILD]);
});

test('each of the family is there, its environment after its arguments', ()=>{
    const { fns, launched, exited } = launching({ ...STRINGS, 0x1500: 'A=1', 0x1540: '=C:=C:\\x' },
        { 0x2000: 0x1100, 0x2004: 0x1200, 0x2008: 0, 0x2100: 0x1500, 0x2104: 0x1540, 0x2108: 0 });
    const names = ['spawn', 'exec'].flatMap(verb=>['l', 'le', 'lp', 'lpe', 'v', 've', 'vp', 'vpe']
        .flatMap(form=>[`_${verb}${form}`, `_w${verb}${form}`]));
    assert.deepEqual(names.filter(name=>typeof fns[name]?.handler !== 'function'), []);
    const asked = { named: 'C:\\Game\\bf.exe', line: 'bf.exe +restart',
        environment: { A: '1', '=C:': 'C:\\x' } };
    fns._spawnle.handler([1, 0x1000, 0x1100, 0x1200, 0, 0x2100]);
    fns._spawnve.handler([1, 0x1000, 0x2000, 0x2100]);
    fns._execle.handler([0x1000, 0x1100, 0x1200, 0, 0x2100]);
    fns._execve.handler([0x1000, 0x2000, 0x2100]);
    assert.deepEqual(launched, [asked, asked, asked, asked]);
    assert.deepEqual(exited, [0, 0]);
});

test('_spawnv reads argv up to its NULL', ()=>{
    const { fns, launched } = launching(STRINGS,
        { 0x2000: 0x1100, 0x2004: 0x1200, 0x2008: 0, 0x200c: 0x1300 });
    assert.equal(fns._spawnv.handler([1, 0x1000, 0x2000]), 0x40);
    assert.deepEqual(launched, [{ named: 'C:\\Game\\bf.exe', line: 'bf.exe +restart' }]);
});

test('at 64 bits past 4 GiB: _spawnv reads argv\'s pointers whole, eight bytes each', ()=>{
    const base = 0x100000000;
    // The image's name at the window's first byte: its low dword is zero.
    const { fns, launched } = launching({ 0: 'C:\\Game\\bf.exe', 0x1100: 'bf.exe',
        0x1200: '+restart' }, { 0x2000: 0x1100, 0x2008: 0x1200, 0x2010: 0 },
    { base, pointerSize: 8 });
    assert.equal(fns._spawnv.handler([1, base, base + 0x2000]), 0x40);
    assert.deepEqual(launched, [{ named: 'C:\\Game\\bf.exe', line: 'bf.exe +restart' }]);
});

test('raise ignores, ends the process by default, or runs the handler set', async()=>{
    /** @type {number[]} */
    const errno = [];
    /** @type {Array<[number, number[]]>} */
    const called = [];
    /** @type {number[]} */
    const exited = [];
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: code=>void errno.push(code),
        callGuest: async(entry, args)=>{
            called.push([entry, args]);
            return 0;
        },
        exitProcess: code=>void exited.push(code),
    }));
    const SIGINT = 2;
    const SIGFPE = 8;
    const SIGTERM = 15;
    assert.equal(fns.raise.convention, 'cdecl');
    assert.equal(argBytesOf(fns.raise), 4);

    assert.equal(await fns.raise.handler([5]), 0xffffffff, 'a signal the runtime does not know');
    assert.deepEqual(errno, [EINVAL]);

    fns.signal.handler([SIGINT, 1]);
    assert.equal(await fns.raise.handler([SIGINT]), 0, 'SIG_IGN');
    assert.deepEqual(called, []);
    assert.deepEqual(exited, []);

    fns.signal.handler([SIGFPE, 0x401000]);
    assert.equal(await fns.raise.handler([SIGFPE]), 0);
    assert.deepEqual(called, [[0x401000, [SIGFPE, 0x8c]]], 'SIGFPE is given _FPE_EXPLICITGEN');
    assert.equal(fns.signal.handler([SIGFPE, 0]), 0,
        'the handler was put back to SIG_DFL before it ran');

    fns.signal.handler([SIGINT, 0x402000]);
    await fns.raise.handler([SIGINT]);
    assert.deepEqual(called[1], [0x402000, [SIGINT]]);

    await fns.raise.handler([SIGTERM]);
    assert.deepEqual(exited, [3], 'SIG_DFL is _exit(3)');
});

test('_spawnvp and _spawnlp are _spawnv and _spawnl', ()=>{
    const { fns } = build();
    assert.equal(fns._spawnvp, fns._spawnv);
    assert.equal(fns._spawnlp, fns._spawnl);
});

test('at 64 bits past 4 GiB: __pxcptinfoptrs\'s cell is a whole pointer, kept whole', async()=>{
    const base = 0x100000000;
    const bytes = new Uint8Array(0x100).fill(0xcc);
    const view = new DataView(bytes.buffer);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    /** @type {number[]} */
    const seen = [];
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: ()=>{},
        allocate: ()=>base + 0x10,
        guest,
        callGuest: async()=>seen.push(guest.ptr(base + 0x10)) && 0,
    }));
    const cell = fns.__pxcptinfoptrs.handler([]);
    assert.equal(cell, base + 0x10);
    assert.equal(view.getBigUint64(0x10, true), 0n, 'null, all eight bytes of it');
    guest.setPtr(cell, base + 0x80);
    fns.signal.handler([11, 0x140001000]);
    assert.equal(await fns.raise.handler([11]), 0);
    assert.deepEqual(seen, [0], 'null while the handler runs');
    assert.equal(guest.ptr(cell), base + 0x80, 'the pointer back, whole');
});

test('__pxcptinfoptrs: a thread\'s cell, null while an exception signal\'s handler runs', async()=>{
    // Wine's msvcrt test___pxcptinfoptrs: SIGSEGV's handler sees null, and
    // the value set before comes back after; SIGABRT's sees it unchanged.
    const memory = fakeMemory();
    /** @type {number[]} */
    const seen = [];
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: ()=>{},
        allocate: memory.allocate,
        guest: memory.guest,
        callGuest: async()=>{
            seen.push(memory.u32(cell));
            return 0;
        },
    }));
    const cell = fns.__pxcptinfoptrs.handler([]);
    assert.notEqual(cell, 0);
    assert.equal(memory.u32(cell), 0);
    assert.equal(fns.__pxcptinfoptrs.handler([]), cell, 'one cell a thread');
    memory.setU32(cell, 0xdeadbeef);
    for (const signal of [11, 22])
    {
        fns.signal.handler([signal, 0x5000]);
        assert.equal(await fns.raise.handler([signal]), 0);
        assert.equal(memory.u32(cell), 0xdeadbeef);
    }
    assert.deepEqual(seen, [0, 0xdeadbeef]);
});

test('_popen is refused as system is, and _pclose knows no stream of its', ()=>{
    // Wine's msvcrt test__popen: _pclose of a stream _popen did not open is
    // -1 with EBADF.
    const { fns, errno, said } = build();
    const EBADF = 9;
    assert.equal(fns._popen.handler([0x1000, 0x2000]), 0);
    assert.equal(fns._wpopen.handler([0x1000, 0x2000]), 0);
    assert.deepEqual(errno, [ENOENT, ENOENT]);
    assert.deepEqual(said, ['_popen', '_wpopen'], 'each refusal reported');
    assert.equal(fns._pclose.handler([0xdeadbeef]) | 0, -1);
    assert.equal(errno.at(-1), EBADF);
});

test('a suspended signal never restores a cell handed to another thread', async()=>{
    const memory = fakeMemory();
    const cell = memory.allocate(4);
    const thread = { tebAddress: 0x1000 };
    const fns = /** @type {Record<string, any>} */ (createProcessFunctions({
        errno: ()=>{}, guest: memory.guest, currentThread: ()=>thread,
        allocate: ()=>assert.fail('the process block owns the cell'),
        exceptionCell: teb=>teb === 0x1000 ? cell : 0,
        callGuest: async()=>{
            assert.equal(memory.u32(cell), 0);
            thread.tebAddress = 0;
            memory.setU32(cell, 42);
            return 0;
        },
    }));
    assert.equal(fns.__pxcptinfoptrs.handler([]), cell);
    memory.setU32(cell, 123);
    fns.signal.handler([11, 0x5000]);
    assert.equal(await fns.raise.handler([11]), 0);
    assert.equal(memory.u32(cell), 42);
    assert.equal(fns.__pxcptinfoptrs.handler([]), 0);
});
