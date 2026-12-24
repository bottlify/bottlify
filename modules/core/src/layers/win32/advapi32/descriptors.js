/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';

/**
 * Security descriptors read out of guest memory and written back: either form
 * a caller holds -- absolute, its parts pointers, or self-relative, its parts
 * offsets -- read into its parts, and the self-relative form laid out from
 * them. The descriptor calls and the objects that keep one share the layout.
 */

/**
 * TRUSTEE: the multiple trustee and its operation, the form, the type, and
 * the name, SID or objects structure the form says.
 */
export const TRUSTEE = struct([['MULTIPLE', 'ptr'], ['OPERATION', 'u32'], ['FORM', 'u32'],
    ['TYPE', 'u32'], ['NAME', 'ptr']]);
/** EXPLICIT_ACCESS: the rights, the ACCESS_MODE, the inheritance, then the trustee. */
export const EXPLICIT_ACCESS = struct([['PERMISSIONS', 'u32'], ['MODE', 'u32'],
    ['INHERITANCE', 'u32'], ['TRUSTEE', TRUSTEE]]);
/** OBJECTS_AND_SID: which GUIDs are present, the two GUIDs, the SID. */
export const OBJECTS_AND_SID = struct([['PRESENT', 'u32'], ['OBJECT_TYPE', 'u8', 16],
    ['INHERITED_TYPE', 'u8', 16], ['SID', 'ptr']]);
/** OBJECTS_AND_NAME: which names are present, the object's type and the three names. */
export const OBJECTS_AND_NAME = struct([['PRESENT', 'u32'], ['OBJECT_TYPE', 'u32'],
    ['TYPE_NAME', 'ptr'], ['INHERITED_NAME', 'ptr'], ['NAME', 'ptr']]);

/** SECURITY_DESCRIPTOR in its absolute form: the parts' pointers, at the process's width. */
export const ABSOLUTE = struct([['REVISION', 'u8'], ['SBZ1', 'u8'], ['CONTROL', 'u16'],
    ['OWNER', 'ptr'], ['GROUP', 'ptr'], ['SACL', 'ptr'], ['DACL', 'ptr']]);
/** And in its self-relative form: each part's offset from its start, a dword at any width. */
export const SD = Object.freeze({ REVISION: 0, CONTROL: 2, OWNER: 4, GROUP: 8, SACL: 12, DACL: 16,
    SIZE: 20 });
export const SE_OWNER_DEFAULTED = 0x0001;
export const SE_GROUP_DEFAULTED = 0x0002;
export const SE_DACL_PRESENT = 0x0004;
export const SE_DACL_DEFAULTED = 0x0008;
export const SE_SACL_PRESENT = 0x0010;
export const SE_SACL_DEFAULTED = 0x0020;
export const SE_DACL_AUTO_INHERIT_REQ = 0x0100;
export const SE_DACL_AUTO_INHERITED = 0x0400;
export const SE_DACL_PROTECTED = 0x1000;
export const SE_SACL_AUTO_INHERIT_REQ = 0x0200;
export const SE_SACL_AUTO_INHERITED = 0x0800;
export const SE_SACL_PROTECTED = 0x2000;
export const SE_RM_CONTROL_VALID = 0x4000;
export const SE_SELF_RELATIVE = 0x8000;

export const OWNER_SECURITY_INFORMATION = 0x1;
export const GROUP_SECURITY_INFORMATION = 0x2;
export const DACL_SECURITY_INFORMATION = 0x4;
export const SACL_SECURITY_INFORMATION = 0x8;
export const LABEL_SECURITY_INFORMATION = 0x10;

export const ACL_HEADER = 8;

/** The ACE types that name one trustee by a SID after the mask. */
const TRUSTEE_ACE_TYPES = new Set([0, 1, 2, 3, 0x11]);

/**
 * The parts of a descriptor, read: its control word and, for each part it
 * holds, the part's bytes -- a present ACL that is null comes back null.
 *
 * @typedef {Object} DescriptorParts
 * @property {number} control
 * @property {Uint8Array} [owner]
 * @property {Uint8Array} [group]
 * @property {Uint8Array | null} [dacl]
 * @property {Uint8Array | null} [sacl]
 */

