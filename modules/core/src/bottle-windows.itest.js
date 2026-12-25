/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bottle's Windows is the bottle's: kept with what it saved, raised by a program that does not
 * start on it, never lowered; and what a user saved is there by either Windows' path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const OLD = 'C:\\Documents and Settings\\User\\Application Data';
const NEW = 'C:\\Users\\User\\AppData\\Roaming';
const [NO_FILE, DIRECTORY, REPARSE] = [0xffffffff, 0x10, 0x400];
const [GENERIC_WRITE, CREATE_ALWAYS, OPEN_EXISTING] = [0x40000000, 2, 3];
const [DELETE, SHARE_ALL, REPLACE_EXISTING] = [0x10000, 7, 1];
const [BACKUP_SEMANTICS, DELETE_ON_CLOSE] = [0x02000000, 0x04000000];
const OPEN_REPARSE_POINT = 0x00200000;
const [FO_MOVE, FO_DELETE, FOF_NO_UI] = [1, 3, 0x614];
const [MOUNT_POINT, FILE_DISPOSITION_INFO] = [0xa0000003, 4];

/** A program that makes a file, and one that asks after files and folders. */
const writes = (/** @type {string} */ path)=>widthProgram(32, { imports: { 'KERNEL32.dll':
    ['CreateFileA', 'CloseHandle', 'ExitProcess'] }, text: { path }, data: { file: 4 } }, w=>{
    w.call('CreateFileA', [at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
    w.fold();
    w.exit();
});
const asks = (/** @type {string} */ path, /** @type {string[]} */ later = [])=>widthProgram(32, {
    imports: { 'KERNEL32.dll': ['GetFileAttributesA', 'ExitProcess', ...later] },
    text: { path } }, w=>{
    w.call('GetFileAttributesA', [at('path')]);
    w.fold();
    w.exit();
});

/** A program of KERNEL32's and SHELL32's calls, that answers what `body` folds.
 * @param {string[]} calls @param {Record<string, string>} text @param {(w: any) => void} body */
const calling = (calls, text, body)=>widthProgram(32, { imports: { 'KERNEL32.dll':
    ['GetTickCount64', 'ExitProcess', ...calls.filter(name=>!name.startsWith('SH'))],
...calls.some(name=>name.startsWith('SH')) ? { 'SHELL32.dll': ['SHFileOperationA'] } : {} },
text, data: { found: 320, file: 4, operation: 32 } }, w=>{
    body(w);
    w.exit();
});

/** A bottle: its store, and a run of a program in it. */
function bottle(){
    /** @type {any} */
    let kept = null;
    return {
        saved: ()=>kept,
        /** @param {Uint8Array} executable @param {any} [windows] */
        async run(executable, windows){
            const app = await createApp({ executable, imagePath: 'C:\\game.exe',
                exitNotice: false, ...windows ? { windows } : {},
                storage: { load: async()=>kept, save: async(/** @type {any} */ session)=>{
                    kept = { files: await Promise.all(session.files.map(
                        async(/** @type {any} */ file)=>({ path: file.path,
                            bytes: (await file.read?.() ?? file.bytes).slice() }))),
                    links: structuredClone(session.links),
                    registry: structuredClone(session.registry) };
                } } });
            /** @type {any[]} */
            const lost = [];
            app.on('divergence', (/** @type {any} */ { api, detail })=>api === 'profile'
                && lost.push(detail));
            try
            {
                const code = (await app.run({ timeoutMs: 30_000 })) >>> 0;
                const { windows: chosen } = await app.report();
                return { code, chosen, lost };
            }
            finally
            {
                await app.dispose();
            }
        },
    };
}

test('a file saved on XP is there by both paths once the bottle is raised to 7, and after',
    { timeout: 120_000 }, async()=>{
        const one = bottle();
        assert.equal((await one.run(writes(`${OLD}\\save.dat`))).chosen.windows, 'winxp');
        assert.equal(one.saved().registry.windows, 'winxp');

        // It imports what XP has not: the bottle is raised.
        const raised = await one.run(asks(`${NEW}\\save.dat`, ['GetTickCount64']));
        assert.deepEqual(raised.chosen, { windows: 'win7', raised: 'winxp',
            because: 'it imports KERNEL32.dll!GetTickCount64' });
        assert.notEqual(raised.code, NO_FILE, 'by the new path');
        assert.deepEqual(raised.lost, []);
        assert.equal(one.saved().registry.windows, 'win7');

        // It stays 7 for a program that asks for nothing, which finds both, and saves through
        // either to one place.
        const after = await one.run(asks(`${OLD}\\save.dat`));
        assert.deepEqual(after.chosen, { windows: 'win7', because: 'the bottle is' });
        assert.notEqual(after.code, NO_FILE, 'by the old path');
        await one.run(writes(`${NEW}\\second.dat`));
        assert.deepEqual(one.saved().files.map((/** @type {any} */ { path })=>path)
            .filter((/** @type {string} */ path)=>path.endsWith('.dat')).sort(),
        [`${OLD}\\save.dat`, `${OLD}\\second.dat`], 'each once, where the first was');
        assert.notEqual((await one.run(asks(`${NEW}\\save.dat`))).code & REPARSE, REPARSE);
        assert.equal((await one.run(asks(NEW))).code & (DIRECTORY | REPARSE), DIRECTORY | REPARSE);

        // XP named for a run is that run's alone, and its files are where they were.
        const back = await one.run(asks(`${OLD}\\second.dat`), 'winxp');
        assert.equal(back.chosen.windows, 'winxp');
        assert.notEqual(back.code, NO_FILE);
        assert.equal((await one.run(asks(OLD))).chosen.windows, 'win7', 'never lowered');
    });

test('a bottle is not raised by a program that starts on it, whatever its header names',
    { timeout: 60_000 }, async()=>{
        const one = bottle();
        await one.run(writes(`${OLD}\\save.dat`));
        const seven = asks(`${OLD}\\save.dat`);
        // Its header's operating system and subsystem, 6.1.
        const view = new DataView(seven.buffer, seven.byteOffset);
        const optional = view.getUint32(0x3c, true) + 24;
        view.setUint16(optional + 40, 6, true);
        view.setUint16(optional + 42, 1, true);
        const { chosen, code } = await one.run(seven);
        assert.deepEqual(chosen, { windows: 'winxp', because: 'the bottle is' });
        assert.notEqual(code, NO_FILE);
        assert.equal((await bottle().run(seven)).chosen.windows, 'win7', 'a new one is its own');
    });

test('a bottle saved before it kept its Windows is the one its registry was of',
    { timeout: 60_000 }, async()=>{
        for (const windows of ['winxp', 'win7', 'win10'])
        {
            const one = bottle();
            await one.run(writes('C:\\save.dat'), windows);
            delete one.saved().registry.windows;
            assert.equal((await one.run(asks('C:\\save.dat'))).chosen.windows, windows);
        }
    });

const PARENT = 'C:\\Users\\User\\AppData';
/** SHFileOperation's structure, its paths ended twice. */
const operates = (/** @type {number} */ what, /** @type {boolean} */ to)=>(/** @type {any} */ w)=>{
    w.store('operation', 4, what);
    w.address('from');
    w.keep('operation', 8);
    if (to)
    {
        w.address('to');
        w.keep('operation', 12);
    }
    w.store('operation', 16, FOF_NO_UI);
    w.call('SHFileOperationA', [at('operation')]);
    w.put(0x85, 0xc0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0); // test eax, eax; sete al; movzx eax, al
    w.fold();
};
const closes = (/** @type {number} */ flags)=>(/** @type {any} */ w)=>{
    w.call('CreateFileA', [at('link'), DELETE, SHARE_ALL, 0, OPEN_EXISTING,
        (BACKUP_SEMANTICS | DELETE_ON_CLOSE | flags) >>> 0, 0]);
    w.keep('file');
    w.call('CloseHandle', [held('file')]);
    w.fold();
};

const disposes = (/** @type {number} */ flags)=>(/** @type {any} */ w)=>{
    w.call('CreateFileA', [at('link'), DELETE, SHARE_ALL, 0, OPEN_EXISTING,
        (BACKUP_SEMANTICS | flags) >>> 0, 0]);
    w.keep('file');
    w.store('operation', 0, 1);
    w.call('SetFileInformationByHandle', [held('file'), FILE_DISPOSITION_INFO, at('operation'), 1]);
    w.fold();
    w.call('CloseHandle', [held('file')]);
};

/**
 * Each road by which a program removes or replaces a folder that is a link, what it answers, and
 * whether the link is there after. The files it stands for always are.
 *
 * @type {[string, string[], Record<string, string>, (w: any) => void, number, boolean][]}
 */
const ROADS = [
    ['RemoveDirectory', ['RemoveDirectoryA'], { link: NEW }, w=>{
        w.call('RemoveDirectoryA', [at('link')]);
        w.fold();
    }, 1, false],
    ['MoveFileEx of a file over it', ['MoveFileExA'], { link: NEW, plain: 'C:\\plain.dat' }, w=>{
        w.call('MoveFileExA', [at('plain'), at('link'), REPLACE_EXISTING]);
        w.fold();
    }, 0, true],
    ['MoveFileEx of a folder over it', ['MoveFileExA'], { link: NEW, folder: PARENT }, w=>{
        w.call('MoveFileExA', [at('folder'), at('link'), REPLACE_EXISTING]);
        w.fold();
    }, 0, true],
    ['MoveFileEx of it', ['MoveFileExA'], { link: NEW, to: 'C:\\elsewhere' }, w=>{
        w.call('MoveFileExA', [at('link'), at('to'), 0]);
        w.fold();
    }, 1, false],
    ['MoveFileEx of the folder it is in', ['MoveFileExA'], { folder: PARENT,
        to: 'C:\\elsewhere' }, w=>{
        w.call('MoveFileExA', [at('folder'), at('to'), 0]);
        w.fold();
    }, 1, false],
    ['a handle of it closed for deletion', ['CreateFileA', 'CloseHandle'], { link: NEW },
        closes(OPEN_REPARSE_POINT), 1, false],
    ['a handle of what it stands for closed so', ['CreateFileA', 'CloseHandle'], { link: NEW },
        closes(0), 1, true],
    ['a handle of it told to delete', ['CreateFileA', 'CloseHandle', 'SetFileInformationByHandle'],
        { link: NEW }, disposes(OPEN_REPARSE_POINT), 1, false],
    ['a handle of what it stands for told so',
        ['CreateFileA', 'CloseHandle', 'SetFileInformationByHandle'], { link: NEW },
        disposes(0), 0, true],
    ['SHFileOperation deleting it', ['SHFileOperationA'], { from: `${NEW}\0` },
        operates(FO_DELETE, false), 1, false],
    ['SHFileOperation deleting the folder it is in', ['SHFileOperationA'],
        { from: `${PARENT}\0` }, operates(FO_DELETE, false), 1, false],
    ['SHFileOperation moving the folder it is in', ['SHFileOperationA'],
        { from: `${PARENT}\0`, to: 'C:\\elsewhere\0' }, operates(FO_MOVE, true), 1, false],
];

for (const [road, calls, text, body, answer, stays] of ROADS)
{
    test(`a user's files outlast ${road}, a link to them`, { timeout: 60_000 }, async()=>{
        const one = bottle();
        await one.run(writes(`${OLD}\\save.dat`));
        await one.run(writes('C:\\plain.dat'));
        assert.equal((await one.run(calling(calls, text, body))).code, answer);
        assert.ok(one.saved().files.some((/** @type {any} */ { path })=>
            path === `${OLD}\\save.dat`), 'where it lay');
        const linked = one.saved().links?.some((/** @type {any} */ { names, junction })=>
            junction && names.includes(NEW)) ?? false;
        assert.equal(linked, stays, 'the link');
    });
}

test('a search tells a link by its attribute and tag, by which a walk leaves it alone',
    { timeout: 60_000 }, async()=>{
        const one = bottle();
        await one.run(writes(`${OLD}\\save.dat`));
        const { code } = await one.run(calling(['FindFirstFileA'], { link: NEW }, w=>{
            w.call('FindFirstFileA', [at('link'), at('found')]);
            w.foldWord('found', 0);
            w.foldWord('found', 36);
        }));
        assert.equal(code, (Math.imul(DIRECTORY | REPARSE, 31) + MOUNT_POINT) >>> 0);
    });
