/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every pair of winmm, its A against its W: over seeded texts for one whose signature
 * carries text, over null arguments for all. A pair with text and no case here fails.
 */

import assert from 'node:assert/strict';
import { gatePairs, sideOf } from '../common/text.fixture.js';
import { createWinmmFunctions } from './functions.js';
import { createMmioFunctions } from './mmio.js';

const SND_ASYNC = 0x1;
const SND_FILENAME = 0x20000;
const SND_RESOURCE = 0x40004;
const [MCI_OPEN, MCI_INFO, MCI_CLOSE] = [0x803, 0x80a, 0x804];
const [OPEN_ELEMENT, OPEN_ALIAS, OPEN_TYPE, INFO_FILE] = [0x200, 0x400, 0x2000, 0x200];
const FILE = 'C:\\sound.wav';
const [MMIO_PARSE, MMIO_INSTALLPROC] = [0x100, 0x10000];
const [MMIOM_OPEN, MMIOM_RENAME] = [3, 6];
/** Where the program's I/O procedure is. */
const IO_PROCEDURE = 0x401000;
/** @param {string} name */
const fourcc = name=>new Uint32Array(Uint8Array.from(name, one=>one.charCodeAt(0)).buffer)[0];

/** A tenth of a second of 8 kHz mono 8-bit sound as a WAVE file. */
const WAVE = new Uint8Array(new Uint32Array([0x46464952, 36 + 800, 0x45564157, 0x20746d66,
    16, 1 | 1 << 16, 8000, 8000, 1 | 8 << 16, 0x61746164, 800, ...new Array(200).fill(0)]).buffer);

/** winmm at one width. @param {{ wide: boolean, base?: number, pointerSize?: 4 | 8 }} at */
const side = at=>sideOf({ ...at, make: (guest, bytes)=>{
    const base = at.base ?? 0;
    let next = base + 0x60000;
    const allocate = (/** @type {number} */ size)=>{
        const block = next;
        next += (size + 15) & ~15;
        return block;
    };
    /** @type {any[]} */
    const asked = [];
    /** What the program's I/O procedure was called with. @type {{ message: number, texts: string[] }[]} */
    const called = [];
    const winmm = createWinmmFunctions({ guest, now: ()=>0, allocate, free: ()=>{},
        readFile: async name=>{
            asked.push(name);
            if (name !== FILE)
            {
                return null;
            }
            const block = allocate(WAVE.length);
            bytes.set(WAVE, block - base);
            return { at: block, size: WAVE.length };
        },
        resource: (_module, name, type)=>{
            asked.push([name, type]);
            return null;
        } });
    const mmio = createMmioFunctions(/** @type {any} */ ({ guest, allocate, free: ()=>{},
        files: { stat: ()=>null },
        call: async(/** @type {number} */ entry, /** @type {number[]} */ [, message, ...names])=>{
            assert.equal(entry, IO_PROCEDURE);
            const text = at.wide ? guest.W : guest.A;
            called.push({ message, texts: names.map(one=>text.optional(one) ?? '') });
            return 0;
        } }));
    return { called, fns: /** @type {Record<string, any>} */ ({ ...winmm.table, ...mmio }), errors: [], asked };
} });

/** @typedef {ReturnType<typeof side>} Side */

/**
 * A text the call writes into rooms of every size.
 *
 * @param {Side} s @param {string} base @param {number} code  one it knows
 */
const errorText = (s, base, code)=>{
    const whole = s.buffer(200);
    const answers = [s.call(base, code, whole, 200)];
    const said = s.text.read(whole, 200);
    assert.ok(said.length > 0);
    for (const room of [0, 1, 5, said.length, said.length + 1])
    {
        const at = s.buffer(room);
        answers.push(s.call(base, code, at, room), s.holds(at, said, room));
    }
    return [said, answers, s.call(base, 0x7777, whole, 200)];
};

/** The parameter block MCI_OPEN takes. @param {Side} s @param {number[]} pointers */
const openBlock = (s, pointers)=>{
    const width = s.guest.pointerSize;
    const at = s.buffer(64);
    s.guest.fill(at, 0, 64);
    pointers.forEach((pointer, i)=>s.guest.setPtr(at + width + 4 + i * width, pointer));
    return at;
};

/**
 * mciSendCommand as the bridge hands it over: in a 64-bit process its DWORD_PTR flags whole,
 * here with something in the half no flag is in.
 *
 * @param {Side} s @param {number} id @param {number} message @param {number} flags
 * @param {number} at
 */
const sendCommand = (s, id, message, flags, at)=>
    s.fns[`mciSendCommand${s.wide ? 'W' : 'A'}`].handler([id, message,
        s.guest.pointerSize === 8 ? 1n << 60n | BigInt(flags) : flags, at]);

