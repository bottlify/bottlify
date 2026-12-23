/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * secur32 and ncrypt -- the Security Support Provider Interface and CNG's
 * key storage, as a machine answers them that has no security package and
 * no key storage provider installed.
 *
 * A program reaches both through libraries it carries -- a media library
 * with a TLS transport of the system's, a browser engine that can sign in to
 * a proxy -- and imports them whole, so a missing library stops the
 * program's own library from loading at all. What it can observe here is
 * the refusal a package-less machine gives: no credentials can be acquired,
 * so no context exists and every call on one is an invalid handle; no key
 * can be made. Each program on that path already handles those answers,
 * since they are what it gets when a package is disabled by policy.
 *
 * GetUserNameEx is here too, being secur32's: the one account's name in the
 * two formats a machine outside a domain has.
 */

import { COMPUTER_NAME } from '../kernel32/drives.js';
import { USER_NAME } from '../advapi32/tokens.js';
import { partsOf, signed } from '../../../system/signature.js';

const SEC_E_OK = 0;
const SEC_E_INVALID_HANDLE = 0x80090301 | 0;
const SEC_E_SECPKG_NOT_FOUND = 0x80090305 | 0;

const NTE_INVALID_HANDLE = 0x80090026 | 0;
const NTE_INVALID_PARAMETER = 0x80090027 | 0;
const NTE_NOT_SUPPORTED = 0x80090029 | 0;

const STATUS_SUCCESS = 0;
const STATUS_INVALID_HANDLE = 0xc0000008 | 0;
const STATUS_NO_SUCH_PACKAGE = 0xc00000fe | 0;

const ERROR_MORE_DATA = 234;
const ERROR_NONE_MAPPED = 1332;
const ERROR_INVALID_PARAMETER = 87;

/** EXTENDED_NAME_FORMAT's two a local account has: DOMAIN\user, and its display name. */
const NAME_SAM_COMPATIBLE = 2;
const NAME_DISPLAY = 3;

/** The handle LsaConnectUntrusted gives: one, there being one local authority. */
const LSA_HANDLE = 0x5e000004;

/**
 * @typedef {Object} SecurityHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 */

/**
 * An export that answers the same status whatever it is given.
 *
 * @param {number} argBytes @param {number} status
 */
const answers = (argBytes, status)=>({ argBytes, handler: ()=>status });

