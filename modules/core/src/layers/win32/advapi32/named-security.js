/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The security of an object named by its path or by its key's name:
 * GetNamedSecurityInfo and SetNamedSecurityInfo, which an installer calls to
 * read a folder's or a key's DACL, merge entries into it and set it back.
 *
 * The volume is NTFS and keeps security descriptors, as GetVolumeInformation
 * says with FILE_PERSISTENT_ACLS. So a file's security is answered the way
 * NTFS answers for one that inherited nothing and had none set -- full
 * control to the administrators, the system and the owner -- until a program
 * sets one, and what it sets is kept and answered back. The descriptors are
 * the run's, not a process's (a setup writes one and a service reads it in
 * another process of the one run), so they live in a store beside the hive
 * for the run's lifetime; nothing is written to the volume, so a later run
 * starts fresh (decisions.md A34).
 *
 * A registry key none was set on is answered in the shape Windows gives its
 * own keys, which its own tests check: owned by BUILTIN\Administrators, its
 * group the local system, its DACL reading for the users and everything for
 * the administrators and the system. What is set is kept beside the files',
 * by the key's number. Nothing here enforces either -- the one account is an
 * administrator.
 *
 * Both calls answer their error as the return value and leave the last error
 * alone, as Windows' own tests see SetNamedSecurityInfo do.
 */

import {
    HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS,
} from './registry.js';
import {
    WELL_KNOWN_SIDS, aceBytes, aclBytes, selfRelativeDescriptor, sidBytes,
} from './tokens.js';
import { createDescriptorCodec } from './descriptors.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/** Where the file-security record hook sits in the table, past the named exports. */
export const RECORD_SECURITY = Symbol('recordSecurity');
/**
 * Where a registry key's security sits in the table (`descriptors.js`'s KeySecurity), for the
 * calls that name the key by its handle.
 */
export const KEY_SECURITY = Symbol('keySecurity');

const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const ERROR_INVALID_ACL = 1336;
const ERROR_INVALID_SID = 1337;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_SECURITY_DESCR = 1338;

/** SE_OBJECT_TYPE: what kind of object a name names. */
const SE_FILE_OBJECT = 1;
const SE_SERVICE = 2;
const ERROR_SERVICE_DOES_NOT_EXIST = 1060;
const SE_REGISTRY_KEY = 4;
const SE_REGISTRY_WOW64_32KEY = 12;

/** SECURITY_INFORMATION: the parts of a descriptor asked for or given. */
const OWNER_SECURITY_INFORMATION = 0x1;
const GROUP_SECURITY_INFORMATION = 0x2;
const DACL_SECURITY_INFORMATION = 0x4;
const SACL_SECURITY_INFORMATION = 0x8;

/** The revisions an ACL is made with: ACL_REVISION through ACL_REVISION_DS. */
const ACL_REVISIONS = new Set([2, 3, 4]);
const ACL_HEADER = 8;

/** The roots a key's name begins with, as these calls spell them. */
const REGISTRY_ROOTS = new Map([
    ['CLASSES_ROOT', HKEY_CLASSES_ROOT], ['CURRENT_USER', HKEY_CURRENT_USER],
    ['MACHINE', HKEY_LOCAL_MACHINE], ['USERS', HKEY_USERS],
]);

/** The classes under the user's root and the machine's, which HKEY_CLASSES_ROOT shows as one. */
const CLASSES = 'Software\\Classes';

/** Longer than any path or key name a program could mean. */
const MAX_NAME = 0x8000;

const ACCESS_ALLOWED_ACE_TYPE = 0;
const OBJECT_INHERIT_ACE = 0x1;
const CONTAINER_INHERIT_ACE = 0x2;
const INHERITED_ACE = 0x10;
const KEY_READ = 0x20019;
const KEY_ALL_ACCESS = 0xf003f;
/** The generic rights a key maps to read/write/execute/all. */
const KEY_GENERIC = [KEY_READ, 0x20006, KEY_READ, KEY_ALL_ACCESS];
/** FILE_ALL_ACCESS, and the generic rights a file maps the same way. */
const FILE_ALL_ACCESS = 0x1f01ff;
const FILE_GENERIC = [0x120089, 0x120116, 0x1200a0, FILE_ALL_ACCESS];
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const GENERIC_EXECUTE = 0x20000000;
const GENERIC_ALL = 0x10000000;

