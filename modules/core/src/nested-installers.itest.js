/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A wizard that runs the installers it brought one after another and waits for each, as
 * InstallShield's do: a plain one, one whose manifest asks for an administrator, msiexec, and one
 * that starts another and ends before it. The wizard is told of each as it ends, with its own
 * code: of the last one while what it started still runs, and what that holds no longer is held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;
const INFINITE = 0xffffffff;
/** What each installer ends with, in the order they are run; msiexec finds no package. */
const CODES = [3, 7, 5, 1619];
const LINES = ['C:\\pkg\\plain.exe /s', '"C:\\pkg\\admin.exe" -s', 'C:\\pkg\\stub.exe',
    'msiexec.exe /i C:\\pkg\\none.msi /qn'];

/** What the wizard writes down: the four codes, and what it saw as the third ended. */
const ANSWERS = ['plain', 'admin', 'stub', 'msi', 'there', 'opened'];

/** @param {string} text */
const ascii = text=>[...Buffer.from(text), 0];
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** STARTUPINFO, its size said. @param {32 | 64} bits */
const startup = bits=>[bits === 64 ? 104 : 68, ...new Array(103).fill(0)];

/** An installer that puts a file into system32. @param {32 | 64} bits @param {string} name
 * @param {number} takes  milliseconds @param {number} code */
const installer = (bits, name, takes, code)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CopyFileA', 'Sleep', 'ExitProcess'] },
    data: { from: ascii('C:\\pkg\\payload.bin'), to: ascii(`C:\\WINDOWS\\system32\\${name}`) },
}, w=>{
    w.call('Sleep', [takes]);
    w.call('CopyFileA', [at('from'), at('to'), 0]);
    w.call('ExitProcess', [code]);
});

/** Starts the real installer and ends, a file of its own still open. @param {32 | 64} bits */
const stub = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateFileA', 'CreateProcessA', 'ExitProcess'] },
    data: { log: ascii('C:\\pkg\\stub.log'), line: ascii('C:\\pkg\\late.exe /s'),
        start: startup(bits), info: 24 },
}, w=>{
    w.call('CreateFileA', [at('log'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
    w.call('CreateProcessA', [0, at('line'), 0, 0, 0, 0, 0, 0, at('start'), at('info')]);
    w.call('ExitProcess', [CODES[2]]);
});

/** One that asks to be run as an administrator. */
const elevated = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    manifest: { id: 1, text: '<assembly xmlns="urn:schemas-microsoft-com:asm.v1"'
        + ' manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security>'
        + '<requestedPrivileges><requestedExecutionLevel level="requireAdministrator"'
        + ' uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>' },
    code: ({ iat })=>[0x6a, CODES[1], 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/** Runs each, waits for it, and writes the codes, whether the file the last installer puts was
 * there as its stub ended, and the stub's own file opened then. @param {32 | 64} bits */
const wizard = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'GetExitCodeProcess',
        'GetFileAttributesA', 'CreateFileA', 'WriteFile', 'CloseHandle', 'ExitProcess'] },
    data: { ...Object.fromEntries(LINES.map((line, n)=>[`line${n}`, ascii(line)])),
        late: ascii('C:\\WINDOWS\\system32\\late.dll'), log: ascii('C:\\pkg\\stub.log'),
        told: ascii('C:\\pkg\\told.bin'), start: startup(bits), info: 24, file: 8, wrote: 8,
        ...Object.fromEntries(ANSWERS.map(name=>[name, 8])) },
}, w=>{
    LINES.forEach((_, n)=>{
        w.call('CreateProcessA', [0, at(`line${n}`), 0, 0, 0, 0, 0, 0, at('start'), at('info')]);
        w.call('WaitForSingleObject', [held('info'), INFINITE]);
        w.call('GetExitCodeProcess', [held('info'), at(ANSWERS[n])]);
        if (n === 2)
        {
            w.call('GetFileAttributesA', [at('late')]);
            w.keep('there');
            w.call('CreateFileA', [at('log'), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0, 0]);
            w.keep('opened');
        }
    });
    w.call('CreateFileA', [at('told'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
    w.keep('file');
    ANSWERS.forEach(name=>w.call('WriteFile', [held('file'), at(name), 4, at('wrote'), 0]));
    w.call('CloseHandle', [held('file')]);
    w.call('ExitProcess', [1]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const windows of /** @type {const} */ (['winxp', 'win7']))
    {
        for (const concurrency of /** @type {const} */ ([1, 2, 4]))
        {
            test(`four installers one after another, ${bits} bits, ${windows},`
                + ` ${concurrency} at once`, { timeout: 60_000 }, async t=>{
                /** @param {string} name @param {ArrayLike<number>} bytes */
                const file = (name, bytes)=>({ path: `C:\\pkg\\${name}`,
                    bytes: Uint8Array.from(bytes) });
                const app = await createApp({ executable: wizard(bits), windows, concurrency,
                    imagePath: 'C:\\pkg\\setup.exe', exitNotice: false, unattended: true,
                    files: [file('plain.exe', installer(bits, 'plain.dll', 0, CODES[0])),
                        file('admin.exe', elevated()), file('stub.exe', stub(bits)),
                        file('late.exe', installer(bits, 'late.dll', 1500, 9)),
                        file('payload.bin', [1, 2, 3, 4])] });
                t.after(()=>app.dispose());
                // The last to end is the one the stub left, and the run ends with its code
                // where it outlives the wizard.
                assert.ok([1, 9].includes(await app.run({ timeoutMs: 50_000 })));
                const told = await app.files.read('C:\\pkg\\told.bin');
                const answers = [...new Uint32Array(Uint8Array.from(told).buffer)];
                assert.deepEqual(answers.slice(0, 4), CODES);
                assert.equal(answers[4], INFINITE, 'told while the last one still ran');
                assert.notEqual(answers[5], INFINITE, 'the stub\'s file is nobody\'s now');
                for (const name of ['plain.dll', 'late.dll'])
                {
                    const put = await app.files.read(`C:\\WINDOWS\\system32\\${name}`);
                    assert.deepEqual([...put], [1, 2, 3, 4]);
                }
            });
        }
    }
}

const KILLED = 77;

/** How a stub that started the real installer ends. @type {Record<string, { code: number,
 *     stub: (w: import('../../../tools/fixtures/width-program.mjs').Writer) => void }>} */
const ENDS = {
    'by another thread of its own': { code: 21, stub: w=>{
        w.call('CreateThread', [0, 0, at('ends'), 0, 0, 0]);
        w.call('Sleep', [INFINITE]);
    } },
    'by its last thread, the first gone': { code: 22, stub: w=>{
        w.call('CreateThread', [0, 0, at('last'), 0, 0, 0]);
        w.call('ExitThread', [1]);
    } },
    'terminated by who started it': { code: KILLED, stub: w=>w.call('Sleep', [INFINITE]) },
};

/** @param {32 | 64} bits @param {(w: any) => void} ends */
const endingStub = (bits, ends)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'CreateThread', 'ExitThread', 'Sleep',
        'CreateEventA', 'SetEvent', 'ExitProcess'] },
    data: { line: ascii('C:\\pkg\\late.exe /s'), start: startup(bits), info: 24,
        name: ascii('left-another'), event: 8 },
    routines: {
        ends: { args: 1, body: w=>w.call('ExitProcess', [21]) },
        last: { args: 1, body: w=>{
            w.call('Sleep', [50]);
            w.call('ExitThread', [22]);
        } },
    },
}, w=>{
    w.call('CreateProcessA', [0, at('line'), 0, 0, 0, 0, 0, 0, at('start'), at('info')]);
    w.call('CreateEventA', [0, 1, 0, at('name')]);
    w.keep('event');
    w.call('SetEvent', [held('event')]);
    ends(w);
});

