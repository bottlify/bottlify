/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetDeviceData in the guest (`inguest.js`): the code of both widths against its JavaScript, and
 * that JavaScript over the row the host keeps (`device-rows.js`) against a DirectInput that
 * answers every call itself, over seeded programs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { writeGuid } from '../../../system/guid.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { portOver } from '../../memory/pointers.fixture.js';
import { TEB, TEB64 } from '../../win32/kernel32/teb.js';
import { ROW } from './device-rows.js';
import { COMPILED } from './inguest.calls.js';
import * as sources from './inguest.js';
import { DI_OK, GUID_SysKeyboard, GUID_SysMouse, IID_IDirectInput8A, createDirectInput }
    from './seam.js';

const HANDED = 0x0badf00d;
const placedOf = (/** @type {32 | 64} */ bits)=>{
    const record = /** @type {any} */ (COMPILED.GetDeviceData.at(bits));
    return { GetDeviceData: { ...record, code: compiledAt(record, 0, 0) } };
};
const both = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
const only32 = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined, {}).same;

test('the places the guest code reads are the row\'s', async()=>{
    const text = await readFile(new URL('./inguest.js', import.meta.url), 'utf8');
    for (const name of /** @type {const} */ (['EMPTY', 'ASKED']))
    {
        assert.equal(Number(new RegExp(`^const ${name} = (\\d+);`, 'm').exec(text)?.[1]),
            ROW[name], name);
    }
});

test('GetDeviceData in the guest answers and writes as its JavaScript at both widths', ()=>{
    const next = random(7);
    const [BLOCK, LIMIT, TOP, AT] = [DATA + 0x1000, DATA + 0x80, DATA + 0x100, DATA + 0x20];
    for (let round = 0; round < 400; round++)
    {
        const count = next() % 3 ? LIMIT + 4 * (next() % 31)
            : [0, 0x10, LIMIT - 1, LIMIT - 4, TOP - 4, TOP - 3, TOP - 1, TOP][next() % 8];
        const stack = [DATA, [16, 20, 24, 0, 17][next() % 5], next() % 2 ? 0 : DATA + 0x200, count,
            next() % 2];
        const [has, empty, asked] = [next() % 8 !== 0, next() % 4 !== 0, next()];
        for (const wide of [false, true])
        {
            const own = new Uint8Array(0x120).fill(0x5a);
            const block = new Uint8Array(0x40);
            const put = (/** @type {Uint8Array} */ into, /** @type {number} */ at,
                /** @type {number} */ value)=>
            {
                const view = new DataView(into.buffer);
                view.setUint32(at, value, true);
                if (wide)
                {
                    view.setUint32(at + 4, 0, true);
                }
            };
            const view = new DataView(own.buffer);
            view.setUint32(0x20 + ROW.EMPTY, empty ? 1 : 0, true);
            view.setUint32(0x20 + ROW.ASKED, asked, true);
            put(own, wide ? 8 : 4, has ? AT : 0);
            put(block, wide ? TEB64.STACK_BASE : TEB.STACK_BASE, TOP);
            put(block, wide ? TEB64.STACK_LIMIT : TEB.STACK_LIMIT, LIMIT);
            const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, own], [BLOCK, block]]);
            (wide ? both.sameAt64 : only32)('GetDeviceData', { stack, memory, teb: BLOCK },
                { host: ()=>HANDED });
        }
    }
});

/** Where a program below keeps what it hands over, and its thread its stack. */
const [GUID, OUT, FORMAT, PROPERTY, ENTRIES, THREAD, STACK, STACK_END] = [0x400, 0x500, 0x600,
    0x700, 0x3000, 0x900, 0x1000, 0x1040];
/** The interfaces, and past them what the host allocates: not the program's to compare. */
const INTERFACES = 0x20000;
const HOSTS = 0x30000;
const WINDOW = 0x101;
const OTHER = 0x102;

/**
 * A program's DirectInput, a keyboard or a mouse of it, and its calls as the program makes them.
 *
 * @param {{ inGuest: boolean, version: number, mouse: boolean }} options
 */