/** @param {SecurityHost} host */
export function createSecur32Functions(host){
    const { guest } = host;
    let lsaOpen = false;

    /**
     * GetUserNameEx in either width: the name into a buffer of `*size`
     * characters, the count without its terminator written back; too small a
     * buffer is ERROR_MORE_DATA with the count it needs, terminator included.
     *
     * @param {boolean} wide
     */
    const userNameEx = wide=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([format, buffer, size])=>{
            const name = (format >>> 0) === NAME_SAM_COMPATIBLE ? `${COMPUTER_NAME}\\${USER_NAME}`
                : (format >>> 0) === NAME_DISPLAY ? USER_NAME : null;
            if (!size)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            if (name === null)
            {
                host.setLastError(ERROR_NONE_MAPPED);
                return 0;
            }
            if (guest.u32(size) < name.length + 1 || !buffer)
            {
                guest.set32(size, name.length + 1);
                host.setLastError(ERROR_MORE_DATA);
                return 0;
            }
            guest.setText(buffer, name, wide);
            guest.set32(size, name.length);
            return 1;
        },
    });

    /**
     * QuerySecurityPackageInfo in either width: there is no package by any
     * name, and NULL is written where its record would go.
     */
    const packageInfo = {
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([, out])=>{
            if (out !== 0)
            {
                guest.setPtr(out, 0);
            }
            return SEC_E_SECPKG_NOT_FOUND;
        },
    };

    /** EnumerateSecurityPackages in either width: none, and no array to free. */
    const enumeratePackages = {
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([count, out])=>{
            if (count !== 0)
            {
                guest.set32(count, 0);
            }
            if (out !== 0)
            {
                guest.setPtr(out, 0);
            }
            return SEC_E_OK;
        },
    };

    return {
        AcquireCredentialsHandleA: answers(36, SEC_E_SECPKG_NOT_FOUND),
        AcquireCredentialsHandleW: answers(36, SEC_E_SECPKG_NOT_FOUND),
        InitializeSecurityContextA: answers(48, SEC_E_INVALID_HANDLE),
        InitializeSecurityContextW: answers(48, SEC_E_INVALID_HANDLE),
        AcceptSecurityContext: answers(36, SEC_E_INVALID_HANDLE),
        CompleteAuthToken: answers(8, SEC_E_INVALID_HANDLE),
        ApplyControlToken: answers(8, SEC_E_INVALID_HANDLE),
        DeleteSecurityContext: answers(4, SEC_E_INVALID_HANDLE),
        FreeCredentialsHandle: answers(4, SEC_E_INVALID_HANDLE),
        QueryContextAttributesA: answers(12, SEC_E_INVALID_HANDLE),
        QueryContextAttributesW: answers(12, SEC_E_INVALID_HANDLE),
        SetContextAttributesA: answers(16, SEC_E_INVALID_HANDLE),
        SetContextAttributesW: answers(16, SEC_E_INVALID_HANDLE),
        EncryptMessage: answers(16, SEC_E_INVALID_HANDLE),
        DecryptMessage: answers(16, SEC_E_INVALID_HANDLE),
        MakeSignature: answers(16, SEC_E_INVALID_HANDLE),
        VerifySignature: answers(16, SEC_E_INVALID_HANDLE),
        // Nothing here hands out a buffer to free, and freeing NULL is fine.
        FreeContextBuffer: answers(4, SEC_E_OK),
        QuerySecurityPackageInfoA: packageInfo,
        QuerySecurityPackageInfoW: packageInfo,
        EnumerateSecurityPackagesA: enumeratePackages,
        EnumerateSecurityPackagesW: enumeratePackages,

        GetUserNameExA: signed(
            'BOOLEAN GetUserNameExA(EXTENDED_NAME_FORMAT NameFormat, '
                + 'LPSTR lpNameBuffer, PULONG nSize)',
            userNameEx(false)),
        GetUserNameExW: signed(
            'BOOLEAN GetUserNameExW(EXTENDED_NAME_FORMAT NameFormat, '
                + 'LPSTR lpNameBuffer, PULONG nSize)',
            userNameEx(true)),

        /**
         * The computer's name in the directory: a machine in no domain has no
         * object there, in any format, as GetUserNameEx's directory formats.
         */
        GetComputerObjectNameA: {
            sig: 'BOOLEAN GetComputerObjectNameA/W(EXTENDED_NAME_FORMAT NameFormat, '
            + 'LPSTR lpNameBuffer, PULONG nSize)',
            handler: ()=>{
                host.setLastError(ERROR_NONE_MAPPED);
                return 0;
            },
        },
        GetComputerObjectNameW: {
            sig: 'BOOLEAN GetComputerObjectNameA/W(EXTENDED_NAME_FORMAT NameFormat, '
            + 'LPSTR lpNameBuffer, PULONG nSize)',
            handler: ()=>{
                host.setLastError(ERROR_NONE_MAPPED);
                return 0;
            },
        },

        /**
         * The local authority, which anyone may connect to; it knows no
         * authentication package, so a logon through it is refused.
         */
        LsaConnectUntrusted: {
            sig: 'NTSTATUS LsaConnectUntrusted(PHANDLE LsaHandle)',
            /** @param {number[]} args */
            handler: ([out])=>{
                lsaOpen = true;
                guest.setPtr(out, LSA_HANDLE);
                return STATUS_SUCCESS;
            },
        },

        LsaDeregisterLogonProcess: {
            sig: 'NTSTATUS LsaDeregisterLogonProcess(HANDLE LsaHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!lsaOpen || handle !== LSA_HANDLE)
                {
                    return STATUS_INVALID_HANDLE;
                }
                lsaOpen = false;
                return STATUS_SUCCESS;
            },
        },

        LsaLookupAuthenticationPackage: signed(
            'NTSTATUS LsaLookupAuthenticationPackage(HANDLE, '
                + 'PLSA_STRING, PULONG)',
            answers(12, STATUS_NO_SUCH_PACKAGE)),
        /** NTSTATUS LsaLogonUser(...), fourteen arguments: no package to log on through. */
        LsaLogonUser: answers(56, STATUS_NO_SUCH_PACKAGE),
        /** Nothing is ever returned to free. */
        LsaFreeReturnBuffer: signed(
            'NTSTATUS LsaFreeReturnBuffer(PVOID)',
            answers(4, STATUS_SUCCESS)),
    };
}

/**
 * ncrypt: no key storage provider to open, so no key is ever made and every
 * handle a program could pass is not one.
 *
 * @param {SecurityHost} host
 */
