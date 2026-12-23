/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Local Security Authority's client calls: a policy handle onto this
 * machine, what the policy says about its domains, and the translations
 * between account names and SIDs. Every answer is an NTSTATUS, and every
 * structure handed out is one block the caller gives back to LsaFreeMemory --
 * the structures, their strings and their SIDs together.
 *
 * The machine is a workgroup member: its primary domain is the workgroup,
 * which has no SID, and its account domain is the machine itself.
 */

import { countedString } from '../ntdll/strings.js';
import { struct } from '../../../system/layout.js';
import { bufferPort, guestFields } from '../../../system/port.js';
import { COMPUTER_NAME } from '../kernel32/drives.js';
import { toDosError } from '../ntdll/status.js';
import {
    PRIVILEGES, USER_NAME, accountNamed, accountOfSid, isThisMachine, sidBytes, sidText,
} from './tokens.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';
import { utf16le } from '../../../system/text.js';

const STATUS_SUCCESS = 0;
const STATUS_SOME_NOT_MAPPED = 0x00000107;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034;
const STATUS_NO_SUCH_PRIVILEGE = 0xc0000060;
const STATUS_NONE_MAPPED = 0xc0000073;
const RPC_NT_SERVER_UNAVAILABLE = 0xc0020017;

/** POLICY_INFORMATION_CLASS. */
const PolicyAuditEventsInformation = 2;
const PolicyPrimaryDomainInformation = 3;
const PolicyAccountDomainInformation = 5;
const PolicyDnsDomainInformation = 12;

/**
 * Where Windows keeps the LSA's secrets and its accounts, a key each: a secret's value under
 * CurrVal; an account's rights here as the names it was given, a zero after each.
 */
const SECRETS = { key: 'SECURITY\\Policy\\Secrets', value: 'CurrVal' };
const ACCOUNTS = { key: 'SECURITY\\Policy\\Accounts', value: 'Rights' };
/** The rights that are no privileges: how an account may log on. */
const LOGON_RIGHTS = ['Interactive', 'Network', 'Batch', 'Service', 'RemoteInteractive']
    .flatMap(how=>[`Se${how}LogonRight`, `SeDeny${how}LogonRight`]);
/** Each right's own spelling, by its name in lower case. */
const RIGHTS = new Map([...PRIVILEGES.keys(), ...LOGON_RIGHTS]
    .map(name=>[name.toLowerCase(), name]));
const HKEY_LOCAL_MACHINE = 0x80000002;
const REG_BINARY = 3;

/**
 * What the machine's LSA keeps under a key: in its registry where there is
 * one (every process of the run reaching the same, as the one LSA of a machine
 * is), else in this process alone.
 *
 * @param {{ key: string, value: string }} place
 * @param {any} [hive]  The registry service.
 * @returns {{ get: (name: string) => Uint8Array | null,
 *     set: (name: string, bytes: Uint8Array) => void, remove: (name: string) => boolean }}
 */
function policyStore(place, hive){
    if (!hive)
    {
        /** @type {Map<string, Uint8Array>} */
        const kept = new Map();
        return {
            get: name=>kept.get(name.toUpperCase()) ?? null,
            set: (name, bytes)=>void kept.set(name.toUpperCase(), bytes),
            remove: name=>kept.delete(name.toUpperCase()),
        };
    }
    const machine = hive.root(HKEY_LOCAL_MACHINE);
    /** @param {string} name */
    const valueKey = name=>hive.open(machine, `${place.key}\\${name}\\${place.value}`);
    return {
        get: name=>{
            const key = valueKey(name);
            return key ? hive.getValue(key, '')?.data ?? new Uint8Array(0) : null;
        },
        set: (name, bytes)=>{
            const { key } = hive.create(machine, `${place.key}\\${name}\\${place.value}`);
            hive.setValue(key, '', REG_BINARY, bytes);
        },
        remove: name=>{
            const entry = hive.open(machine, `${place.key}\\${name}`);
            if (!entry)
            {
                return false;
            }
            hive.remove(entry, place.value);
            return hive.remove(hive.open(machine, place.key), name) === 'deleted';
        },
    };
}