function machine({ inGuest, version, mouse }){
    const bytes = new Uint8Array(0x40000);
    const guest = portOver(bytes);
    const into = { readMemory: (/** @type {number} */ at, /** @type {number} */ length)=>
        bytes.subarray(at, at + length),
    writeMemory: (/** @type {number} */ at, /** @type {Uint8Array} */ given)=>
        bytes.set(given, at) };
    /** @type {Map<number, { object: any, methods: any[] }>} */
    const published = new Map();
    let [nextInterface, nextBlock] = [INTERFACES, HOSTS];
    let time = 0;
    /** @type {(hwnd: number) => void} */
    let moved = ()=>{};
    const front = { active: 0, shown: WINDOW };
    /** @type {any[]} */
    const said = [];
    let device = 0;
    let answered = 0;
    const allocate = (/** @type {number} */ size)=>{
        nextBlock += size;
        return nextBlock - size;
    };
    /** @param {number} pointer @param {string} name @param {number[]} args */
    const inHost = (pointer, name, args)=>{
        const { object, methods } = /** @type {any} */ (published.get(pointer));
        return methods.find((/** @type {any} */ one)=>one.name === name).invoke(object, args) >>> 0;
    };
    /** @param {number[]} args */
    const read = args=>{
        if (!inGuest)
        {
            return inHost(device, 'GetDeviceData', args);
        }
        let left = false;
        const [size, data, count, flags] = args;
        const answer = sources.GetDeviceData(/** @type {any} */ ({ u32: guest.u32,
            setU32: guest.set32, ptr: guest.u32, teb: ()=>THREAD, pointerBytes: 4,
            host: ()=>{
                left = true;
                return inHost(device, 'GetDeviceData', args);
            } }), device, size, data, count, flags);
        answered += left ? 0 : 1;
        return answer >>> 0;
    };
    const dinput = createDirectInput({ guest, now: ()=>++time,
        publishInterface: (object, id)=>{
            const pointer = nextInterface;
            nextInterface += 16;
            published.set(pointer, { object, methods: object.interfaceFor(id).methods });
            guest.set32(pointer + 4, object.guestState());
            return pointer;
        },
        // A thread that waits for the event wakes and reads at once.
        signal: event=>{
            guest.set32(STACK, 4);
            said.push(['signal', event, read([16, ENTRIES, STACK, 1]), guest.u32(STACK)]);
        },
        allocate,
        windowKind: ()=>'top',
        foreground: ()=>front.active || front.shown,
        whenActivationMoves: listener=>{
            moved = listener;
            listener(front.active);
        },
        rows: inGuest ? { allocate, allocateCode: ()=>0 } : undefined });
    guest.set32(THREAD + TEB.STACK_BASE, STACK_END);
    guest.set32(THREAD + TEB.STACK_LIMIT, STACK);
    if (version === 0x0800)
    {
        writeGuid(into, GUID, IID_IDirectInput8A);
        assert.equal(dinput.libraries['DINPUT8.dll'].DirectInput8Create.handler(
            [0x400000, version, GUID, OUT, 0]), DI_OK);
    }
    else
    {
        assert.equal(dinput.libraries['DINPUT.dll'].DirectInputCreateA.handler(
            [0x400000, version, OUT, 0]), DI_OK);
    }
    const root = guest.u32(OUT);
    writeGuid(into, GUID, mouse ? GUID_SysMouse : GUID_SysKeyboard);
    assert.equal(inHost(root, 'CreateDevice', [GUID, OUT, 0]), DI_OK);
    device = guest.u32(OUT);
    // Any key or button, or an axis: enough for a format the device takes.
    [0x18, 0x10, 2, mouse ? 16 : 256, mouse ? 4 : 256, 0x8000].forEach((word, at)=>
        guest.set32(FORMAT + at * 4, word));
    for (let at = 0; at < (mouse ? 4 : 256); at++)
    {
        const axis = mouse && at < 2;
        [0, axis ? at * 4 : mouse ? 10 + at : at,
            (0x80000000 | (axis ? 0x00ffff03 : mouse ? 0x00ffff0c : 0x0c | at << 8)) >>> 0, 0]
            .forEach((word, of)=>guest.set32(0x8000 + at * 16 + of * 4, word));
    }
    return { bytes, guest, said, dinput, front,
        call: (/** @type {string} */ name, /** @type {number[]} */ args)=>(
            name === 'GetDeviceData' ? read(args) : inHost(device, name, args)),
        /** Another of the program's windows activated, or none. @param {number} hwnd */
        activate(hwnd){
            front.active = hwnd;
            moved(hwnd);
        },
        release: ()=>/** @type {any} */ (published.get(device)).object.release(),
        answered: ()=>answered };
}