/** Runs the stub, ends it where `kills`, and exits with its code; 200 where the last installer
 * was done before the wizard was told. @param {32 | 64} bits @param {boolean} kills */
const waitsForOne = (bits, kills)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'GetExitCodeProcess',
        'TerminateProcess', 'GetFileAttributesA', 'CreateFileA', 'WriteFile', 'CreateEventA',
        'ExitProcess'] },
    data: { line: ascii('C:\\pkg\\stub.exe'), late: ascii('C:\\WINDOWS\\system32\\late.dll'),
        told: ascii('C:\\pkg\\told.bin'), start: startup(bits), info: 24, file: 8, wrote: 8,
        code: 8, there: 8, name: ascii('left-another'), event: 8 },
}, w=>{
    w.call('CreateEventA', [0, 1, 0, at('name')]);
    w.keep('event');
    w.call('CreateProcessA', [0, at('line'), 0, 0, 0, 0, 0, 0, at('start'), at('info')]);
    if (kills)
    {
        w.call('WaitForSingleObject', [held('event'), INFINITE]);
        w.call('TerminateProcess', [held('info'), KILLED]);
    }
    w.call('WaitForSingleObject', [held('info'), INFINITE]);
    w.call('GetExitCodeProcess', [held('info'), at('code')]);
    w.call('GetFileAttributesA', [at('late')]);
    w.keep('there');
    w.call('CreateFileA', [at('told'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
    w.keep('file');
    w.call('WriteFile', [held('file'), at('code'), 4, at('wrote'), 0]);
    w.call('WriteFile', [held('file'), at('there'), 4, at('wrote'), 0]);
    // The last installer outlives this one too.
    w.call('ExitProcess', [1]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const concurrency of /** @type {const} */ ([1, 2, 4]))
    {
        /** @param {any} t @param {Uint8Array} executable @param {Uint8Array} middle */
        const machine = async(t, executable, middle)=>{
            /** @param {string} name @param {ArrayLike<number>} bytes */
            const file = (name, bytes)=>({ path: `C:\\pkg\\${name}`,
                bytes: Uint8Array.from(bytes) });
            const app = await createApp({ executable, windows: 'win7', concurrency,
                imagePath: 'C:\\pkg\\setup.exe', exitNotice: false, unattended: true,
                files: [file('stub.exe', middle), file('payload.bin', [1, 2, 3, 4]),
                    file('late.exe', installer(bits, 'late.dll', 3000, 9))] });
            t.after(()=>app.dispose());
            return app;
        };
        for (const [how, { code, stub: ends }] of Object.entries(ENDS))
        {
            test(`an installer that left another, ended ${how}, ${bits} bits, ${concurrency} at`
                + ' once', { timeout: 60_000 }, async t=>{
                const app = await machine(t, waitsForOne(bits, code === KILLED),
                    endingStub(bits, ends));
                assert.equal(await app.run({ timeoutMs: 50_000 }), 9, 'the run ends with the last');
                const told = await app.files.read('C:\\pkg\\told.bin');
                assert.deepEqual([...new Uint32Array(Uint8Array.from(told).buffer)],
                    [code, INFINITE]);
                assert.deepEqual([...await app.files.read('C:\\WINDOWS\\system32\\late.dll')],
                    [1, 2, 3, 4]);
            });
        }
    }
}