/** SID_NAME_USE of a name that maps to nothing. */
const SidTypeUnknown = 8;

/** The workgroup a machine not in a domain is in, as setup names it. */
const WORKGROUP = 'WORKGROUP';

/**
 * @typedef {Object} LsaHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} allocate  What LsaFreeMemory gives back.
 * @property {(address: number) => void} [release]
 * @property {any} [hive]  The registry service, where the secrets are kept.
 */

/** LSA_REFERENCED_DOMAIN_LIST, and LSA_TRUST_INFORMATION (a POLICY_*_DOMAIN_INFO too). */
const domainListLayout = struct([['ENTRIES', 'u32'], ['DOMAINS', 'ptr']]);
const domainLayout = struct([['NAME', countedString], ['SID', 'ptr']]);
/** What a lookup answers a name or a SID with: LSA_TRANSLATED_SID, _SID2 and _NAME. */
const translatedSid = struct([['USE', 'u32'], ['RID', 'u32'], ['DOMAIN', 'i32']]);
const translatedSid2 = struct([['USE', 'u32'], ['SID', 'ptr'], ['DOMAIN', 'i32'],
    ['FLAGS', 'u32']]);
const translatedName = struct([['USE', 'u32'], ['NAME', countedString], ['DOMAIN', 'i32']]);

/**
 * One block laid out in two passes: the fixed structures first, then each
 * string and SID they point to, the pointers made absolute once the block
 * has an address.
 */
class Block {
    /**
     * @param {number} fixed  The size of the structures at its start.
     * @param {4 | 8} width  The pointers' in it.
     */
    constructor(fixed, width){
        this.size = fixed;
        this.width = width;
        /** @type {[number, Uint8Array][]} */
        this.blobs = [];
        /** @type {((port: import('../../../system/port.js').Port, base: number) => void)[]} */
        this.fields = [];
    }

    /** @param {Uint8Array} bytes @returns {number} where it lands, from the start */
    blob(bytes){
        const at = this.size;
        this.blobs.push([at, bytes]);
        this.size = Math.ceil((at + bytes.length) / this.width) * this.width;
        return at;
    }

    /** @param {number} at @param {number} value */
    u32(at, value){
        this.fields.push(port=>port.set32(at, value));
    }

    /** @param {number} at @param {number} value */
    u16(at, value){
        this.fields.push(port=>port.set16(at, value));
    }

    /** @param {number} at @param {number} target  An offset in the block, made a pointer. */
    pointer(at, target){
        this.fields.push((port, base)=>port.setPtr(at, base + target));
    }

    /**
     * An LSA_UNICODE_STRING at an offset: its length in bytes, room for the
     * terminator after it, and the text itself in the block.
     *
     * @param {number} at @param {string} text
     */
    string(at, text){
        const bytes = utf16z(text);
        this.u16(at, text.length * 2);
        this.u16(at + 2, bytes.length);
        this.pointer(at + this.width, this.blob(bytes));
    }

    /** @param {LsaHost} host @returns {number} the block's address */
    write(host){
        const base = host.allocate(Math.max(this.size, 4));
        const bytes = new Uint8Array(Math.max(this.size, 4));
        const port = bufferPort(bytes, this.width);
        for (const [at, blob] of this.blobs)
        {
            bytes.set(blob, at);
        }
        for (const put of this.fields)
        {
            put(port, base);
        }
        host.guest.setBytes(base, bytes);
        return base;
    }
}

/** @param {Uint8Array} sid @returns {Uint8Array | null} the SID of the domain it is in */
const domainSidOf = sid=>{
    if (sid[1] === 0)
    {
        return null;
    }
    const domain = sid.slice(0, sid.length - 4);
    domain[1] -= 1;
    return domain;
};