test('a program whose empty reads the guest answers sees what one sees whose every read is the'
    + ' host\'s: seeded calls, input, windows and waits', ()=>{
    let [reads, inGuest, again, againInGuest] = [0, 0, 0, 0];
    /** What the host's answers were, so that none of them is missed. @type {Set<number>} */
    const answers = new Set();
    for (let seed = 1; seed <= 300; seed++)
    {
        const next = random(seed);
        const shape = { version: seed % 3 === 0 ? 0x0700 : 0x0800, mouse: seed % 2 === 0 };
        const [one, other] = [machine({ inGuest: true, ...shape }),
            machine({ inGuest: false, ...shape })];
        /** @param {(on: ReturnType<typeof machine>) => any} act @param {string} what */
        const same = (act, what)=>{
            const [ours, theirs] = [act(one), act(other)];
            assert.deepEqual(ours, theirs, `seed ${seed}: ${what}`);
            assert.deepEqual(one.said, other.said, `seed ${seed}: ${what}`);
            assert.ok(Buffer.from(one.bytes.subarray(0, INTERFACES)).equals(
                Buffer.from(other.bytes.subarray(0, INTERFACES))), `seed ${seed}: ${what} wrote`);
            return theirs;
        };
        const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            same(on=>on.call(name, args), `${name}(${args.map(arg=>arg.toString(16))})`);
        const buffer = (/** @type {number} */ size)=>{
            [20, 16, 0, 0, size].forEach((word, at)=>same(on=>
                on.guest.set32(PROPERTY + at * 4, word), 'a property'));
            call('SetProperty', 1, PROPERTY);
        };
        call('SetDataFormat', FORMAT);
        if (next() % 4)
        {
            call('SetEventNotification', 0x77);
        }
        buffer(1 + next() % 5);
        call('Acquire');
        for (let step = 0; step < 120; step++)
        {
            const kind = next() % 24;
            if (kind < 13)
            {
                const count = next() % 6 ? STACK + 4 * (next() % 15)
                    : [0x200, STACK_END][next() % 2];
                const room = 1 + next() % 3;
                same(on=>on.guest.set32(count, room), 'a count');
                const size = next() % 12 ? 16 + 4 * (next() % 2) : 24;
                reads++;
                const before = one.answered();
                const args = [size, next() % 3 ? ENTRIES : 0, count, next() % 4 ? 0 : 1];
                answers.add(call('GetDeviceData', ...args));
                assert.ok(count >= STACK && count < STACK_END || one.answered() === before,
                    'a count off the stack is the host\'s, bad or not');
                // Asked again with nothing between: found empty the first time by the host, it
                // is the guest's to say now, but for a window no activation told of, or a device
                // let go of, which before DirectInput 8 is read all the same.
                const left = one.guest.u32(count);
                if (count >= STACK && count < STACK_END && size !== 24 && args[3] === 0
                    && left === 0 && shape.version === 0x0800
                    && call('GetDeviceData', ...args) === DI_OK
                    && one.guest.u32(count) === 0 && one.front.active === WINDOW)
                {
                    again++;
                    againInGuest += one.answered() > before ? 1 : 0;
                }
            }
            else if (kind < 16)
            {
                const [code, down, x] = [1 + next() % 3, next() % 2 === 0, next() % 5 - 2];
                const move = next() % 2 === 0;
                same(on=>on.dinput.post(!shape.mouse ? { kind: 'key', code, down }
                    : move ? { kind: 'mouseMove', x, y: 1 } : { kind: 'mouseButton', code, down }),
                'input');
            }
            else if (kind === 16)
            {
                call('Acquire');
            }
            else if (kind === 17)
            {
                call('Unacquire');
            }
            else if (kind === 18)
            {
                call('Unacquire');
                buffer(next() % 5);
                call('Acquire');
            }
            else if (kind === 19)
            {
                // Exclusive or not, in the foreground alone or behind too.
                call('Unacquire');
                call('SetCooperativeLevel', next() % 2 ? WINDOW : OTHER, [5, 6, 10][next() % 3]);
                call('Acquire');
            }
            else if (kind === 20 || kind === 21)
            {
                const hwnd = [0, WINDOW, WINDOW, OTHER][next() % 4];
                same(on=>on.activate(hwnd), 'an activation');
            }
            else if (kind === 22)
            {
                // Shown by which windows there are, with none of them activated.
                const shown = [WINDOW, OTHER][next() % 2];
                same(on=>void (on.front.shown = shown), 'a window shown');
            }
            else
            {
                call('GetDeviceState', shape.mouse ? 16 : 256, 0x6000);
            }
        }
        assert.equal(same(on=>on.release(), 'the last reference'), 0);
        inGuest += one.answered();
        assert.equal(one.dinput.diagnostics().emptyInGuest, one.answered(), 'counted');
    }
    assert.ok(reads > 15_000 && inGuest > reads / 10, `${inGuest} of ${reads} in the guest`);
    assert.ok(again > 500 && againInGuest === again,
        `${againInGuest} of ${again} asked again`);
    assert.ok(answers.size >= 5, `answers ${[...answers].map(one=>one.toString(16))}`);
});
