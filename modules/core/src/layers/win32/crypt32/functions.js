/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * crypt32 - the data protection calls.
 *
 * CryptProtectData seals a buffer so only CryptUnprotectData on the same
 * account opens it again; a program keeps a remembered password that way and
 * treats the blob as opaque bytes. This machine has one user and no key store
 * to bind a blob to, so the blob carries its own data, description and
 * entropy behind a header: what a program can observe -- the round trip, the
 * description handed back, a refusal for the wrong entropy or for bytes that
 * are not a blob -- is what Windows answers.
 */

import { createCertificateFunctions } from './certificates.js';
import { createEncodingFunctions } from './encoding.js';
import { blobBytes } from './certificates.js';
import { createSipFunctions } from './sip.js';

const ERROR_INVALID_PARAMETER = 87;
/** What Windows sets when the blob is damaged or the entropy is not the one it was sealed with. */
const NTE_BAD_DATA = 0x80090005;

/** The header's tag, "BTDP". */
const MAGIC = 0x50445442;
const HEADER = 16;

/**
 * @typedef {Object} Crypt32Host
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(bytes: number) => number} localAlloc An LPTR block, which the caller
 *           LocalFrees; 0 when it cannot be had.
 * @typedef {Crypt32Host & Omit<import('./certificates.js').CertificatesHost,
 *     keyof Crypt32Host> & Omit<import('./sip.js').SipHost, keyof Crypt32Host>} Crypt32FullHost
 */

/**
 * The data protection calls, and the certificate calls when the host can
 * free and knows the time and the roots (certificates.js).
 *
 * @param {Crypt32Host | Crypt32FullHost} host
 */
export function createCrypt32Functions(host){
    const certificates = 'localFree' in host
        ? { ...createCertificateFunctions(host), ...createEncodingFunctions(host),
            ...createSipFunctions(host) } : {};
    const { guest } = host;
    /**
     * Fills a DATA_BLOB with a fresh LocalAlloc copy of `bytes`: its count,
     * then its pointer on its own alignment, as blobBytes reads one.
     *
     * @param {number} blob @param {Uint8Array} bytes
     */
    const writeBlob = (blob, bytes)=>{
        const at = host.localAlloc(Math.max(bytes.length, 1));
        if (at === 0)
        {
            return false;
        }
        guest.setBytes(at, bytes);
        guest.set32(blob, bytes.length);
        guest.setPtr(blob + guest.pointerSize, at);
        return true;
    };
    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };

    return {
        ...certificates,
        /**
         * The blob: magic, then the byte lengths of the UTF-16 description,
         * the entropy and the data, then those three in order.
         */
        CryptProtectData: {
            sig: 'BOOL CryptProtectData(DATA_BLOB *pDataIn, LPCWSTR szDataDescr, '
                + 'DATA_BLOB *pOptionalEntropy, PVOID pvReserved, '
                + 'CRYPTPROTECT_PROMPTSTRUCT *pPromptStruct, DWORD dwFlags, DATA_BLOB *pDataOut)',
            /** @param {number[]} args */
            handler: ([dataIn, description, entropy, , , , dataOut])=>{
                if (!dataIn || !dataOut)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const data = blobBytes(guest, dataIn);
                const text = description ? guest.wstr(description, 0x10000) : '';
                const mixed = entropy ? blobBytes(guest, entropy) : new Uint8Array(0);
                const blob = new Uint8Array(HEADER + text.length * 2 + mixed.length + data.length);
                const view = new DataView(blob.buffer);
                view.setUint32(0, MAGIC, true);
                view.setUint32(4, text.length * 2, true);
                view.setUint32(8, mixed.length, true);
                view.setUint32(12, data.length, true);
                for (let i = 0; i < text.length; i++)
                {
                    view.setUint16(HEADER + i * 2, text.charCodeAt(i), true);
                }
                blob.set(mixed, HEADER + text.length * 2);
                blob.set(data, HEADER + text.length * 2 + mixed.length);
                return writeBlob(dataOut, blob) ? 1 : 0;
            },
        },

        /** The description, when asked for, is a LocalAlloc'd string too. */
        CryptUnprotectData: {
            sig: 'BOOL CryptUnprotectData(DATA_BLOB *pDataIn, LPWSTR *ppszDataDescr, '
                + 'DATA_BLOB *pOptionalEntropy, PVOID pvReserved, '
                + 'CRYPTPROTECT_PROMPTSTRUCT *pPromptStruct, DWORD dwFlags, DATA_BLOB *pDataOut)',
            /** @param {number[]} args */
            handler: ([dataIn, descriptionOut, entropy, , , , dataOut])=>{
                if (!dataIn || !dataOut)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const blob = blobBytes(guest, dataIn);
                const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
                if (blob.length < HEADER || view.getUint32(0, true) !== MAGIC)
                {
                    return fail(NTE_BAD_DATA);
                }
                const textBytes = view.getUint32(4, true);
                const mixedBytes = view.getUint32(8, true);
                const dataBytes = view.getUint32(12, true);
                if (HEADER + textBytes + mixedBytes + dataBytes !== blob.length
                    || textBytes % 2 !== 0)
                {
                    return fail(NTE_BAD_DATA);
                }
                const mixed = blob.subarray(HEADER + textBytes, HEADER + textBytes + mixedBytes);
                const given = entropy ? blobBytes(guest, entropy) : new Uint8Array(0);
                if (given.length !== mixed.length || given.some((byte, i)=>byte !== mixed[i]))
                {
                    return fail(NTE_BAD_DATA);
                }
                if (!writeBlob(dataOut, blob.slice(HEADER + textBytes + mixedBytes)))
                {
                    return 0;
                }
                if (descriptionOut !== 0)
                {
                    const text = new Uint8Array(textBytes + 2);
                    text.set(blob.subarray(HEADER, HEADER + textBytes));
                    const at = host.localAlloc(text.length);
                    if (at === 0)
                    {
                        return 0;
                    }
                    guest.setBytes(at, text);
                    guest.setPtr(descriptionOut, at);
                }
                return 1;
            },
        },
    };
}