/**
 * Builds the function table: name -> { argBytes, handler }.
 *
 * @param {LsaHost} host
 */
export function createLsaFunctions(host){
    const { guest } = host;
    const width = guest.pointerSize;
    const DOMAINS = domainListLayout.at(width);
    const DOMAIN = domainLayout.at(width);
    const secrets = policyStore(SECRETS, host.hive);
    const accounts = policyStore(ACCOUNTS, host.hive);
    /** The rights an account was given by name. @param {string} account  Its SID's text. */
    const rightsOf = account=>utf16le.decode(accounts.get(account) ?? new Uint8Array(0))
        .split('\0').filter(Boolean);
    /** An account with no right left has no entry. @param {string} account @param {string[]} rights */
    const keepRights = (account, rights)=>{
        if (rights.length === 0)
        {
            accounts.remove(account);
            return;
        }
        accounts.set(account, utf16z(rights.join('\0')));
    };
    /** The policy handles open, by the address that names each. */
    const policies = new Set();

    /** @param {number} at  An LSA_UNICODE_STRING's address. @returns {string | null} */
    const unicodeAt = at=>{
        if ((at >>> 0) === 0)
        {
            return null;
        }
        const length = guest.u16(at);
        const buffer = guest.ptr(at + width);
        return buffer ? guest.text(buffer, true, length, true) : '';
    };
    /** @param {number} at */
    const sidAt = at=>{
        if ((at >>> 0) === 0)
        {
            return null;
        }
        const count = guest.u8(at + 1);
        // Read before the guest runs again: the lookups take it in the call.
        return guest.u8(at) === 1 && count <= 15 ? guestFields(guest, at, 8 + 4 * count) : null;
    };

    /**
     * The rights an array of LSA_UNICODE_STRINGs names, spelled as Windows spells them; null
     * where one is no right there is.
     *
     * @param {number} names @param {number} count @returns {string[] | null}
     */
    const rightsNamed = (names, count)=>{
        const found = Array.from({ length: count >>> 0 }, (_, at)=>
            RIGHTS.get((unicodeAt(wholeAddress(names) + at * 2 * width) ?? '').toLowerCase()));
        return found.includes(undefined) ? null : /** @type {string[]} */ (found);
    };

    /**
     * The domains a lookup referenced, in the order first met, and each
     * name's index into them.
     */
    const domainList = ()=>{
        /** @type {{ name: string, sid: Uint8Array | null }[]} */
        const domains = [];
        return {
            domains,
            /** @param {string} name @param {Uint8Array | null} sid */
            index: (name, sid)=>{
                const found = domains.findIndex(entry=>entry.name.toUpperCase()
                    === name.toUpperCase());
                if (found >= 0)
                {
                    return found;
                }
                domains.push({ name, sid });
                return domains.length - 1;
            },
            /** @returns {number} LSA_REFERENCED_DOMAIN_LIST, written */
            write: ()=>{
                const block = new Block(DOMAINS.SIZE, width);
                block.u32(DOMAINS.ENTRIES, domains.length);
                if (domains.length > 0)
                {
                    const trust = block.blob(new Uint8Array(DOMAIN.SIZE * domains.length));
                    block.pointer(DOMAINS.DOMAINS, trust);
                    domains.forEach((entry, at)=>{
                        block.string(trust + at * DOMAIN.SIZE + DOMAIN.NAME, entry.name);
                        if (entry.sid)
                        {
                            block.pointer(trust + at * DOMAIN.SIZE + DOMAIN.SID,
                                block.blob(entry.sid));
                        }
                    });
                }
                return block.write(host);
            },
        };
    };

    /** @param {number} policy */
    const isPolicy = policy=>policies.has(policy >>> 0);

    /** @param {number} count  How many of a lookup's names were mapped, of how many. @param {number} of */
    const lookupStatus = (count, of)=>(count === 0 ? STATUS_NONE_MAPPED
        : count < of ? STATUS_SOME_NOT_MAPPED : STATUS_SUCCESS);

    /**
     * Each name's SID and use, and the domains they are in; a name that maps
     * to nothing is SidTypeUnknown with no domain. The old form gives each
     * account its RID rather than its SID.
     *
     * @param {boolean} second  LsaLookupNames2's form.
     */
    const lookupNames = second=>(/** @type {number[]} */ args)=>{
        const [policy, count, names, domainsOut, sidsOut] = second
            ? [args[0], args[2], args[3], args[4], args[5]] : args;
        if (!isPolicy(policy))
        {
            return STATUS_INVALID_HANDLE;
        }
        if ((domainsOut >>> 0) === 0 || (sidsOut >>> 0) === 0 || (names >>> 0) === 0)
        {
            return STATUS_INVALID_PARAMETER;
        }
        const list = domainList();
        const SID = (second ? translatedSid2 : translatedSid).at(width);
        const block = new Block(SID.SIZE * (count >>> 0), width);
        let mapped = 0;
        for (let at = 0; at < (count >>> 0); at++)
        {
            const written = unicodeAt(wholeAddress(names) + at * 2 * width) ?? '';
            const found = written === '' ? null : accountNamed(written);
            const entry = at * SID.SIZE;
            if (found === null)
            {
                block.u32(entry, SidTypeUnknown);
                block.u32(entry + SID.DOMAIN, 0xffffffff);
                continue;
            }
            mapped++;
            const sid = sidBytes(found.sid);
            const domainSid = domainSidOf(sid);
            block.u32(entry, found.use);
            if (second)
            {
                block.pointer(entry + SID.SID, block.blob(sid));
            }
            else
            {
                block.u32(entry + SID.RID, found.sid.subAuthorities.at(-1) ?? 0);
            }
            block.u32(entry + SID.DOMAIN, list.index(found.domain, domainSid));
        }
        guest.setPtr(sidsOut, block.write(host));
        guest.setPtr(domainsOut, list.write());
        return lookupStatus(mapped, count >>> 0);
    };

    return {
        /**
         * A handle onto this machine's policy; any other machine is one there
         * is no network to reach.
         */
        LsaOpenPolicy: {
            sig: 'NTSTATUS LsaOpenPolicy(PLSA_UNICODE_STRING SystemName, PLSA_OBJECT_ATTRIBUTES, '
                + 'ACCESS_MASK, PLSA_HANDLE PolicyHandle)',
            /** @param {number[]} args */
            handler: ([system, attributes, , out])=>{
                if (!isThisMachine(unicodeAt(system)))
                {
                    return RPC_NT_SERVER_UNAVAILABLE;
                }
                if (wholeAddress(attributes) === 0 || wholeAddress(out) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const handle = host.allocate(4);
                policies.add(handle >>> 0);
                guest.setPtr(out, handle);
                return STATUS_SUCCESS;
            },
        },

        LsaClose: {
            sig: 'NTSTATUS LsaClose(LSA_HANDLE ObjectHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!policies.delete(handle >>> 0))
                {
                    return STATUS_INVALID_HANDLE;
                }
                host.release?.(handle >>> 0);
                return STATUS_SUCCESS;
            },
        },

        /**
         * Keeps a secret under its name, its bytes as given; NULL data deletes
         * it, and deleting one there is not is not found. Kept where Windows
         * keeps them, HKLM\\SECURITY\\Policy\\Secrets, so every process reaches them.
         */
        LsaStorePrivateData: {
            sig: 'NTSTATUS LsaStorePrivateData(LSA_HANDLE PolicyHandle, '
                + 'PLSA_UNICODE_STRING KeyName, PLSA_UNICODE_STRING PrivateData)',
            /** @param {number[]} args */
            handler: ([policy, key, data])=>{
                if (!policies.has(policy >>> 0))
                {
                    return STATUS_INVALID_HANDLE;
                }
                const name = unicodeAt(key);
                if (name === null)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (wholeAddress(data) === 0)
                {
                    return secrets.remove(name) ? STATUS_SUCCESS : STATUS_OBJECT_NAME_NOT_FOUND;
                }
                const length = guest.u16(data);
                const buffer = guest.ptr(wholeAddress(data) + width);
                // The secret becomes the registry's own value: its bytes kept there.
                secrets.set(name, buffer === 0 ? new Uint8Array(0)
                    : guest.snapshot(buffer, length));
                return STATUS_SUCCESS;
            },
        },

        /**
         * A secret's bytes, in one block -- the LSA_UNICODE_STRING and its
         * buffer after it -- that LsaFreeMemory gives back.
         */
        LsaRetrievePrivateData: {
            sig: 'NTSTATUS LsaRetrievePrivateData(LSA_HANDLE PolicyHandle, '
                + 'PLSA_UNICODE_STRING KeyName, PLSA_UNICODE_STRING *PrivateData)',
            /** @param {number[]} args */
            handler: ([policy, key, out])=>{
                if (!policies.has(policy >>> 0))
                {
                    return STATUS_INVALID_HANDLE;
                }
                const name = unicodeAt(key);
                if (name === null || wholeAddress(out) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const secret = secrets.get(name);
                if (!secret)
                {
                    return STATUS_OBJECT_NAME_NOT_FOUND;
                }
                const head = 2 * width;
                const block = wholeAddress(host.allocate(head + secret.length + 2));
                const bytes = new Uint8Array(head + secret.length + 2);
                const port = bufferPort(bytes, width);
                port.set16(0, secret.length);
                port.set16(2, secret.length);
                port.setPtr(width, block + head);
                bytes.set(secret, head);
                guest.setBytes(block, bytes);
                guest.setPtr(out, block);
                return STATUS_SUCCESS;
            },
        },

        /**
         * The Win32 error an LSA call's status is, as RtlNtStatusToDosError
         * maps it.
         */
        LsaNtStatusToWinError: {
            sig: 'ULONG LsaNtStatusToWinError(NTSTATUS Status)',
            /** @param {number[]} args */
            handler: ([status])=>toDosError(status >>> 0),
        },

        /** A block an LSA call handed out. */
        LsaFreeMemory: {
            sig: 'NTSTATUS LsaFreeMemory(PVOID Buffer)',
            /** @param {number[]} args */
            handler: ([buffer])=>{
                if (wholeAddress(buffer) !== 0)
                {
                    host.release?.(wholeAddress(buffer));
                }
                return STATUS_SUCCESS;
            },
        },

        /**
         * Auditing off; the workgroup as the primary domain, with no SID; the
         * machine as the account domain; and DNS names a workgroup machine
         * does not have.
         */
        LsaQueryInformationPolicy: {
            sig: 'NTSTATUS LsaQueryInformationPolicy(LSA_HANDLE, POLICY_INFORMATION_CLASS, '
                + 'PVOID *Buffer)',
            /** @param {number[]} args */
            handler: ([policy, kind, out])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (wholeAddress(out) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                /** @type {Block} */
                let block;
                switch (wholeAddress(kind))
                {
                    case PolicyAuditEventsInformation:
                        // POLICY_AUDIT_EVENTS_INFO: off, no options, no events.
                        block = new Block(3 * width, width);
                        break;
                    case PolicyPrimaryDomainInformation:
                        block = new Block(DOMAIN.SIZE, width);
                        block.string(0, WORKGROUP);
                        break;
                    case PolicyAccountDomainInformation:
                    {
                        block = new Block(DOMAIN.SIZE, width);
                        block.string(0, COMPUTER_NAME);
                        const machine = accountNamed(COMPUTER_NAME);
                        if (machine)
                        {
                            block.pointer(DOMAIN.SID, block.blob(sidBytes(machine.sid)));
                        }
                        break;
                    }
                    case PolicyDnsDomainInformation:
                        // Three names, the domain's GUID and its SID: a
                        // workgroup's name and nothing else.
                        block = new Block(3 * 2 * width + 16 + width, width);
                        block.string(0, WORKGROUP);
                        break;
                    default:
                        return STATUS_INVALID_PARAMETER;
                }
                guest.setPtr(out, block.write(host));
                return STATUS_SUCCESS;
            },
        },

        /**
         * The account's entry is made with its first right. The rights are kept and told; a
         * token already made has the privileges its user logged on with, as in Windows.
         */
        LsaAddAccountRights: {
            sig: 'NTSTATUS LsaAddAccountRights(LSA_HANDLE, PSID AccountSid, '
                + 'PLSA_UNICODE_STRING UserRights, ULONG CountOfRights)',
            /** @param {number[]} args */
            handler: ([policy, sid, names, count])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                const account = sidAt(sid);
                if (account === null || (wholeAddress(names) === 0 && (count >>> 0) !== 0))
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const given = rightsNamed(names, count);
                if (given === null)
                {
                    return STATUS_NO_SUCH_PRIVILEGE;
                }
                const text = sidText(account);
                keepRights(text, [...new Set([...rightsOf(text), ...given])]);
                return STATUS_SUCCESS;
            },
        },

        LsaRemoveAccountRights: {
            sig: 'NTSTATUS LsaRemoveAccountRights(LSA_HANDLE, PSID AccountSid, '
                + 'BOOLEAN AllRights, PLSA_UNICODE_STRING UserRights, ULONG CountOfRights)',
            /** @param {number[]} args */
            handler: ([policy, sid, all, names, count])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                const account = sidAt(sid);
                const every = (all & 0xff) !== 0;
                if (account === null
                    || (!every && wholeAddress(names) === 0 && (count >>> 0) !== 0))
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const text = sidText(account);
                const taken = every ? [] : rightsNamed(names, count);
                if (taken === null)
                {
                    return STATUS_NO_SUCH_PRIVILEGE;
                }
                const held = rightsOf(text);
                if (held.length === 0)
                {
                    return STATUS_OBJECT_NAME_NOT_FOUND;
                }
                keepRights(text, every ? [] : held.filter(right=>!taken.includes(right)));
                return STATUS_SUCCESS;
            },
        },

        /**
         * The rights the account was given by name, not those of its groups: one given none
         * has no entry to find.
         */
        LsaEnumerateAccountRights: {
            sig: 'NTSTATUS LsaEnumerateAccountRights(LSA_HANDLE, PSID AccountSid, '
                + 'PLSA_UNICODE_STRING *UserRights, PULONG CountOfRights)',
            /** @param {number[]} args */
            handler: ([policy, sid, rights, count])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                const account = sidAt(sid);
                if (account === null || wholeAddress(rights) === 0 || wholeAddress(count) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const held = rightsOf(sidText(account));
                guest.set32(count, held.length);
                if (held.length === 0)
                {
                    guest.setPtr(rights, 0);
                    return STATUS_OBJECT_NAME_NOT_FOUND;
                }
                const block = new Block(held.length * 2 * width, width);
                held.forEach((name, at)=>block.string(at * 2 * width, name));
                guest.setPtr(rights, block.write(host));
                return STATUS_SUCCESS;
            },
        },

        LsaLookupNames: {
            sig: 'NTSTATUS LsaLookupNames(LSA_HANDLE, ULONG Count, '
                + 'PLSA_UNICODE_STRING Names, '
                + 'PLSA_REFERENCED_DOMAIN_LIST *ReferencedDomains, '
                + 'PLSA_TRANSLATED_SID *Sids)',
            handler: lookupNames(false),
        },
        LsaLookupNames2: {
            sig: 'NTSTATUS LsaLookupNames2(LSA_HANDLE, ULONG Flags, ULONG Count, '
                + 'PLSA_UNICODE_STRING Names, '
                + 'PLSA_REFERENCED_DOMAIN_LIST *ReferencedDomains, '
                + 'PLSA_TRANSLATED_SID2 *Sids)',
            handler: lookupNames(true),
        },

        /**
         * Each SID's account name and use; a SID nobody is named by is written
         * as its text, SidTypeUnknown, in no domain.
         */
        LsaLookupSids: {
            sig: 'NTSTATUS LsaLookupSids(LSA_HANDLE, ULONG Count, PSID *Sids, '
                + 'PLSA_REFERENCED_DOMAIN_LIST *ReferencedDomains, PLSA_TRANSLATED_NAME *Names)',
            /** @param {number[]} args */
            handler: ([policy, count, sids, domainsOut, namesOut])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (wholeAddress(sids) === 0 || wholeAddress(domainsOut) === 0
                    || wholeAddress(namesOut) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const list = domainList();
                const NAME = translatedName.at(width);
                const block = new Block(NAME.SIZE * (count >>> 0), width);
                let mapped = 0;
                for (let at = 0; at < (count >>> 0); at++)
                {
                    const sid = sidAt(guest.ptr(wholeAddress(sids) + at * width));
                    const found = sid === null ? null : accountOfSid(sid);
                    const entry = at * NAME.SIZE;
                    if (found === null)
                    {
                        block.u32(entry, SidTypeUnknown);
                        block.string(entry + NAME.NAME, sid === null ? '' : sidText(sid));
                        block.u32(entry + NAME.DOMAIN, 0xffffffff);
                        continue;
                    }
                    mapped++;
                    block.u32(entry, found.use);
                    block.string(entry + NAME.NAME, found.name);
                    block.u32(entry + NAME.DOMAIN, list.index(found.domain,
                        domainSidOf(sidBytes(found.sid))));
                }
                guest.setPtr(namesOut, block.write(host));
                guest.setPtr(domainsOut, list.write());
                return lookupStatus(mapped, count >>> 0);
            },
        },

        LsaLookupPrivilegeName: {
            sig: 'NTSTATUS LsaLookupPrivilegeName(LSA_HANDLE, PLUID Value, '
                + 'PLSA_UNICODE_STRING *Name)',
            /** @param {number[]} args */
            handler: ([policy, luid, out])=>{
                if (!isPolicy(policy))
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (wholeAddress(luid) === 0 || wholeAddress(out) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const low = guest.u32(luid);
                const name = guest.u32(luid + 4) === 0
                    ? [...PRIVILEGES].find(([, value])=>value === low)?.[0] : undefined;
                if (name === undefined)
                {
                    guest.setPtr(out, 0);
                    return STATUS_NO_SUCH_PRIVILEGE;
                }
                const block = new Block(2 * width, width);
                block.string(0, name);
                guest.setPtr(out, block.write(host));
                return STATUS_SUCCESS;
            },
        },

        /**
         * The account and the machine whose account it is, each a block of
         * its own.
         */
        LsaGetUserName: {
            sig: 'NTSTATUS LsaGetUserName(PUNICODE_STRING *UserName, PUNICODE_STRING *DomainName)',
            /** @param {number[]} args */
            handler: ([user, domain])=>{
                if (wholeAddress(user) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                for (const [out, text] of /** @type {const} */ ([[user, USER_NAME],
                    [domain, COMPUTER_NAME]]))
                {
                    if ((out >>> 0) !== 0)
                    {
                        const block = new Block(2 * width, width);
                        block.string(0, text);
                        guest.setPtr(out, block.write(host));
                    }
                }
                return STATUS_SUCCESS;
            },
        },
    };
}