/** @typedef {'OWNER' | 'GROUP' | 'SACL' | 'DACL'} PartName */

/**
 * A descriptor of either form where it lies: its control word, and where each part is, 0 for
 * one it does not have.
 *
 * @typedef {{ at: number, control: number, relative: boolean,
 *     part: (name: PartName) => number }} HeldDescriptor
 */

/**
 * The reader of a descriptor's header, the one place its two layouts are told apart. Null for
 * what is not one: its revision is one, as InitializeSecurityDescriptor writes.
 *
 * @param {import('../common/guest.js').Guest} guest
 * @returns {(descriptor: number) => HeldDescriptor | null}
 */
export function descriptorReader(guest){
    const layout = ABSOLUTE.at(guest.pointerSize);
    return descriptor=>{
        const at = wholeAddress(descriptor);
        if (at === 0 || guest.u8(at) !== 1)
        {
            return null;
        }
        const control = guest.u16(at + SD.CONTROL);
        const relative = (control & SE_SELF_RELATIVE) !== 0;
        return { at, control, relative, part: name=>{
            const offset = relative ? guest.u32(at + SD[name]) : 0;
            return relative ? offset && at + offset : guest.ptr(at + layout[name]);
        } };
    };
}

/**
 * What authz.dll asks of advapi32: every right a descriptor grants whoever
 * `member` says a SID means - all ones with no DACL, null for no descriptor.
 *
 * @typedef {{ sidAt: (sid: number) => Uint8Array | null, isToken: (handle: number) => boolean,
 *     granted: (descriptor: number, member: (sid: any) => boolean) => number | null
 *     }} DescriptorRights
 */

/**
 * A registry key's security by its handle, null or false where that is no
 * key's; `record` keeps what a key, by its number, was created with.
 *
 * @typedef {{ describe: (handle: number, wanted: number) => Uint8Array | null,
 *     keep: (handle: number, given: number, parts: DescriptorParts) => boolean,
 *     record: (key: number, descriptor: number) => void }} KeySecurity
 */

/**
 * @param {import('../common/guest.js').Guest} guest
 */
