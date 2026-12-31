/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The files the guest reads by itself (`kernel32/file-guest.js`) while another process of the run
 * changes them: two programs that take turns by events, each in a worker of its own, down both
 * roads. The other writes the file, cuts it, makes it longer, by its own name and by a hard link's,
 * renames it, copies another over it and puts another in its place; the first reads before and
 * after each turn, through opens that stay, and folds what it saw into its exit code. By the guest
 * a read comes to the host only where something changed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, random, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { patterned } from '../../../tools/fixtures/file-programs.mjs';

const [READ, WRITE, SHARE_ALL, OPEN_EXISTING, CREATE_ALWAYS] = [0x80000000, 0x40000000, 7, 3, 2];
const [INFINITE, TURNS, SIZE] = [0xffffffff, 24, 60_000];
/** What each is known by: `linked` is another name of the first. */
const FILES = /** @type {const} */ (['one', 'two', 'linked']);
const text = { path: 'C:\\App\\other.exe', go: 'files-go', done: 'files-done',
    ...Object.fromEntries(FILES.map(name=>[name, `C:\\${name}.bin`])), spare: 'C:\\spare.bin' };
const EVENTS = { goes: 8, does: 8 };
/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** @param {Writer} w */
const openEvents = w=>{
    w.call('CreateEventA', [0, 0, 0, at('go')]);
    w.keep('goes');
    w.call('CreateEventA', [0, 0, 0, at('done')]);
    w.keep('does');
};

/** What the other does at each turn, and where. @param {number} seed */
function turnsOf(seed){
    const pick = random(seed);
    return Array.from({ length: TURNS }, (_, turn)=>({
        what: turn < 2 ? 'write' : ['write', 'write', 'write', 'cut', 'grow', 'same', 'rename',
            'replace', 'copy', 'copy', 'nothing', 'nothing'][pick(12)],
        file: FILES[pick(3)], place: pick(12_000) * 4, value: pick(2 ** 30),
        /** Whether the first writes too, and by which name. */
        mine: pick(4) === 0 ? FILES[pick(3)] : null,
    }));
}
/** @typedef {ReturnType<typeof turnsOf>[number]} Turn */

/** Opens a file, changes it and closes it. @param {Writer} w @param {Turn} turn
 * @param {string} name */
function change(w, turn, name){
    const { what, place, value } = turn;
    if (what === 'rename')
    {
        w.call('MoveFileA', [at(name), at('spare')]);
        w.fold();
        // Written as what it is called now: the opens there are follow it.
        change(w, { ...turn, what: 'write' }, 'spare');
        w.call('MoveFileA', [at('spare'), at(name)]);
        w.fold();
        return;
    }
    if (what === 'copy')
    {
        w.call('CopyFileA', [at(name === 'two' ? 'one' : 'two'), at(name), 0]);
        w.fold();
        return;
    }
    w.call('CreateFileA', [at(name), READ + WRITE, SHARE_ALL, 0,
        what === 'replace' ? CREATE_ALWAYS : OPEN_EXISTING, 0, 0]);
    w.keep('file');
    w.store('data', 0, value);
    if (what === 'same')
    {
        w.call('SetFilePointer', [held('file'), 0, 0, 2]);
    }
    else
    {
        w.call('SetFilePointer', [held('file'), what === 'grow' ? SIZE + place : place, 0, 0]);
    }
    if (what === 'write' || what === 'replace')
    {
        w.call('WriteFile', [held('file'), at('data'), 4, at('count'), 0]);
    }
    else
    {
        w.call('SetEndOfFile', [held('file')]);
    }
    w.fold();
    w.call('CloseHandle', [held('file')]);
}

const KERNEL = ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'CreateFileA', 'ReadFile',
    'WriteFile', 'SetFilePointer', 'SetEndOfFile', 'GetFileSize', 'CloseHandle', 'MoveFileA',
    'CreateProcessA', 'CreateHardLinkA', 'CopyFileA', 'ExitProcess'];

/** @param {Turn[]} turns @param {32 | 64} bits */
const other = (turns, bits)=>widthProgram(bits, { imports: { 'KERNEL32.dll': KERNEL },
    data: { file: 8, data: 8, count: 8, ...EVENTS }, text, room: 0x10000 }, w=>{
    openEvents(w);
    for (const turn of turns)
    {
        w.call('WaitForSingleObject', [held('goes'), INFINITE]);
        turn.what !== 'nothing' && change(w, turn, turn.file);
        w.call('SetEvent', [held('does')]);
    }
    w.exit();
});

/** @param {Turn[]} turns @param {32 | 64} bits */
const reading = (turns, bits)=>widthProgram(bits, { imports: { 'KERNEL32.dll': KERNEL },
    data: { file: 8, data: 8, count: 8, buffer: 64, startup: 104, started: 24, ...EVENTS,
        ...Object.fromEntries(FILES.map(name=>[`${name}Open`, 8])) }, text, room: 0x40000 }, w=>{
    /** Some reads one after another by each open, near `place`: twelve for a turn's one change. */
    const look = (/** @type {number} */ place)=>{
        for (const name of FILES)
        {
            const file = held(`${name}Open`);
            w.call('SetFilePointer', [file, place, 0, 0]);
            for (let k = 0; k < 4; k++)
            {
                w.store('buffer', 0, 0);
                w.call('ReadFile', [file, at('buffer'), 8, at('count'), 0]);
                w.fold();
                w.foldWord('count');
                w.foldWord('buffer');
            }
            w.call('GetFileSize', [file, 0]);
            w.fold();
            w.call('SetFilePointer', [file, 0xfffffff0, 0, 2]);
            w.fold();
        }
    };
    openEvents(w);
    w.call('CreateHardLinkA', [at('linked'), at('one'), 0]);
    w.fold();
    for (const name of FILES)
    {
        w.call('CreateFileA', [at(name), READ, SHARE_ALL, 0, OPEN_EXISTING, 0, 0]);
        w.keep(`${name}Open`);
    }
    w.store('startup', 0, bits === 64 ? 104 : 68);
    w.call('CreateProcessA', [at('path'), 0, 0, 0, 0, 0, 0, 0, at('startup'), at('started')]);
    w.fold();
    for (const turn of turns)
    {
        look(turn.place);
        w.call('SetEvent', [held('goes')]);
        w.call('WaitForSingleObject', [held('does'), INFINITE]);
        look(turn.place);
        if (turn.mine !== null)
        {
            change(w, { ...turn, what: 'write', value: turn.value + 1 }, turn.mine);
            look(turn.place);
        }
    }
    w.call('WaitForSingleObject', [held('started'), INFINITE]);
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what another process changes of a file is what the guest reads next, ${bits} bits`,
        { timeout: 240_000 }, async()=>{
            for (let seed = 1; seed <= 4; seed++)
            {
                const turns = turnsOf(seed * 31 + bits);
                const executable = reading(turns, bits);
                const options = { concurrency: 2, imagePath: 'C:\\App\\reading.exe', files: [
                    { path: 'C:\\App\\other.exe', bytes: other(turns, bits) },
                    ...['one', 'two'].map(name=>({ path: `C:\\${name}.bin`,
                        bytes: patterned(SIZE) }))] };
                const host = await run(executable, /!ReadFile$/, { ...options,
                    win32: { handleWords: false } });
                const guest = await run(executable, /!ReadFile$/, options);
                assert.equal(guest.code, host.code,
                    `seed ${seed}: ${turns.map(({ what, file })=>`${what} ${file}`)}`);
                assert.ok(guest.calls < host.calls * 0.7,
                    `${guest.calls} of ${host.calls} reads came to the host`);
            }
        });
}
