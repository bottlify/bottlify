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
import { partsOf } from '../../../system/signature.js';
import { struct } from '../../../system/layout.js';

const SEC_E_OK = 0;
const SEC_E_INSUFFICIENT_MEMORY = 0x80090300 | 0;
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

/** SECURITY_SUPPORT_PROVIDER_INTERFACE_VERSION_4, the table that ends as `PROVIDER_CALLS` does. */
const TABLE_VERSION = 4;
/**
 * SecurityFunctionTable's functions in their order: a `*` has an entry for each width, and null is
 * a place kept empty.
 */
const PROVIDER_CALLS = Object.freeze(['EnumerateSecurityPackages*', 'QueryCredentialsAttributes*',
    'AcquireCredentialsHandle*', 'FreeCredentialsHandle', null, 'InitializeSecurityContext*',
    'AcceptSecurityContext', 'CompleteAuthToken', 'DeleteSecurityContext', 'ApplyControlToken',
    'QueryContextAttributes*', 'ImpersonateSecurityContext', 'RevertSecurityContext',
    'MakeSignature', 'VerifySignature', 'FreeContextBuffer', 'QuerySecurityPackageInfo*', null,
    null, 'ExportSecurityContext', 'ImportSecurityContext*', 'AddCredentials*', null,
    'QuerySecurityContextToken', 'EncryptMessage', 'DecryptMessage', 'SetContextAttributes*',
    'SetCredentialsAttributes*']);
const PROVIDER_TABLE = struct([['version', 'u32'], ['calls', 'ptr', PROVIDER_CALLS.length]]);

/** The handle LsaConnectUntrusted gives: one, there being one local authority. */
const LSA_HANDLE = 0x5e000004;

/**
 * @typedef {Object} SecurityHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(bytes: number) => number} [allocate]  for the providers' table, kept to the end
 * @property {(name: string) => number} [addressOf]  where an export of secur32's is called at
 */

/** What an export answering a SECURITY_STATUS does for want of memory; an NTSTATUS says its own. */
const noRoom = (/** @type {string} */ sig)=>(sig.startsWith('SECURITY_STATUS')
    ? { noRoom: SEC_E_INSUFFICIENT_MEMORY } : {});
/**
 * Exports that answer the same status whatever they are given.
 *
 * @param {number} status @param {string[]} signatures
 */