export function createNcryptFunctions(host){
    return {
        /** Not supported: zero written where the handle would go. */
        NCryptOpenStorageProvider: {
            sig: 'SECURITY_STATUS NCryptOpenStorageProvider(NCRYPT_PROV_HANDLE *phProvider, '
                + 'LPCWSTR pszProviderName, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (!out)
                {
                    return NTE_INVALID_PARAMETER;
                }
                host.guest.setPtr(out, 0);
                return NTE_NOT_SUPPORTED;
            },
        },
        ...Object.fromEntries([
            'SECURITY_STATUS NCryptCreatePersistedKey(NCRYPT_PROV_HANDLE hProvider, '
                + 'NCRYPT_KEY_HANDLE *phKey, LPCWSTR pszAlgId, LPCWSTR pszKeyName, '
                + 'DWORD dwLegacyKeySpec, DWORD dwFlags)',
            'SECURITY_STATUS NCryptOpenKey(NCRYPT_PROV_HANDLE hProvider, '
                + 'NCRYPT_KEY_HANDLE *phKey, LPCWSTR pszKeyName, DWORD dwLegacyKeySpec, '
                + 'DWORD dwFlags)',
            'SECURITY_STATUS NCryptFinalizeKey(NCRYPT_KEY_HANDLE hKey, DWORD dwFlags)',
            'SECURITY_STATUS NCryptDeleteKey(NCRYPT_KEY_HANDLE hKey, DWORD dwFlags)',
            'SECURITY_STATUS NCryptFreeObject(NCRYPT_HANDLE hObject)',
            'SECURITY_STATUS NCryptSetProperty(NCRYPT_HANDLE hObject, LPCWSTR pszProperty, '
                + 'PBYTE pbInput, DWORD cbInput, DWORD dwFlags)',
            'SECURITY_STATUS NCryptGetProperty(NCRYPT_HANDLE hObject, LPCWSTR pszProperty, '
                + 'PBYTE pbOutput, DWORD cbOutput, DWORD *pcbResult, DWORD dwFlags)',
            'SECURITY_STATUS NCryptExportKey(NCRYPT_KEY_HANDLE hKey, '
                + 'NCRYPT_KEY_HANDLE hExportKey, LPCWSTR pszBlobType, '
                + 'NCryptBufferDesc *pParameterList, PBYTE pbOutput, DWORD cbOutput, '
                + 'DWORD *pcbResult, DWORD dwFlags)',
            'SECURITY_STATUS NCryptImportKey(NCRYPT_PROV_HANDLE hProvider, '
                + 'NCRYPT_KEY_HANDLE hImportKey, LPCWSTR pszBlobType, '
                + 'NCryptBufferDesc *pParameterList, NCRYPT_KEY_HANDLE *phKey, PBYTE pbData, '
                + 'DWORD cbData, DWORD dwFlags)',
            'SECURITY_STATUS NCryptSignHash(NCRYPT_KEY_HANDLE hKey, VOID *pPaddingInfo, '
                + 'PBYTE pbHashValue, DWORD cbHashValue, PBYTE pbSignature, DWORD cbSignature, '
                + 'DWORD *pcbResult, DWORD dwFlags)',
            'SECURITY_STATUS NCryptDecrypt(NCRYPT_KEY_HANDLE hKey, PBYTE pbInput, DWORD cbInput, '
                + 'VOID *pPaddingInfo, PBYTE pbOutput, DWORD cbOutput, DWORD *pcbResult, '
                + 'DWORD dwFlags)',
            'SECURITY_STATUS NCryptEncrypt(NCRYPT_KEY_HANDLE hKey, PBYTE pbInput, DWORD cbInput, '
                + 'VOID *pPaddingInfo, PBYTE pbOutput, DWORD cbOutput, DWORD *pcbResult, '
                + 'DWORD dwFlags)',
        ].map(sig=>[partsOf(sig).name, { sig, handler: ()=>NTE_INVALID_HANDLE }])),
        NCryptIsKeyHandle: {
            sig: 'BOOL NCryptIsKeyHandle(NCRYPT_KEY_HANDLE hKey)',
            handler: ()=>0,
        },
        // Nothing allocated here for a caller to free.
        NCryptFreeBuffer: { sig: 'SECURITY_STATUS NCryptFreeBuffer(PVOID pvInput)', handler: ()=>0 },
    };
}