/**
 * The generic rights of a mask turned into the object's specific ones, the
 * generic bits themselves dropped: what GetNamedSecurityInfo answers for an
 * ACE a program set with GENERIC_ALL.
 *
 * @param {number} mask @param {readonly number[]} specific
 */
const toSpecificMask = (mask, specific)=>{
    let mapped = mask & ~(GENERIC_READ | GENERIC_WRITE | GENERIC_EXECUTE | GENERIC_ALL);
    [GENERIC_READ, GENERIC_WRITE, GENERIC_EXECUTE, GENERIC_ALL].forEach((bit, at)=>{
        if ((mask & bit) !== 0)
        {
            mapped |= specific[at];
        }
    });
    return wholeAddress(mapped);
};

/** CREATOR OWNER, S-1-3-0: the placeholder an inherited ACE names for whoever owns the child. */
const CREATOR_OWNER = { authority: 3, subAuthorities: [0] };

/**
 * An allowed ACE the key's subkeys inherit.
 *
 * @param {import('./tokens.js').Sid} sid @param {number} mask
 */
const keyAce = (sid, mask)=>aceBytes(ACCESS_ALLOWED_ACE_TYPE, CONTAINER_INHERIT_ACE, mask,
    sidBytes(sid));

/** A key's DACL: reading for the users, everything for the administrators and the system. */
const KEY_DACL = aclBytes([
    keyAce(WELL_KNOWN_SIDS.users, KEY_READ),
    keyAce(WELL_KNOWN_SIDS.administrators, KEY_ALL_ACCESS),
    keyAce(WELL_KNOWN_SIDS.system, KEY_ALL_ACCESS),
]);

/**
 * The DACL an NTFS volume gives a file or directory that inherited nothing
 * and had none set: full control to the administrators, the system and the
 * owner, as Windows lays a fresh volume's out. A directory's ACEs are
 * inheritable; a file's are marked inherited.
 *
 * @param {boolean} directory
 */
const defaultFileDacl = directory=>{
    const flags = directory ? OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE : INHERITED_ACE;
    return aclBytes([WELL_KNOWN_SIDS.administrators, WELL_KNOWN_SIDS.system, CREATOR_OWNER]
        .map(sid=>aceBytes(ACCESS_ALLOWED_ACE_TYPE, flags, FILE_ALL_ACCESS, sidBytes(sid))));
};

/** @param {string} path  Case and forward slashes folded. */
const keyForPath = path=>path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * Each ACE of an ACL with its mask mapped from the generic rights to the
 * object's, so a file's DACL set with GENERIC_ALL reads back as FILE_ALL_ACCESS.
 *
 * @param {Uint8Array} acl @param {readonly number[]} specific @returns {Uint8Array} the ACL rebuilt
 */
const mappedAcl = (acl, specific)=>{
    const view = new DataView(acl.buffer, acl.byteOffset, acl.length);
    const count = view.getUint16(4, true);
    const aces = [];
    let at = 8;
    for (let index = 0; index < count && at + 8 <= acl.length; index++)
    {
        const size = view.getUint16(at + 2, true);
        const ace = acl.slice(at, at + size).slice();
        const mask = toSpecificMask(view.getUint32(at + 4, true), specific);
        new DataView(ace.buffer).setUint32(4, mask, true);
        aces.push(ace);
        at += size;
    }
    return aclBytes(aces, acl[0]);
};

/**
 * The directory a path is in, or null for a bare name, which is in the
 * current one. A drive's root keeps its backslash: "C:" alone names the
 * current directory of the drive, not its root.
 *
 * @param {string} path
 */
const parentOf = path=>{
    const trimmed = path.replace(/[\\/]+$/, '');
    const at = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
    if (at < 0)
    {
        return null;
    }
    const parent = trimmed.slice(0, at);
    return parent === '' || /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
};