const answering = (status, signatures)=>Object.fromEntries(signatures.map(sig=>
    [partsOf(sig).name, { sig, ...noRoom(sig), handler: ()=>status }]));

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
        sig: 'BOOLEAN GetUserNameEx(EXTENDED_NAME_FORMAT NameFormat, LPSTR lpNameBuffer, '
            + 'PULONG nSize)',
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
     * name, and the place for its record is left as it was.
     */
    const packageInfo = {
        sig: 'SECURITY_STATUS QuerySecurityPackageInfo(LPSTR pszPackageName, '
            + 'PSecPkgInfoA *ppPackageInfo)',
        handler: ()=>SEC_E_SECPKG_NOT_FOUND,
    };

    /** The table of each width, made when it is first asked for. @type {Map<string, number>} */
    const tables = new Map();
    /**
     * InitSecurityInterface in one width: the table of the calls below, one for the process.
     *
     * @param {'A' | 'W'} width
     */
    const providerTable = width=>({ [`InitSecurityInterface${width}`]: {
        sig: `PSecurityFunctionTable InitSecurityInterface${width}(void)`,
        handler: ()=>{
            const known = tables.get(width);
            if (known !== undefined)
            {
                return known;
            }
            const T = PROVIDER_TABLE.at(guest.pointerSize);
            const table = host.allocate?.(T.SIZE) ?? 0;
            if (table !== 0)
            {
                guest.fill(table, 0, T.SIZE);
                guest.set32(table + T.version, TABLE_VERSION);
                PROVIDER_CALLS.forEach((name, at)=>void guest.setPtr(
                    table + T.calls + at * guest.pointerSize,
                    name === null ? 0 : host.addressOf?.(name.replace('*', width)) ?? 0));
                tables.set(width, table);
            }
            return table;
        },
    } });

    /** EnumerateSecurityPackages in either width: none, and no array to free. */
    const enumeratePackages = {
        sig: 'SECURITY_STATUS EnumerateSecurityPackages(unsigned long *pcPackages, '
            + 'PSecPkgInfoA *ppPackageInfo)',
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
        ...providerTable('A'),
        ...providerTable('W'),
        ...answering(SEC_E_SECPKG_NOT_FOUND, [
            'SECURITY_STATUS AcquireCredentialsHandleA(LPSTR pszPrincipal, LPSTR pszPackage, '
                + 'unsigned long fCredentialUse, void *pvLogonId, void *pAuthData, '
                + 'SEC_GET_KEY_FN pGetKeyFn, void *pvGetKeyArgument, PCredHandle phCredential, '
                + 'PTimeStamp ptsExpiry)',
            'SECURITY_STATUS AcquireCredentialsHandleW(LPWSTR pszPrincipal, LPWSTR pszPackage, '
                + 'unsigned long fCredentialUse, void *pvLogonId, void *pAuthData, '
                + 'SEC_GET_KEY_FN pGetKeyFn, void *pvGetKeyArgument, PCredHandle phCredential, '
                + 'PTimeStamp ptsExpiry)',
            ...['A', 'W'].map(width=>`SECURITY_STATUS ImportSecurityContext${width}(`
                + 'LPSTR pszPackage, PSecBuffer pPackedContext, void *Token, '
                + 'PCtxtHandle phContext)'),
        ]),
        ...answering(SEC_E_INVALID_HANDLE, [
            'SECURITY_STATUS InitializeSecurityContextA(PCredHandle phCredential, '
                + 'PCtxtHandle phContext, SEC_CHAR *pszTargetName, unsigned long fContextReq, '
                + 'unsigned long Reserved1, unsigned long TargetDataRep, PSecBufferDesc pInput, '
                + 'unsigned long Reserved2, PCtxtHandle phNewContext, PSecBufferDesc pOutput, '
                + 'unsigned long *pfContextAttr, PTimeStamp ptsExpiry)',
            'SECURITY_STATUS InitializeSecurityContextW(PCredHandle phCredential, '
                + 'PCtxtHandle phContext, SEC_WCHAR *pszTargetName, unsigned long fContextReq, '
                + 'unsigned long Reserved1, unsigned long TargetDataRep, PSecBufferDesc pInput, '
                + 'unsigned long Reserved2, PCtxtHandle phNewContext, PSecBufferDesc pOutput, '
                + 'unsigned long *pfContextAttr, PTimeStamp ptsExpiry)',
            'SECURITY_STATUS AcceptSecurityContext(PCredHandle phCredential, '
                + 'PCtxtHandle phContext, PSecBufferDesc pInput, unsigned long fContextReq, '
                + 'unsigned long TargetDataRep, PCtxtHandle phNewContext, PSecBufferDesc pOutput, '
                + 'unsigned long *pfContextAttr, PTimeStamp ptsExpiry)',
            'SECURITY_STATUS CompleteAuthToken(PCtxtHandle phContext, PSecBufferDesc pToken)',
            'SECURITY_STATUS ApplyControlToken(PCtxtHandle phContext, PSecBufferDesc pInput)',
            'SECURITY_STATUS DeleteSecurityContext(PCtxtHandle phContext)',
            'SECURITY_STATUS FreeCredentialsHandle(PCredHandle phCredential)',
            'SECURITY_STATUS QueryContextAttributesA(PCtxtHandle phContext, '
                + 'unsigned long ulAttribute, void *pBuffer)',
            'SECURITY_STATUS QueryContextAttributesW(PCtxtHandle phContext, '
                + 'unsigned long ulAttribute, void *pBuffer)',
            'SECURITY_STATUS SetContextAttributesA(PCtxtHandle phContext, '
                + 'unsigned long ulAttribute, void *pBuffer, unsigned long cbBuffer)',
            'SECURITY_STATUS SetContextAttributesW(PCtxtHandle phContext, '
                + 'unsigned long ulAttribute, void *pBuffer, unsigned long cbBuffer)',
            'SECURITY_STATUS EncryptMessage(PCtxtHandle phContext, unsigned long fQOP, '
                + 'PSecBufferDesc pMessage, unsigned long MessageSeqNo)',
            'SECURITY_STATUS DecryptMessage(PCtxtHandle phContext, PSecBufferDesc pMessage, '
                + 'unsigned long MessageSeqNo, unsigned long *pfQOP)',
            'SECURITY_STATUS MakeSignature(PCtxtHandle phContext, unsigned long fQOP, '
                + 'PSecBufferDesc pMessage, unsigned long MessageSeqNo)',
            'SECURITY_STATUS VerifySignature(PCtxtHandle phContext, PSecBufferDesc pMessage, '
                + 'unsigned long MessageSeqNo, unsigned long *pfQOP)',
            'SECURITY_STATUS ImpersonateSecurityContext(PCtxtHandle phContext)',
            'SECURITY_STATUS RevertSecurityContext(PCtxtHandle phContext)',
            'SECURITY_STATUS QuerySecurityContextToken(PCtxtHandle phContext, HANDLE *Token)',
            'SECURITY_STATUS ExportSecurityContext(PCtxtHandle phContext, ULONG fFlags, '
                + 'PSecBuffer pPackedContext, void **pToken)',
            ...['A', 'W'].flatMap(width=>[
                `SECURITY_STATUS QueryCredentialsAttributes${width}(PCredHandle phCredential, `
                    + 'unsigned long ulAttribute, void *pBuffer)',
                `SECURITY_STATUS SetCredentialsAttributes${width}(PCredHandle phCredential, `
                    + 'unsigned long ulAttribute, void *pBuffer, unsigned long cbBuffer)',
                `SECURITY_STATUS AddCredentials${width}(PCredHandle phCredential, `
                    + 'LPSTR pszPrincipal, LPSTR pszPackage, unsigned long fCredentialUse, '
                    + 'void *pAuthData, SEC_GET_KEY_FN pGetKeyFn, void *pvGetKeyArgument, '
                    + 'PTimeStamp ptsExpiry)',
            ]),
        ]),
        // Nothing here hands out a buffer to free, and freeing NULL is fine.
        ...answering(SEC_E_OK, ['SECURITY_STATUS FreeContextBuffer(PVOID pvContextBuffer)']),
        QuerySecurityPackageInfoA: packageInfo,
        QuerySecurityPackageInfoW: packageInfo,
        EnumerateSecurityPackagesA: enumeratePackages,
        EnumerateSecurityPackagesW: enumeratePackages,

        GetUserNameExA: userNameEx(false),
        GetUserNameExW: userNameEx(true),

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

        // No package to log on through, and nothing ever returned to free.
        ...answering(STATUS_NO_SUCH_PACKAGE, [
            'NTSTATUS LsaLookupAuthenticationPackage(HANDLE LsaHandle, PLSA_STRING PackageName, '
                + 'PULONG AuthenticationPackage)',
            'NTSTATUS LsaLogonUser(HANDLE LsaHandle, PLSA_STRING OriginName, '
                + 'SECURITY_LOGON_TYPE LogonType, ULONG AuthenticationPackage, '
                + 'PVOID AuthenticationInformation, ULONG AuthenticationInformationLength, '
                + 'PTOKEN_GROUPS LocalGroups, PTOKEN_SOURCE SourceContext, PVOID *ProfileBuffer, '
                + 'PULONG ProfileBufferLength, PLUID LogonId, PHANDLE Token, '
                + 'PQUOTA_LIMITS Quotas, PNTSTATUS SubStatus)',
        ]),
        ...answering(STATUS_SUCCESS, ['NTSTATUS LsaFreeReturnBuffer(PVOID Buffer)']),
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
        ...answering(NTE_INVALID_HANDLE, [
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
        ]),
        // No key is one, and nothing allocated here for a caller to free.
        ...answering(0, [
            'BOOL NCryptIsKeyHandle(NCRYPT_KEY_HANDLE hKey)',
            'SECURITY_STATUS NCryptFreeBuffer(PVOID pvInput)',
        ]),
    };
}