export function createDescriptorCodec(guest){
    const heldAt = descriptorReader(guest);

    /** A SID in guest memory, laid out, or null when it is not one. @param {number} sid */
    const sidAt = sid=>{
        if (wholeAddress(sid) === 0)
        {
            return null;
        }
        const count = guest.u8(sid + 1);
        // Copies: callers keep the parts in an object's descriptor past the call.
        return guest.u8(sid) === 1 && count <= 15 ? guest.snapshot(sid, 8 + 4 * count) : null;
    };

    /** An ACL in guest memory, its whole size as its header gives it. @param {number} acl */
    const aclAt = acl=>(wholeAddress(acl) === 0 ? null
        : guest.snapshot(acl, guest.u16(acl + 2)));

    /**
     * Each ACE of an ACL, walked by its sizes, or null when the ACL is not one.
     *
     * @param {Uint8Array} acl
     * @returns {{ type: number, flags: number, mask: number, bytes: Uint8Array,
     *             sid: Uint8Array | null }[] | null}
     */
    const acesIn = acl=>{
        if (acl.length < ACL_HEADER || acl[0] < 2 || acl[0] > 4)
        {
            return null;
        }
        const view = new DataView(acl.buffer, acl.byteOffset, acl.length);
        const count = view.getUint16(4, true);
        const aces = [];
        let at = ACL_HEADER;
        for (let index = 0; index < count; index++)
        {
            if (at + 8 > acl.length)
            {
                return null;
            }
            const size = view.getUint16(at + 2, true);
            if (size < 8 || at + size > acl.length)
            {
                return null;
            }
            const type = acl[at];
            const trustee = TRUSTEE_ACE_TYPES.has(type) && size >= 16
                ? acl.slice(at + 8, at + size) : null;
            aces.push({
                type, flags: acl[at + 1], mask: view.getUint32(at + 4, true),
                bytes: acl.slice(at, at + size),
                sid: trustee && trustee[0] === 1 && 8 + 4 * trustee[1] <= trustee.length
                    ? trustee.slice(0, 8 + 4 * trustee[1]) : null,
            });
            at += size;
        }
        return aces;
    };

    /**
     * A descriptor of either form, read into its parts, or null when it is
     * not one: its revision is one, as InitializeSecurityDescriptor writes.
     *
     * @param {number} descriptor @returns {DescriptorParts | null}
     */
    const partsOf = descriptor=>{
        const held = heldAt(descriptor);
        if (held === null)
        {
            return null;
        }
        const { control, part } = held;
        /** @type {DescriptorParts} */
        const parts = { control };
        const owner = sidAt(part('OWNER'));
        const group = sidAt(part('GROUP'));
        if (owner)
        {
            parts.owner = owner;
        }
        if (group)
        {
            parts.group = group;
        }
        if ((control & SE_DACL_PRESENT) !== 0)
        {
            parts.dacl = aclAt(part('DACL'));
        }
        if ((control & SE_SACL_PRESENT) !== 0)
        {
            parts.sacl = aclAt(part('SACL'));
        }
        return parts;
    };

    /**
     * A self-relative descriptor of the parts: the header, then the SACL,
     * DACL, owner and group, each at the offset the header names -- the
     * order Windows lays them out in. The control word is the one given,
     * with the self-relative bit set.
     *
     * @param {DescriptorParts} parts
     */
    const selfRelative = parts=>{
        const order = /** @type {const} */ (['sacl', 'dacl', 'owner', 'group']);
        const slots = { owner: SD.OWNER, group: SD.GROUP, sacl: SD.SACL, dacl: SD.DACL };
        const size = SD.SIZE + order.reduce((sum, name)=>sum + (parts[name]?.length ?? 0), 0);
        const bytes = new Uint8Array(size);
        const view = new DataView(bytes.buffer);
        bytes[0] = 1;
        view.setUint16(SD.CONTROL, parts.control | SE_SELF_RELATIVE, true);
        let at = SD.SIZE;
        for (const name of order)
        {
            const part = parts[name];
            if (part)
            {
                view.setUint32(slots[name], at, true);
                bytes.set(part, at);
                at += part.length;
            }
        }
        return bytes;
    };

    /**
     * The parts a SECURITY_INFORMATION asks for: the rest dropped, with the
     * bits in the control word that describe them.
     *
     * @param {DescriptorParts} parts @param {number} wanted
     * @returns {DescriptorParts}
     */
    const partsAskedFor = (parts, wanted)=>{
        /** @type {DescriptorParts} */
        const kept = { control: 0 };
        if ((wanted & OWNER_SECURITY_INFORMATION) !== 0 && parts.owner)
        {
            kept.owner = parts.owner;
            kept.control |= parts.control & SE_OWNER_DEFAULTED;
        }
        if ((wanted & GROUP_SECURITY_INFORMATION) !== 0 && parts.group)
        {
            kept.group = parts.group;
            kept.control |= parts.control & SE_GROUP_DEFAULTED;
        }
        if ((wanted & DACL_SECURITY_INFORMATION) !== 0 && parts.dacl !== undefined)
        {
            kept.dacl = parts.dacl;
            kept.control |= parts.control & (SE_DACL_PRESENT | SE_DACL_DEFAULTED
                | SE_DACL_AUTO_INHERIT_REQ | SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED);
        }
        if ((wanted & (SACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION)) !== 0
            && parts.sacl !== undefined)
        {
            kept.sacl = parts.sacl;
            kept.control |= parts.control & (SE_SACL_PRESENT | SE_SACL_DEFAULTED
                | SE_SACL_AUTO_INHERIT_REQ | SE_SACL_AUTO_INHERITED | SE_SACL_PROTECTED);
        }
        return kept;
    };

    return { heldAt, sidAt, aclAt, acesIn, partsOf, selfRelative, partsAskedFor };
}