/**
 * The run's store of the descriptors programs set on files and registry keys,
 * by `fileKey` and `registryKey`: a map, or
 * the run's across a link (`system-link.js`), which answers these two.
 *
 * @typedef {Pick<Map<string, { owner?: Uint8Array, group?: Uint8Array,
 *     dacl?: Uint8Array | null }>, 'get' | 'set'>} FileSecurity
 */

/**
 * @typedef {Object} NamedSecurityHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} [allocate]  LocalFree-compatible: where a
 *           descriptor is handed out. Without it a read fails as out of memory.
 * @property {{ stat: (path: string) => { exists: boolean, isDirectory: boolean } | null,
 *              fileId?: (path: string) => number }} [files]
 *           The volume. Without it no file is found.
 * @property {{ root: (root: number) => number | null,
 *              open: (key: number, path?: string | null) => number | null,
 *              throughClasses: (key: number) => boolean,
 *              placeOf: (key: number) => { name: string } | null }} hive
 * @property {(handle: number) => number | null} keyOf  The key an HKEY names, by its number.
 * @property {FileSecurity} security
 *           The run's store of the descriptors programs set on files,
 *           shared by every process of the run.
 * @property {(path: string) => string} [resolvePath]  A path made absolute, to key the store by.
 * @property {(code: number) => void} [setLastError]  For the BOOL file-security calls.
 * @property {() => { describe: (name: string, wanted: number) => Uint8Array | null,
 *              keep: (name: string, parts: { owner?: Uint8Array, group?: Uint8Array,
 *                     dacl?: Uint8Array | null }) => void } | null} [services]
 *           The service manager's security by a service's name; without it a
 *           service has none by name here.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * Builds the function table: name -> { argBytes, handler }.
 *
 * @param {NamedSecurityHost} host
 */
