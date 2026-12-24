/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The subject packages' GUIDs by what a file holds: what Wine's crypt32 tests (sip.c,
 * test_SIPRetrieveSubjectGUID) say Windows answers, and a catalog's flat file.
 */

import assert from 'node:assert/strict';
import { GUID_NULL } from '../../../system/guid.js';
import { testAtWidths, guestOver } from '../common/guest.fixture.js';
import { createSipFunctions } from './sip.js';

const [PE, CABINET, FLAT] = ['C689AAB8-8E78', 'C689AABA-8E78', 'DE351A42-8E59']
    .map(start=>`{${start}-11D0-8C47-00C04FC295EE}`);
const MSI = '{000C10F1-0000-0000-C000-000000000046}';
const [NAME, OUT, HANDLE] = [0x100, 0x200, 0x44];
const TRUST_E_SUBJECT_FORM_UNKNOWN = 0x800b0003;

/** A program's two signatures, the second where the first says. */
const program = new Uint8Array(0x200);
program.set([0x4d, 0x5a]);
program.set([0x80], 60);
program.set([0x50, 0x45], 0x80);
const text = (/** @type {string} */ of)=>Uint8Array.from(of, unit=>unit.charCodeAt(0));

/** @type {Record<string, Uint8Array>} */
const FILES = {
    'C:\\a.exe': program, 'C:\\dos.exe': program.slice(0, 0x80), 'C:\\a.cab': text('MSCF'),
    'C:\\a.msi': Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1), 'C:\\a.inf': text('1234'),
    'C:\\short': text('123'), 'C:\\empty': text(''),
};

testAtWidths('a file\'s subject package is told by what it holds', async width=>{
    const guest = guestOver(new Uint8Array(0x1000), width);
    /** @type {number[]} */
    const errors = [];
    let [opened, closed] = [0, 0];
    for (const waits of [false, true])
    {
        const fns = createSipFunctions({ guest, files: /** @type {any} */ ({
            stat: (/** @type {string} */ path)=>(path in FILES
                ? { size: FILES[path].length, isDirectory: false } : null),
            open: (/** @type {string} */ path)=>{
                opened++;
                return path;
            },
            /** @param {string} path @param {number} at @param {number} length */
            read: (path, at, length)=>{
                const bytes = FILES[path].subarray(at, at + length);
                return waits ? Promise.resolve(bytes) : bytes;
            },
            close: ()=>closed++,
        }), fullPath: path=>`C:\\${path}`,
        pathOfHandle: handle=>(handle === HANDLE ? 'C:\\a.exe' : null), callerThread: ()=>'caller',
        setLastErrorFor: (thread, code)=>{
            assert.equal(thread, 'caller');
            errors.push(code >>> 0);
        } });
        /** The GUID left, or the error. @param {string | null} name */
        const asked = async(name, handle = 0, catalog = false)=>{
            guest.setBytes(OUT, new Uint8Array(16).fill(1));
            guest.writeWide(NAME, name ?? '');
            errors.length = 0;
            const answer = await fns[catalog ? 'CryptSIPRetrieveSubjectGuidForCatalogFile'
                : 'CryptSIPRetrieveSubjectGuid'].handler([name === null ? 0 : NAME, handle, OUT]);
            const guid = guest.guid(OUT).toUpperCase();
            assert.equal(guid === GUID_NULL, answer === 0, 'none is the null GUID');
            return answer ? guid : errors[0];
        };
        assert.equal(await asked('a.exe'), PE);
        assert.equal(await asked(null, HANDLE), PE);
        assert.equal(await asked('a.inf', HANDLE), PE, 'the handle before the name');
        assert.equal(await asked('a.cab'), CABINET, 'four bytes are enough');
        assert.equal(await asked('a.msi'), MSI);
        assert.equal(await asked('a.inf'), TRUST_E_SUBJECT_FORM_UNKNOWN);
        assert.equal(await asked('dos.exe'), TRUST_E_SUBJECT_FORM_UNKNOWN);
        assert.equal(await asked('short'), 87);
        assert.equal(await asked('empty'), 1006);
        assert.equal(await asked('missing'), 2);
        // A catalog's member that is neither a program nor a cabinet is a flat file.
        assert.deepEqual([await asked('a.exe', 0, true), await asked('a.cab', 0, true),
            await asked('a.inf', 0, true), await asked('a.msi', 0, true)],
        [PE, CABINET, FLAT, FLAT]);
        errors.length = 0;
        assert.equal(fns.CryptSIPRetrieveSubjectGuid.handler([0, 0, 0]), 0);
        assert.equal(fns.CryptSIPRetrieveSubjectGuid.handler([NAME, 0, 0]), 0);
        assert.deepEqual(errors, [87, 87]);
    }
    assert.ok(opened > 0);
    assert.equal(closed, opened, 'every file opened is closed');
});
