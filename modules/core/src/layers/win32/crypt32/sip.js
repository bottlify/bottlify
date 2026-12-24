/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which subject interface package signs a file: the GUID crypt32 answers for a cabinet, a
 * program or an installer database by its first bytes, whatever the file is called.
 */

import { GUID_NULL } from '../../../system/guid.js';
import { wholeAddress } from '../common/pointers.js';
import { fileNameAt } from './certificates.js';
import { withSubjectFile } from '../wintrust/subject.js';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_FILE_INVALID = 1006;
const TRUST_E_SUBJECT_FORM_UNKNOWN = 0x800b0003;

const PE = '{C689AAB8-8E78-11D0-8C47-00C04FC295EE}';
const CABINET = '{C689AABA-8E78-11D0-8C47-00C04FC295EE}';
const FLAT = '{DE351A42-8E59-11D0-8C47-00C04FC295EE}';
const MSI = '{000C10F1-0000-0000-C000-000000000046}';

/** How much of a file's start is looked at for its form. */
const HEAD_BYTES = 64 * 1024;
/** The shortest file with a form at all. */
const SHORTEST = 4;

/**
 * @typedef {Object} SipHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {import('../kernel32/files.js').FileSystem} files
 * @property {(path: string) => string} fullPath
 * @property {(handle: number) => string | null} pathOfHandle  The file a handle is open on.
 * @property {() => any} callerThread
 * @property {(thread: any, code: number) => void} setLastErrorFor
 */

/**
 * The package for a file that begins with these bytes, or null.
 *
 * @param {Uint8Array} head
 */
export function packageOf(head){
    const view = new DataView(head.buffer, head.byteOffset, head.length);
    const first = view.getUint32(0, true);
    if (first === 0x4643534d)
    {
        return CABINET;
    }
    if (first === 0xe011cfd0)
    {
        return MSI;
    }
    const header = (first & 0xffff) === 0x5a4d && head.length >= 64 ? view.getUint32(60, true) : 0;
    return header > 0 && header + 4 <= head.length && view.getUint32(header, true) === 0x4550
        ? PE : null;
}

/** @param {SipHost} host */
export function createSipFunctions(host){
    const { guest } = host;

    /**
     * The package's GUID for a file by its handle, or by its name without one. The answer is
     * the null GUID where there is none.
     *
     * @param {number[]} args  The name, the handle, where the GUID goes.
     * @param {boolean} catalog  For a catalog's member: a program and a cabinet are told
     *     apart, and any other file is a flat one.
     * @returns {number | Promise<number>}
     */
    const retrieve = ([name, handle, out], catalog)=>{
        const thread = host.callerThread();
        /** @param {number} code */
        const fail = code=>{
            host.setLastErrorFor(thread, code);
            return 0;
        };
        const [path, to] = [wholeAddress(name), wholeAddress(out)];
        const opened = wholeAddress(handle);
        if (to === 0 || (path === 0 && opened === 0))
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        guest.setGuid(to, GUID_NULL);
        const named = opened !== 0 ? host.pathOfHandle(opened)
            : host.fullPath(fileNameAt(guest, path));
        if (named === null)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        return withSubjectFile(host.files, named, file=>{
            if (!file || file.size < SHORTEST)
            {
                return fail(!file ? ERROR_FILE_NOT_FOUND
                    : file.size === 0 ? ERROR_FILE_INVALID : ERROR_INVALID_PARAMETER);
            }
            /** @param {Uint8Array} head */
            const tell = head=>{
                const found = packageOf(head);
                const guid = catalog && found !== PE && found !== CABINET ? FLAT : found;
                if (guid === null)
                {
                    return fail(TRUST_E_SUBJECT_FORM_UNKNOWN);
                }
                guest.setGuid(to, guid);
                return 1;
            };
            const head = file.read(0, Math.min(file.size, HEAD_BYTES));
            return head instanceof Promise ? head.then(tell) : tell(head);
        });
    };

    return {
        CryptSIPRetrieveSubjectGuid: {
            sig: 'BOOL CryptSIPRetrieveSubjectGuid(LPCWSTR FileName, HANDLE hFileIn, '
                + 'GUID *pgSubject)',
            /** @param {number[]} args */
            handler: args=>retrieve(args, false),
        },
        CryptSIPRetrieveSubjectGuidForCatalogFile: {
            sig: 'BOOL CryptSIPRetrieveSubjectGuidForCatalogFile(LPCWSTR FileName, '
                + 'HANDLE hFileIn, GUID *pgSubject)',
            /** @param {number[]} args */
            handler: args=>retrieve(args, true),
        },
    };
}
