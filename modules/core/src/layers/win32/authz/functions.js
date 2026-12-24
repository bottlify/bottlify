/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * authz - access checks a service makes for its own objects: a resource
 * manager, a client's context in it made from a token or a SID, and what a
 * security descriptor grants that client.
 *
 * The answers come from the DACL as AccessCheck reads it (`advapi32/tokens.js`),
 * for the one account there is or for a SID that is another's. Not here, and so
 * not exported: audits, cached checks, and a context's SIDs changed or read.
 */

import { isTokenMember } from '../advapi32/tokens.js';
import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';

const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INVALID_SID = 1337;
const ERROR_INVALID_SECURITY_DESCR = 1338;

const MAXIMUM_ALLOWED = 0x02000000;
/** AuthzInitializeContextFromSid: the SID alone, none of the groups it is in. */
const AUTHZ_SKIP_TOKEN_GROUPS = 0x2;

/** S-1-1-0 and S-1-5-11, which every client that is somebody is one of. */
const EVERYONE = [1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
const AUTHENTICATED = [1, 1, 0, 0, 0, 0, 0, 5, 11, 0, 0, 0];

const REQUEST = struct([['DesiredAccess', 'u32'], ['PrincipalSelfSid', 'ptr'],
    ['ObjectTypeList', 'ptr'], ['ObjectTypeListLength', 'u32'], ['OptionalArguments', 'ptr']]);
const REPLY = struct([['ResultListLength', 'u32'], ['GrantedAccessMask', 'ptr'],
    ['SaclEvaluationResults', 'ptr'], ['Error', 'ptr']]);

/**
 * @typedef {Object} AuthzHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {() => import('../advapi32/descriptors.js').DescriptorRights} rights
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {AuthzHost} host */
export function createAuthzFunctions(host){
    const { guest } = host;
    /** The managers and the contexts, by handle: this library's own, no kernel object. */
    /** @type {Set<number>} */
    const managers = new Set();
    /** @type {Map<number, (sid: any) => boolean>} */
    const contexts = new Map();
    let next = 0x10;
    const handle = ()=>(next += 0x10);

    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };

    /**
     * A context in `manager` whose client is whoever `member` says, its handle at `out`.
     *
     * @param {number} manager @param {number} out @param {(sid: any) => boolean} member
     */
    const context = (manager, out, member)=>{
        if (!managers.has(wholeAddress(manager)) || wholeAddress(out) === 0)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        const made = handle();
        contexts.set(made, member);
        guest.setPtr(wholeAddress(out), made);
        return 1;
    };

    return {
        AuthzInitializeResourceManager: {
            sig: 'BOOL AuthzInitializeResourceManager(DWORD Flags, '
                + 'PFN_AUTHZ_DYNAMIC_ACCESS_CHECK, PFN_AUTHZ_COMPUTE_DYNAMIC_GROUPS, '
                + 'PFN_AUTHZ_FREE_DYNAMIC_GROUPS, PCWSTR szResourceManagerName, '
                + 'PAUTHZ_RESOURCE_MANAGER_HANDLE phAuthzResourceManager)',
            /** @param {number[]} args */
            handler: ([, check, groups, , , out])=>{
                if (wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if (wholeAddress(check) !== 0 || wholeAddress(groups) !== 0)
                {
                    host.divergence?.('AuthzInitializeResourceManager', 'the callbacks for'
                        + ' callback entries and dynamic groups are not called');
                }
                const made = handle();
                managers.add(made);
                guest.setPtr(wholeAddress(out), made);
                return 1;
            },
        },
        AuthzFreeResourceManager: {
            sig: 'BOOL AuthzFreeResourceManager(AUTHZ_RESOURCE_MANAGER_HANDLE)',
            /** @param {number[]} args */
            handler: ([manager])=>(managers.delete(wholeAddress(manager)) ? 1
                : fail(ERROR_INVALID_HANDLE)),
        },

        /** The token is the one account's, whichever process or thread it was opened from. */
        AuthzInitializeContextFromToken: {
            sig: 'BOOL AuthzInitializeContextFromToken(DWORD Flags, HANDLE TokenHandle, '
                + 'AUTHZ_RESOURCE_MANAGER_HANDLE, PLARGE_INTEGER pExpirationTime, '
                + 'LUID Identifier, PVOID DynamicGroupArgs, '
                + 'PAUTHZ_CLIENT_CONTEXT_HANDLE phAuthzClientContext)',
            /** @param {number[]} args */
            handler: ([, token, manager, , , , , out])=>(host.rights().isToken(token)
                ? context(manager, out, isTokenMember) : fail(ERROR_INVALID_HANDLE)),
        },
        AuthzInitializeContextFromSid: {
            sig: 'BOOL AuthzInitializeContextFromSid(DWORD Flags, PSID UserSid, '
                + 'AUTHZ_RESOURCE_MANAGER_HANDLE, PLARGE_INTEGER pExpirationTime, '
                + 'LUID Identifier, PVOID DynamicGroupArgs, '
                + 'PAUTHZ_CLIENT_CONTEXT_HANDLE phAuthzClientContext)',
            /** @param {number[]} args */
            handler: ([flags, at, manager, , , , , out])=>{
                const sid = host.rights().sidAt(wholeAddress(at));
                if (sid === null)
                {
                    return fail(ERROR_INVALID_SID);
                }
                /** @type {ArrayLike<number>[]} */
                const known = (flags & AUTHZ_SKIP_TOKEN_GROUPS) !== 0 ? [sid]
                    : [sid, EVERYONE, AUTHENTICATED];
                return context(manager, out, wanted=>known.some(one=>
                    one.length === wanted.length
                    && Array.prototype.every.call(one, (byte, i)=>byte === wanted[i])));
            },
        },
        AuthzFreeContext: {
            sig: 'BOOL AuthzFreeContext(AUTHZ_CLIENT_CONTEXT_HANDLE)',
            /** @param {number[]} args */
            handler: ([client])=>(contexts.delete(wholeAddress(client)) ? 1
                : fail(ERROR_INVALID_HANDLE)),
        },

        /**
         * Succeeds whatever the answer: each result is its granted mask and an
         * error, ERROR_ACCESS_DENIED where not every right asked for is granted.
         * An object type list gets the object's own answer for each of its types.
         */
        AuthzAccessCheck: {
            sig: 'BOOL AuthzAccessCheck(DWORD Flags, AUTHZ_CLIENT_CONTEXT_HANDLE, '
                + 'PAUTHZ_ACCESS_REQUEST pRequest, AUTHZ_AUDIT_EVENT_HANDLE hAuditEvent, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor, '
                + 'PSECURITY_DESCRIPTOR *OptionalSecurityDescriptorArray, '
                + 'DWORD OptionalSecurityDescriptorCount, PAUTHZ_ACCESS_REPLY pReply, '
                + 'PAUTHZ_ACCESS_CHECK_RESULTS_HANDLE phAccessCheckResults)',
            /** @param {number[]} args */
            handler: ([, client, request, , descriptor, others, count, reply, results])=>{
                const member = contexts.get(wholeAddress(client));
                if (!member)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                if (wholeAddress(request) === 0 || wholeAddress(reply) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                // Every descriptor given has to grant a right for it to be granted.
                let granted = 0xffffffff;
                for (let at = 0; at <= (count >>> 0); at++)
                {
                    const rights = host.rights().granted(at === 0 ? wholeAddress(descriptor)
                        : guest.ptr(wholeAddress(others) + (at - 1) * guest.pointerSize), member);
                    if (rights === null)
                    {
                        return fail(ERROR_INVALID_SECURITY_DESCR);
                    }
                    granted &= rights;
                }
                const Q = REQUEST.at(guest.pointerSize);
                const what = wholeAddress(request);
                if (guest.ptr(what + Q.PrincipalSelfSid) !== 0
                    || guest.ptr(what + Q.ObjectTypeList) !== 0)
                {
                    host.divergence?.('AuthzAccessCheck', 'the principal\'s own SID and the object'
                        + ' type list are not looked at: each type gets the object\'s answer');
                }
                const asked = guest.u32(what + Q.DesiredAccess);
                const named = asked & ~MAXIMUM_ALLOWED;
                const ok = (named & ~granted) === 0 && (asked !== MAXIMUM_ALLOWED || granted !== 0);
                const mask = !ok ? 0 : (asked & MAXIMUM_ALLOWED) !== 0 ? granted : named;

                const R = REPLY.at(guest.pointerSize);
                const at = wholeAddress(reply);
                const [masks, sacls, errors] = [R.GrantedAccessMask, R.SaclEvaluationResults,
                    R.Error].map(field=>guest.ptr(at + field));
                for (let index = 0; index < guest.u32(at + R.ResultListLength); index++)
                {
                    guest.set32(masks + index * 4, mask);
                    guest.set32(errors + index * 4, ok ? 0 : ERROR_ACCESS_DENIED);
                    if (sacls !== 0)
                    {
                        guest.set32(sacls + index * 4, 0);
                    }
                }
                if (wholeAddress(results) !== 0)
                {
                    guest.setPtr(wholeAddress(results), 0);
                }
                return 1;
            },
        },
    };
}