gatePairs(side, {
    waveOutGetErrorText: s=>errorText(s, 'waveOutGetErrorText', 2),
    waveInGetErrorText: s=>errorText(s, 'waveInGetErrorText', 2),
    midiOutGetErrorText: s=>errorText(s, 'midiOutGetErrorText', 2),
    midiInGetErrorText: s=>errorText(s, 'midiInGetErrorText', 2),
    mciGetErrorString: s=>errorText(s, 'mciGetErrorString', 257),
    waveOutGetDevCaps: s=>{
        const size = s.wide ? 84 : 52;
        const at = s.buffer(size);
        const answer = s.call('waveOutGetDevCaps', 0, at, size);
        return [answer, s.text.read(at + 8, 32), s.guest.u32(at + size - 12)];
    },
    PlaySound: async(s, text)=>{
        const name = s.put(s.kept(text));
        const file = await s.call('PlaySound', name, 0, SND_FILENAME | SND_ASYNC);
        const resource = await s.call('PlaySound', name, 0, SND_RESOURCE | SND_ASYNC);
        assert.ok(s.asked.length > 0 && [s.asked[0]].flat()[0] === s.kept(text));
        return [file, resource, await s.call('PlaySound', s.put(FILE), 0,
            SND_FILENAME | SND_ASYNC)];
    },
    sndPlaySound: async(s, text)=>{
        const answer = await s.call('sndPlaySound', s.put(s.kept(text)), SND_ASYNC);
        assert.equal(s.asked[0], s.kept(text));
        return answer;
    },
    mciSendString: async s=>{
        const at = s.buffer(64);
        const answers = [await s.call('mciSendString', s.put(`open ${FILE} alias s`), at, 64, 0),
            s.text.read(at, 64)];
        for (const room of [0, 1, 4, 64])
        {
            const cut = s.buffer(room);
            answers.push(await s.call('mciSendString', s.put('info s file'), cut, room, 0),
                s.holds(cut, FILE, room));
        }
        return answers;
    },
    mciSendCommand: async(s, text)=>{
        const alias = s.kept(text).replace(/[ \0]/g, '_') || 'none';
        const open = openBlock(s, [s.put('waveaudio'), s.put(FILE), s.put(alias)]);
        const answers = [await sendCommand(s, 0, MCI_OPEN,
            OPEN_ELEMENT | OPEN_ALIAS | OPEN_TYPE, open)];
        assert.equal(s.call('mciGetDeviceID', s.put(alias)), 1, 'by its alias');
        const width = s.guest.pointerSize;
        const info = s.buffer(64);
        const name = s.buffer(32);
        s.guest.setPtr(info + width, name);
        s.guest.set32(info + 2 * width, 32);
        answers.push(await sendCommand(s, 1, MCI_INFO, INFO_FILE, info),
            s.holds(name, FILE, 32), await sendCommand(s, 1, MCI_CLOSE, 0, 0));
        return answers;
    },
    ...Object.fromEntries(['waveInGetDevCaps', 'midiInGetDevCaps', 'midiOutGetDevCaps',
        'mixerGetDevCaps', 'mixerGetLineInfo', 'mixerGetLineControls'].map(name=>[name,
        (/** @type {Side} */ s)=>s.call(name, 0, s.buffer(64), 64)])),
    mmioOpen: async(s, text)=>{
        const name = s.kept(text).replace(/\0/g, '') || 'none';
        s.call('mmioInstallIOProc', fourcc('ABC '), IO_PROCEDURE, MMIO_INSTALLPROC);
        const answers = [await s.call('mmioOpen', s.put(`${name}.abc+x`), 0, 0)];
        assert.deepEqual(s.called.map(({ message, texts })=>[message, texts[0]]),
            [[MMIOM_OPEN, `${name}.abc+x`]], 'handed the name in the width it was installed by');
        for (const room of [4, 260])
        {
            const at = s.buffer(room);
            s.text.write(at, 'C:\\a.wav', room);
            answers.push(s.call('mmioOpen', at, 0, MMIO_PARSE) !== 0, s.text.read(at, room));
        }
        return answers;
    },
    mmioRename: async(s, text)=>{
        const [from, to] = [`${s.kept(text)}.abc+x`, `${s.kept(text)}-`];
        s.call('mmioInstallIOProc', fourcc('ABC '), IO_PROCEDURE, MMIO_INSTALLPROC);
        const answer = await s.call('mmioRename', s.put(from), s.put(to), 0, 0);
        assert.deepEqual(s.called.map(({ message, texts })=>[message, ...texts]),
            [[MMIOM_RENAME, from, to]]);
        return answer;
    },
    mmioStringToFOURCC: (s, text)=>[0, 0x10].map(flags=>
        s.call('mmioStringToFOURCC', s.put(s.kept(text)), flags)),
    mciGetDeviceID: (s, text)=>s.call('mciGetDeviceID', s.put(s.kept(text))),
    mciGetDeviceIDFromElementID: (s, text)=>
        s.call('mciGetDeviceIDFromElementID', 1, s.put(text)),
}, 23, {
    mmioOpen: 'mmio lays MMIOINFO out for a 32-bit process and cuts a block it allocates',
    mmioRename: 'the same',
});
