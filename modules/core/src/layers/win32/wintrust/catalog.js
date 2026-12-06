/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The catalog administrator: the hash a file is listed by in a security
 * catalog, and the search for the catalogs that list it.
 *
 * A browser asks this of a module that carries no signature of its own,
 * since a system file is signed through a catalog instead. The hash is the
 * file's own digest as its subject interface package computes it -- for a PE
 * image or a cabinet the Authenticode digest, which leaves out the bytes that
 * locate a signature; for any other file the digest of all of it. This
 * machine has no catalog database, so no catalog lists anything: the search
 * ends at once with ERROR_NOT_FOUND, as on Windows for a file no catalog names.
 */

import { createDigestFor, OID } from '../crypto/signature.js';
import { subjectOf } from './subject.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NOT_FOUND = 1168;
const NTE_BAD_ALGID = 0x80090008;

/** Context handles, opaque and apart from wintrust's other handles. */
const ADMIN_BASE = 0x5ca00000;

/**
 * @typedef {Object} CatalogHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(thread: any, code: number) => void} setLastErrorFor
 * @property {() => any} callerThread
 * @property {<T>(handle: number,
 *     use: (file: import('./subject.js').SubjectFile | null) => T | Promise<T>) => T | Promise<T>}
 *     withSubjectFile
 *   `use` on the file a kernel32 handle is open on, read as a subject reads
 *   it (null for no such handle), the file let go once `use` has settled.
 */

/**
 * The digest a catalog lists a file by: a signed form's own, else the
 * whole file's, streamed as CryptCATAdminCalcHashFromFileHandle reads it.
 *
 * @param {import('./subject.js').SubjectFile} file @param {string} oid
 * @returns {Uint8Array | null | Promise<Uint8Array | null>}
 */
export function catalogHash(file, oid){
    /** @param {import('./subject.js').Subject | null} subject */
    const hashed = subject=>{
        if (subject)
        {
            return subject.digest(oid);
        }
        const digest = createDigestFor(oid);
        if (!digest)
        {
            return null;
        }
        const fed = file.hash(digest, 0, file.size);
        return fed instanceof Promise ? fed.then(()=>digest.digest()) : digest.digest();
    };
    const subject = subjectOf(file);
    return subject instanceof Promise ? subject.then(hashed) : hashed(subject);
}