export function createNamedSecurityFunctions(host){
    const { guest } = host;
    const codec = createDescriptorCodec(guest);
    const store = host.security;

    /**
     * What a file's descriptor is kept under: the file's number on its drive,
     * which every name of it has, a rename carries and no later file is given;
     * its path for one the volume does not number (a library standing in the
     * system folder).
     *
     * @param {string} path
     */
    const fileKey = path=>{
        const at = host.resolvePath?.(path) ?? path;
        const number = host.files?.fileId?.(at) ?? 0;
        return number === 0 ? keyForPath(at) : `${at.slice(0, 2).toLowerCase()}#${number}`;
    };

    /**
     * Whether a path names something on the volume, and if not, why: the
     * file is not there, or the directory it would be in is not either.
     *
     * @param {string} path @returns {number}
     */
    const findFile = path=>{
        if (!host.files)
        {
            return ERROR_FILE_NOT_FOUND;
        }
        if (host.files.stat(path)?.exists)
        {
            return ERROR_SUCCESS;
        }
        const parent = parentOf(path);
        return parent !== null && !host.files.stat(parent)?.isDirectory
            ? ERROR_PATH_NOT_FOUND : ERROR_FILE_NOT_FOUND;
    };

    /**
     * What a key's descriptor is kept under: its number, the run's for as long
     * as the key is there and never another's. A key seen through the classes
     * root is the user's of that name, or the machine's.
     *
     * @param {number} key
     */
    const registryKey = key=>{
        if (host.hive.throughClasses(key))
        {
            const path = host.hive.placeOf(key)?.name;
            for (const id of [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE])
            {
                const root = host.hive.root(id);
                const real = root === null ? null
                    : host.hive.open(root, CLASSES + (path ? `\\${path}` : ''));
                if (real !== null)
                {
                    return `key#${real}`;
                }
            }
        }
        return `key#${key}`;
    };

    /**
     * The key a name -- a root's name, then the path under it -- names in the
     * hive, or the error that says there is none.
     *
     * @param {string} name @returns {{ kind: 'key', at: string } | number}
     */
    const keyNamed = name=>{
        const cut = name.indexOf('\\');
        const root = REGISTRY_ROOTS.get((cut < 0 ? name : name.slice(0, cut)).toUpperCase());
        if (root === undefined)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const key = host.hive.root(root);
        const found = key === null ? null
            : host.hive.open(key, cut < 0 ? null : name.slice(cut + 1));
        return found === null ? ERROR_FILE_NOT_FOUND : { kind: 'key', at: registryKey(found) };
    };

    /**
     * An object with security here: a file or a key by where in the store its
     * descriptor is kept, a service by its name.
     *
     * @typedef {{ kind: 'file', at: string, directory: boolean } | { kind: 'key', at: string }
     *     | { kind: 'service', name: string }} SecuredObject
     */
    /**
     * The kind of object a name names, or the error that says there is none.
     * A service is the service manager's, by its name. The kinds of object
     * this machine keeps nothing about by name - a printer, a share, a kernel
     * object - are reported and answered as not implemented, which a caller
     * can tell from "not there".
     *
     * @param {string} api @param {number} pointer @param {number} type @param {boolean} wide
     * @returns {SecuredObject | number}
     */
    const objectOf = (api, pointer, type, wide)=>{
        if ((pointer >>> 0) === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const name = guest.text(pointer, wide, wide ? MAX_NAME * 2 : MAX_NAME);
        switch (type >>> 0)
        {
            case SE_FILE_OBJECT:
            {
                const error = findFile(name);
                return error === ERROR_SUCCESS ? { kind: 'file', at: fileKey(name),
                    directory: host.files?.stat(name)?.isDirectory === true } : error;
            }
            case SE_SERVICE:
            {
                const services = host.services?.();
                if (services)
                {
                    return services.describe(name, 0) === null ? ERROR_SERVICE_DOES_NOT_EXIST
                        : { kind: 'service', name };
                }
                break;
            }
            case SE_REGISTRY_KEY:
            case SE_REGISTRY_WOW64_32KEY:
                return keyNamed(name);
            default:
                break;
        }
        if ((type >>> 0) === 0 || (type >>> 0) > SE_REGISTRY_WOW64_32KEY)
        {
            return ERROR_INVALID_PARAMETER;
        }
        host.divergence?.(api, `object type ${type >>> 0} has no security by name here`);
        return ERROR_CALL_NOT_IMPLEMENTED;
    };

    /**
     * The descriptor an object has, with the parts asked for. A file's or a
     * key's is what a program set on it, kept in the store, or -- having set
     * none -- the volume's or the hive's: owned by the administrators, its
     * group the system, and its DACL `defaultFileDacl` or `KEY_DACL`. A mask
     * set with the generic rights reads back as the object's specific ones.
     *
     * A service's is the service manager's, as QueryServiceObjectSecurity
     * answers it.
     *
     * @param {SecuredObject} object @param {number} wanted
     * @returns {{ bytes: Uint8Array, offsets: { owner: number, group: number, dacl: number,
     *             sacl: number } }}
     */
    const descriptorOf = (object, wanted)=>{
        /** @param {number} bit */
        const asked = bit=>(wanted & bit) !== 0;
        if (object.kind === 'service')
        {
            const bytes = /** @type {Uint8Array} */ (
                host.services?.()?.describe(object.name, wanted));
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
            return { bytes, offsets: { owner: view.getUint32(4, true),
                group: view.getUint32(8, true), sacl: view.getUint32(12, true),
                dacl: view.getUint32(16, true) } };
        }
        const held = store.get(object.at);
        const dacl = held && 'dacl' in held
            ? held.dacl && mappedAcl(held.dacl, object.kind === 'file' ? FILE_GENERIC : KEY_GENERIC)
            : object.kind === 'file' ? defaultFileDacl(object.directory) : KEY_DACL;
        return selfRelativeDescriptor({
            ...asked(OWNER_SECURITY_INFORMATION)
                ? { owner: held?.owner ?? sidBytes(WELL_KNOWN_SIDS.administrators) } : {},
            ...asked(GROUP_SECURITY_INFORMATION)
                ? { group: held?.group ?? sidBytes(WELL_KNOWN_SIDS.system) } : {},
            ...asked(DACL_SECURITY_INFORMATION) ? { dacl } : {},
            ...object.kind === 'file' && asked(SACL_SECURITY_INFORMATION) ? { sacl: null } : {},
        });
    };

    /**
     * The parts a caller gave, each only where its bit is in `given`: the
     * SIDs and the DACL as bytes, the DACL null for the null DACL.
     *
     * @param {number} given @param {number} owner @param {number} group @param {number} dacl
     */
    const partsGiven = (given, owner, group, dacl)=>{
        /** @type {{ owner?: Uint8Array, group?: Uint8Array, dacl?: Uint8Array | null }} */
        const held = {};
        if ((given & OWNER_SECURITY_INFORMATION) !== 0)
        {
            const sid = codec.sidAt(owner);
            if (sid)
            {
                held.owner = sid;
            }
        }
        if ((given & GROUP_SECURITY_INFORMATION) !== 0)
        {
            const sid = codec.sidAt(group);
            if (sid)
            {
                held.group = sid;
            }
        }
        if ((given & DACL_SECURITY_INFORMATION) !== 0)
        {
            if ((dacl >>> 0) === 0)
            {
                held.dacl = null;
            }
            else
            {
                // A copy: the object keeps its DACL past the call.
                held.dacl = guest.snapshot(dacl, guest.u16(dacl + 2));
            }
        }
        return held;
    };

    /**
     * Keeps the parts a descriptor holds -- owner, group and a present DACL,
     * each only where its bit is in `given` -- on a file or a key.
     *
     * @param {string} at  Where in the store. @param {number} given
     * @param {import('./descriptors.js').DescriptorParts} parts
     */
    const recordDescriptor = (at, given, parts)=>{
        const held = { ...store.get(at) };
        if ((given & OWNER_SECURITY_INFORMATION) !== 0 && parts.owner)
        {
            held.owner = parts.owner;
        }
        if ((given & GROUP_SECURITY_INFORMATION) !== 0 && parts.group)
        {
            held.group = parts.group;
        }
        if ((given & DACL_SECURITY_INFORMATION) !== 0 && parts.dacl !== undefined)
        {
            held.dacl = parts.dacl;
        }
        store.set(at, held);
    };

    /** @param {number} code @returns {0} fails a BOOL call with a last error */
    const setError = code=>{
        host.setLastError?.(code);
        return 0;
    };

    /**
     * DWORD GetNamedSecurityInfo(LPCTSTR pObjectName, SE_OBJECT_TYPE ObjectType,
     *   SECURITY_INFORMATION SecurityInfo, PSID *ppsidOwner, PSID *ppsidGroup,
     *   PACL *ppDacl, PACL *ppSacl, PSECURITY_DESCRIPTOR *ppSecurityDescriptor)
     *
     * The descriptor, self-relative, in a LocalAlloc block the caller frees;
     * the part pointers point into it, and one for a part that is not there
     * -- a null DACL -- is NULL. Without the descriptor's pointer, every part
     * asked for needs one of its own and at least one must be given, which
     * is what Windows' own tests see refused.
     *
     * @param {boolean} wide
     */
    const getNamedSecurityInfo = wide=>({
        argBytes: 32,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [name, type, wanted, owner, group, dacl, sacl,
            descriptor])=>{
            const outs = [[OWNER_SECURITY_INFORMATION, owner], [GROUP_SECURITY_INFORMATION, group],
                [DACL_SECURITY_INFORMATION, dacl], [SACL_SECURITY_INFORMATION, sacl]];
            if ((descriptor >>> 0) === 0 && (outs.every(([, out])=>wholeAddress(out) === 0)
                || outs.some(([bit, out])=>(wanted & bit) !== 0 && wholeAddress(out) === 0)))
            {
                return ERROR_INVALID_PARAMETER;
            }
            const object = objectOf('GetNamedSecurityInfo', name, type, wide);
            if (typeof object === 'number')
            {
                return object;
            }
            if (!host.allocate)
            {
                return ERROR_NOT_ENOUGH_MEMORY;
            }
            const { bytes, offsets } = descriptorOf(object, wanted >>> 0);
            const block = host.allocate(bytes.length);
            guest.setBytes(block, bytes);
            for (const [out, offset] of [[owner, offsets.owner], [group, offsets.group],
                [dacl, offsets.dacl], [sacl, offsets.sacl]])
            {
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, offset === 0 ? 0 : block + offset);
                }
            }
            if ((descriptor >>> 0) !== 0)
            {
                guest.setPtr(descriptor, block);
            }
            return ERROR_SUCCESS;
        },
    });

    /**
     * Whether what a caller passes as a part of a descriptor could be one: a
     * SID of revision 1 and no more sub-authorities than one holds, an ACL of
     * a revision there is and at least its header long. NULL is a part not
     * given, or the null DACL.
     *
     * @param {number} sid
     */
    const badSid = sid=>{
        if ((sid >>> 0) === 0)
        {
            return false;
        }
        return guest.u8(sid) !== 1 || guest.u8(sid + 1) > 15;
    };
    /** @param {number} acl */
    const badAcl = acl=>{
        if ((acl >>> 0) === 0)
        {
            return false;
        }
        return !ACL_REVISIONS.has(guest.u8(acl)) || guest.u16(acl + 2) < ACL_HEADER;
    };

    /**
     * DWORD SetNamedSecurityInfo(LPTSTR pObjectName, SE_OBJECT_TYPE ObjectType,
     *   SECURITY_INFORMATION SecurityInfo, PSID psidOwner, PSID psidGroup,
     *   PACL pDacl, PACL pSacl)
     *
     * The object has to be there, and the parts given have to be a SID or an
     * ACL; then the object keeps them, and a read afterwards answers them.
     *
     * @param {boolean} wide
     */
    const setNamedSecurityInfo = wide=>({
        argBytes: 28,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [name, type, given, owner, group, dacl, sacl])=>{
            const object = objectOf('SetNamedSecurityInfo', name, type, wide);
            if (typeof object === 'number')
            {
                return object;
            }
            if (((given & OWNER_SECURITY_INFORMATION) !== 0 && badSid(owner))
                || ((given & GROUP_SECURITY_INFORMATION) !== 0 && badSid(group)))
            {
                return ERROR_INVALID_SID;
            }
            if (((given & DACL_SECURITY_INFORMATION) !== 0 && badAcl(dacl))
                || ((given & SACL_SECURITY_INFORMATION) !== 0 && badAcl(sacl)))
            {
                return ERROR_INVALID_ACL;
            }
            const parts = partsGiven(given >>> 0, owner, group, dacl);
            if (object.kind === 'service')
            {
                host.services?.()?.keep(object.name, parts);
            }
            else
            {
                store.set(object.at, { ...store.get(object.at), ...parts });
            }
            return ERROR_SUCCESS;
        },
    });

    /**
     * BOOL GetFileSecurity(LPCTSTR lpFileName, SECURITY_INFORMATION RequestedInformation,
     *   PSECURITY_DESCRIPTOR pSecurityDescriptor, DWORD nLength, LPDWORD lpnLengthNeeded)
     *
     * The file's descriptor, self-relative, into the caller's own buffer by
     * the size convention; the parts are the same GetNamedSecurityInfo gives.
     *
     * @param {boolean} wide
     */
    const getFileSecurity = wide=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [name, wanted, descriptor, length, needed])=>{
            const object = objectOf('GetFileSecurity', name, SE_FILE_OBJECT, wide);
            if (typeof object === 'number')
            {
                return setError(object);
            }
            const { bytes } = descriptorOf(object, wanted >>> 0);
            if ((needed >>> 0) !== 0)
            {
                guest.set32(needed, bytes.length);
            }
            if ((length >>> 0) < bytes.length || (descriptor >>> 0) === 0)
            {
                return setError(ERROR_INSUFFICIENT_BUFFER);
            }
            guest.setBytes(descriptor, bytes);
            return 1;
        },
    });

    /**
     * BOOL SetFileSecurity(LPCTSTR lpFileName, SECURITY_INFORMATION SecurityInformation,
     *   PSECURITY_DESCRIPTOR pSecurityDescriptor)
     *
     * The parts the information names, taken from the descriptor, kept on the
     * file for the run.
     *
     * @param {boolean} wide
     */
    const setFileSecurity = wide=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [name, given, descriptor])=>{
            const object = objectOf('SetFileSecurity', name, SE_FILE_OBJECT, wide);
            if (typeof object === 'number')
            {
                return setError(object);
            }
            const parts = codec.partsOf(descriptor);
            if (parts === null)
            {
                return setError(ERROR_INVALID_SECURITY_DESCR);
            }
            recordDescriptor(/** @type {{ at: string }} */ (object).at, given >>> 0, parts);
            return 1;
        },
    });

    /** What an object's creation gives it: every part its descriptor has. */
    const EVERY_PART = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION
        | DACL_SECURITY_INFORMATION;

    /** @type {import('./descriptors.js').KeySecurity} */
    const keySecurity = {
        describe: (handle, wanted)=>{
            const key = host.keyOf(handle);
            return key === null ? null
                : descriptorOf({ kind: 'key', at: registryKey(key) }, wanted).bytes;
        },
        keep: (handle, given, parts)=>{
            const key = host.keyOf(handle);
            if (key === null)
            {
                return false;
            }
            recordDescriptor(registryKey(key), given, parts);
            return true;
        },
        record: (key, descriptor)=>{
            const parts = descriptor === 0 ? null : codec.partsOf(descriptor);
            if (parts !== null)
            {
                recordDescriptor(registryKey(key), EVERY_PART, parts);
            }
        },
    };

    /**
     * LONG RegGetKeySecurity(HKEY hKey, SECURITY_INFORMATION SecurityInformation,
     *   PSECURITY_DESCRIPTOR pSecurityDescriptor, LPDWORD lpcbSecurityDescriptor)
     *
     * An open key's descriptor, self-relative, as GetNamedSecurityInfo answers
     * one by name; a buffer too
     * small is told the size, ERROR_INSUFFICIENT_BUFFER. The error is the
     * return value.
     */
    const regGetKeySecurity = {
        argBytes: 16,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [key, wanted, descriptor, size])=>{
            const bytes = keySecurity.describe(key, wanted >>> 0);
            if (bytes === null)
            {
                return ERROR_INVALID_HANDLE;
            }
            if ((size >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const room = guest.u32(size);
            guest.set32(size, bytes.length);
            if (room < bytes.length || (descriptor >>> 0) === 0)
            {
                return ERROR_INSUFFICIENT_BUFFER;
            }
            guest.setBytes(descriptor, bytes);
            return ERROR_SUCCESS;
        },
    };

    /**
     * LONG RegSetKeySecurity(HKEY hKey, SECURITY_INFORMATION SecurityInformation,
     *   PSECURITY_DESCRIPTOR pSecurityDescriptor)
     *
     * The parts the information names, taken from the descriptor, kept on the
     * key for the run.
     */
    const regSetKeySecurity = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [key, given, descriptor])=>{
            const parts = codec.partsOf(descriptor);
            if (parts === null)
            {
                return host.keyOf(key) === null ? ERROR_INVALID_HANDLE : ERROR_INVALID_PARAMETER;
            }
            return keySecurity.keep(key, given >>> 0, parts) ? ERROR_SUCCESS
                : ERROR_INVALID_HANDLE;
        },
    };

    /**
     * BOOL DecryptFile(LPCTSTR lpFileName, DWORD dwReserved)
     *
     * No file on this volume is encrypted (there is no EFS), so a file that is
     * there is already in the clear and the call succeeds without changing
     * it, as Windows answers for a file that was never encrypted; one that is
     * not there fails as a lookup does. A setup engine calls it on each file
     * it copies into its cache.
     *
     * @param {boolean} wide
     */
    const decryptFile = wide=>({
        argBytes: 8,
        handler: (/** @type {number[]} */ [name])=>{
            const object = objectOf('DecryptFile', name, SE_FILE_OBJECT, wide);
            return typeof object === 'number' ? setError(object) : 1;
        },
    });

    return {
        DecryptFileA: signed(
            'BOOL DecryptFileA(LPCTSTR lpFileName, DWORD dwReserved)',
            decryptFile(false)),
        DecryptFileW: signed(
            'BOOL DecryptFileW(LPCTSTR lpFileName, DWORD dwReserved)',
            decryptFile(true)),
        GetNamedSecurityInfoA: signed(
            'DWORD GetNamedSecurityInfoA(LPCTSTR pObjectName, '
                + 'SE_OBJECT_TYPE ObjectType, SECURITY_INFORMATION SecurityInfo, PSID *ppsidOwner, '
                + 'PSID *ppsidGroup, PACL *ppDacl, PACL *ppSacl, '
                + 'PSECURITY_DESCRIPTOR *ppSecurityDescriptor)',
            getNamedSecurityInfo(false)),
        GetNamedSecurityInfoW: signed(
            'DWORD GetNamedSecurityInfoW(LPCTSTR pObjectName, '
                + 'SE_OBJECT_TYPE ObjectType, SECURITY_INFORMATION SecurityInfo, PSID *ppsidOwner, '
                + 'PSID *ppsidGroup, PACL *ppDacl, PACL *ppSacl, '
                + 'PSECURITY_DESCRIPTOR *ppSecurityDescriptor)',
            getNamedSecurityInfo(true)),
        SetNamedSecurityInfoA: signed(
            'DWORD SetNamedSecurityInfoA(LPTSTR pObjectName, '
                + 'SE_OBJECT_TYPE ObjectType, SECURITY_INFORMATION SecurityInfo, PSID psidOwner, '
                + 'PSID psidGroup, PACL pDacl, PACL pSacl)',
            setNamedSecurityInfo(false)),
        SetNamedSecurityInfoW: signed(
            'DWORD SetNamedSecurityInfoW(LPTSTR pObjectName, '
                + 'SE_OBJECT_TYPE ObjectType, SECURITY_INFORMATION SecurityInfo, PSID psidOwner, '
                + 'PSID psidGroup, PACL pDacl, PACL pSacl)',
            setNamedSecurityInfo(true)),
        GetFileSecurityA: signed(
            'BOOL GetFileSecurityA(LPCTSTR lpFileName, '
                + 'SECURITY_INFORMATION RequestedInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor, DWORD nLength, '
                + 'LPDWORD lpnLengthNeeded)',
            getFileSecurity(false)),
        GetFileSecurityW: signed(
            'BOOL GetFileSecurityW(LPCTSTR lpFileName, '
                + 'SECURITY_INFORMATION RequestedInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor, DWORD nLength, '
                + 'LPDWORD lpnLengthNeeded)',
            getFileSecurity(true)),
        SetFileSecurityA: signed(
            'BOOL SetFileSecurityA(LPCTSTR lpFileName, '
                + 'SECURITY_INFORMATION SecurityInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor)',
            setFileSecurity(false)),
        SetFileSecurityW: signed(
            'BOOL SetFileSecurityW(LPCTSTR lpFileName, '
                + 'SECURITY_INFORMATION SecurityInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor)',
            setFileSecurity(true)),
        RegGetKeySecurity: signed(
            'LONG RegGetKeySecurity(HKEY hKey, '
                + 'SECURITY_INFORMATION SecurityInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor, LPDWORD lpcbSecurityDescriptor)',
            regGetKeySecurity),
        RegSetKeySecurity: signed(
            'LONG RegSetKeySecurity(HKEY hKey, '
                + 'SECURITY_INFORMATION SecurityInformation, '
                + 'PSECURITY_DESCRIPTOR pSecurityDescriptor)',
            regSetKeySecurity),
        [KEY_SECURITY]: keySecurity,
        /**
         * Keeps the descriptor CreateFile or CreateDirectory was given, as
         * SetFileSecurity keeps one: the owner, group and DACL it holds, on
         * the new object. Nothing when no descriptor was passed.
         *
         * @param {string} path @param {number} sd  The SECURITY_DESCRIPTOR, or 0.
         */
        [RECORD_SECURITY]: (path, sd)=>{
            const parts = (sd >>> 0) === 0 ? null : codec.partsOf(sd);
            if (parts !== null)
            {
                recordDescriptor(fileKey(path), EVERY_PART, parts);
            }
        },
    };
}