/** @param {CatalogHost} host */
export function createCatalogFunctions(host){
    /** @type {Map<number, string>} admin handle -> its hash's OID */
    const admins = new Map();
    let next = ADMIN_BASE;
    const { guest } = host;

    /**
     * @param {number} out @param {string} oid
     * @returns {number}
     */
    const acquire = (out, oid)=>{
        const thread = host.callerThread();
        if (!out)
        {
            host.setLastErrorFor(thread, ERROR_INVALID_PARAMETER);
            return 0;
        }
        const handle = next;
        next += 4;
        admins.set(handle, oid);
        guest.setPtr(out, handle);
        return 1;
    };

    /**
     * Writes the file's hash, or the size it needs.
     *
     * @param {number} file @param {number} sizeAt @param {number} out @param {string} oid
     * @returns {number | Promise<number>}
     */
    const hashFile = (file, sizeAt, out, oid)=>{
        const thread = host.callerThread();
        /** @param {number} code */
        const fail = code=>{
            host.setLastErrorFor(thread, code);
            return 0;
        };
        if (!sizeAt)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        const length = oid === OID.SHA256 ? 32 : 20;
        if (!out || guest.u32(sizeAt) < length)
        {
            guest.set32(sizeAt, length);
            return fail(ERROR_INSUFFICIENT_BUFFER);
        }
        /** @param {Uint8Array | null} hash */
        const written = hash=>{
            if (!hash)
            {
                return fail(NTE_BAD_ALGID);
            }
            guest.setBytes(out, hash);
            guest.set32(sizeAt, hash.length);
            return 1;
        };
        return host.withSubjectFile(file, subject=>{
            if (!subject)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            const hash = catalogHash(subject, oid);
            return hash instanceof Promise ? hash.then(written) : written(hash);
        });
    };

    /** @param {number} code */
    const refuse = code=>{
        host.setLastErrorFor(host.callerThread(), code);
        return 0;
    };

    return {
        CryptCATAdminAcquireContext: {
            sig: 'BOOL CryptCATAdminAcquireContext(HCATADMIN *phCatAdmin, '
                + 'const GUID *pgSubsystem, DWORD)',
            handler: (/** @type {number[]} */ [out])=>acquire(out, OID.SHA1),
        },

        /** SHA1 when no algorithm is named, as before Windows 8; SHA256 by name. */
        CryptCATAdminAcquireContext2: {
            sig: 'BOOL CryptCATAdminAcquireContext2(HCATADMIN *phCatAdmin, '
                + 'const GUID *pgSubsystem, PCWSTR pwszHashAlgorithm, '
                + 'PCCERT_STRONG_SIGN_PARA pStrongHashPolicy, DWORD)',
            handler: (/** @type {number[]} */ [out, , algorithm])=>{
                const name = !algorithm ? 'SHA1'
                    : guest.wstr(algorithm, 32 * 2).toUpperCase();
                const oid = name === 'SHA1' ? OID.SHA1 : name === 'SHA256' ? OID.SHA256 : null;
                return oid ? acquire(out, oid) : refuse(NTE_BAD_ALGID);
            },
        },

        CryptCATAdminCalcHashFromFileHandle: {
            sig: 'BOOL CryptCATAdminCalcHashFromFileHandle(HANDLE hFile, DWORD *pcbHash, '
                + 'BYTE *pbHash, DWORD dwFlags)',
            handler: (/** @type {number[]} */ [file, size, out])=>
                hashFile(file, size, out, OID.SHA1),
        },

        CryptCATAdminCalcHashFromFileHandle2: {
            sig: 'BOOL CryptCATAdminCalcHashFromFileHandle2(HCATADMIN hCatAdmin, HANDLE hFile, '
                + 'DWORD *pcbHash, BYTE *pbHash, DWORD dwFlags)',
            handler: (/** @type {number[]} */ [admin, file, size, out])=>{
                const oid = admins.get(admin);
                return oid ? hashFile(file, size, out, oid) : refuse(ERROR_INVALID_PARAMETER);
            },
        },

        CryptCATAdminEnumCatalogFromHash: {
            sig: 'HCATINFO CryptCATAdminEnumCatalogFromHash(HCATADMIN hCatAdmin, BYTE *pbHash, '
                + 'DWORD cbHash, DWORD dwFlags, HCATINFO *phPrevCatInfo)',
            handler: (/** @type {number[]} */ [admin])=>refuse(admins.has(admin)
                ? ERROR_NOT_FOUND : ERROR_INVALID_PARAMETER),
        },

        /** There are none. */
        CryptCATAdminReleaseCatalogContext: {
            sig: 'BOOL CryptCATAdminReleaseCatalogContext(HCATADMIN, HCATINFO, DWORD)',
            handler: ()=>refuse(ERROR_INVALID_PARAMETER),
        },

        CryptCATAdminReleaseContext: {
            sig: 'BOOL CryptCATAdminReleaseContext(HCATADMIN hCatAdmin, DWORD dwFlags)',
            handler: (/** @type {number[]} */ [admin])=>(admins.delete(admin) ? 1
                : refuse(ERROR_INVALID_PARAMETER)),
        },

        /** There are none. */
        CryptCATCatalogInfoFromContext: {
            sig: 'BOOL CryptCATCatalogInfoFromContext(HCATINFO, CATALOG_INFO *, DWORD)',
            handler: ()=>refuse(ERROR_INVALID_PARAMETER),
        },
    };
}
