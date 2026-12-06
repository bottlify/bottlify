/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The file forms an Authenticode signature is found in, and the digest each
 * signs: what Windows' subject interface packages (SIPs) answer for a
 * cabinet and for a PE image.
 *
 * A signature cannot cover the bytes that record where it is, so each form
 * leaves those out of its digest. For a PE image the published rule is
 * Microsoft's "Windows Authenticode Portable Executable Signature Format":
 * the headers without the checksum and the certificate table's directory
 * entry, the sections in file order, then whatever follows them up to the
 * certificate table. For a cabinet no rule is published; the one here was
 * measured, and every one of 154 signed cabinets in a Microsoft redistributable
 * obeys it: the bytes up to cbCabinet, less reserved1, cbCFHeader and the
 * twenty bytes of the header's reserved area that locate the signature.
 *
 * A file is read as Windows' SIPs read it, never whole: its headers and its
 * signature as ranges, and its digest over the file streamed in order
 * (`SubjectFile`), so a signed installer of hundreds of megabytes is judged
 * in the memory a page of it takes.
 */

import { createDigestFor } from '../crypto/signature.js';
import { CompoundError, openCompound } from '../msi/compound.js';
import { parseGuid } from '../../../system/guid.js';
import { sameBytes } from '../crypto/x509.js';
import { utf16 } from '../common/utf16.js';
import { readInOrder } from '../kernel32/vfs.js';

/**
 * @typedef {Object} Subject
 * @property {'cab' | 'pe' | 'msi'} form
 * @property {Uint8Array | null} signature  The PKCS #7 SignedData, or null for none.
 * @property {(digestOid: string) => Uint8Array | null | Promise<Uint8Array | null>} digest
 *   The file's digest as the signature covers it; null for an algorithm not known.
 *   A promise where the file's bytes had to be waited for.
 */

/**
 * A file as a subject reads it.
 *
 * @typedef {Object} SubjectFile
 * @property {number} size
 * @property {(offset: number, length: number) => Uint8Array | Promise<Uint8Array>} read
 *   A range of its own: headers, a signature - never the file whole.
 * @property {(digest: { update: (bytes: Uint8Array) => void }, start: number, end: number)
 *   => unknown} hash  [start, end) fed to `digest` in order, a promise where it waits.
 */

/**
 * `use` on a file of the volume as a subject reads it, as Windows' SIPs
 * read one: its headers and signature as ranges, its digest streamed in
 * order where the volume holds it - never the file whole. Null to `use`
 * for a file that cannot be opened; the file let go once `use` settles.
 *
 * @template T
 * @param {import('../kernel32/vfs.js').NamedFiles & { read: (node: any, offset: number,
 *     length: number) => Uint8Array | Promise<Uint8Array> }} files @param {string} path
 * @param {(file: SubjectFile | null) => T | Promise<T>} use
 * @returns {T | Promise<T>}
 */
export function withSubjectFile(files, path, use){
    const stat = files.stat(path);
    const node = stat && !stat.isDirectory ? files.open(path, { read: true }) : null;
    if (!stat || !node)
    {
        return use(null);
    }
    /** @type {SubjectFile} */
    const file = {
        size: stat.size,
        read: (offset, length)=>files.read(node, offset, length),
        hash: (digest, start, end)=>readInOrder(files, node, start, end - start,
            bytes=>digest.update(bytes)),
    };
    let used;
    try
    {
        used = use(file);
    }
    catch (e){
        files.close(node);
        throw e;
    }
    if (used instanceof Promise)
    {
        return used.finally(()=>files.close(node));
    }
    files.close(node);
    return used;
}

/** The most of a file's start its headers are looked for in. */
const HEAD_BYTES = 64 * 1024;

/**
 * `then` on a value that may be a promise.
 *
 * @template T, U
 * @param {T | Promise<T>} value @param {(arrived: T) => U | Promise<U>} then
 * @returns {U | Promise<U>}
 */
const after = (value, then)=>(value instanceof Promise ? value.then(then) : then(value));

/**
 * A file held as bytes, as a test or a resource hands it.
 *
 * @param {Uint8Array} bytes @returns {SubjectFile}
 */
export const bytesFile = bytes=>({
    size: bytes.length,
    read: (offset, length)=>bytes.subarray(offset, offset + length),
    hash: (digest, start, end)=>digest.update(bytes.subarray(start, end)),
});

/** A cabinet header with a reserved area holds this where a signature is located. */
const CAB_SIGNATURE_MARKER = 0x00100000;
const CAB_RESERVE_PRESENT = 0x0004;
const CAB_HEADER = 36;

/** WIN_CERTIFICATE: a PKCS #7 SignedData, under either revision. */
const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;
const WIN_CERT_REVISIONS = [0x0100, 0x0200];
const CERTIFICATE_DIRECTORY = 4;

/**
 * The digest of the given ranges of a file, in order, streamed.
 *
 * @param {SubjectFile} file
 * @param {[number, number][]} ranges  [start, end) pairs, clipped to the file.
 */
const digestOfRanges = (file, ranges)=>(/** @type {string} */ digestOid)=>{
    const digest = createDigestFor(digestOid);
    if (!digest)
    {
        return null;
    }
    const clipped = ranges.map(([start, end])=>[Math.min(start, file.size),
        Math.min(end, file.size)]).filter(([start, end])=>end > start);
    /** @param {number} at @returns {Uint8Array | Promise<Uint8Array>} */
    const from = at=>(at === clipped.length ? digest.digest()
        : after(file.hash(digest, clipped[at][0], clipped[at][1]), ()=>from(at + 1)));
    return from(0);
};

/**
 * A subject whose signature, if any, lies at `at` for `length` bytes.
 *
 * @param {SubjectFile} file @param {Subject['form']} form
 * @param {Subject['digest']} digest @param {number} at @param {number} length
 * @returns {Subject | Promise<Subject>}
 */
const signedAt = (file, form, digest, at, length)=>(length <= 0
    ? { form, signature: null, digest }
    : after(file.read(at, length), signature=>({ form, signature, digest })));

/**
 * @param {Uint8Array} head  the file's first bytes @param {SubjectFile} file
 * @returns {Subject | Promise<Subject> | null}
 */
function cabinetSubject(head, file){
    if (head.length < CAB_HEADER || head[0] !== 0x4d || head[1] !== 0x53
        || head[2] !== 0x43 || head[3] !== 0x46)
    {
        return null;
    }
    const view = new DataView(head.buffer, head.byteOffset, head.length);
    const size = view.getUint32(8, true);
    const flags = view.getUint16(30, true);
    const digest = digestOfRanges(file, [[0, 4], [8, 36], [38, 40], [60, size]]);
    if ((flags & CAB_RESERVE_PRESENT) === 0 || head.length < 60
        || view.getUint16(36, true) < 20 || view.getUint32(40, true) !== CAB_SIGNATURE_MARKER)
    {
        return { form: 'cab', signature: null, digest };
    }
    const at = view.getUint32(44, true);
    const length = view.getUint32(48, true);
    return signedAt(file, 'cab', digest, at,
        at >= size && length > 0 && at + length <= file.size ? length : 0);
}

/**
 * @param {Uint8Array} bytes  the file's first bytes @param {SubjectFile} file
 * @returns {Subject | Promise<Subject> | null}
 */
function peSubject(bytes, file){
    if (bytes.length < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const header = view.getUint32(60, true);
    const optional = header + 24;
    if (optional + 96 > bytes.length || view.getUint32(header, true) !== 0x4550)
    {
        return null;
    }
    const magic = view.getUint16(optional, true);
    const directories = magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : 0;
    if (directories === 0 || directories > bytes.length)
    {
        return null;
    }
    const checksum = optional + 64;
    const entry = directories + CERTIFICATE_DIRECTORY * 8;
    const count = view.getUint32(directories - 4, true);
    const sizeOfHeaders = view.getUint32(optional + 60, true);
    if (count <= CERTIFICATE_DIRECTORY || entry + 8 > bytes.length)
    {
        return { form: 'pe', signature: null, digest: ()=>null };
    }
    const tableAt = view.getUint32(entry, true);
    const tableSize = view.getUint32(entry + 4, true);

    const sections = view.getUint16(header + 6, true);
    const sectionTable = optional + view.getUint16(header + 20, true);
    /** @type {[number, number][]} */
    const raw = [];
    for (let i = 0; i < sections && sectionTable + i * 40 + 40 <= bytes.length; i++)
    {
        const size = view.getUint32(sectionTable + i * 40 + 16, true);
        const pointer = view.getUint32(sectionTable + i * 40 + 20, true);
        if (size > 0)
        {
            raw.push([pointer, pointer + size]);
        }
    }
    raw.sort((a, b)=>a[0] - b[0]);
    const hashed = sizeOfHeaders + raw.reduce((sum, [start, end])=>sum + end - start, 0);
    /** @type {[number, number][]} */
    const ranges = [[0, checksum], [checksum + 4, entry], [entry + 8, sizeOfHeaders], ...raw];
    if (file.size > hashed)
    {
        ranges.push([hashed, file.size - tableSize]);
    }
    const digest = digestOfRanges(file, ranges);

    // The table has to be the file's last bytes: a file with more after its
    // signature is not the file that was signed (Wine's wintrust tests,
    // test_wintrust_digest, see TRUST_E_NOSIGNATURE for one).
    if (tableSize < 8 || tableAt + tableSize !== file.size)
    {
        return { form: 'pe', signature: null, digest };
    }
    // The table's first entry: its header, then its PKCS #7 SignedData.
    return after(file.read(tableAt, Math.min(tableSize, 8)), entryHead=>{
        const entryView = new DataView(entryHead.buffer, entryHead.byteOffset, entryHead.length);
        const length = entryView.getUint32(0, true);
        const revision = entryView.getUint16(4, true);
        const type = entryView.getUint16(6, true);
        return signedAt(file, 'pe', digest, tableAt + 8, length > 8 && length <= tableSize
            && WIN_CERT_REVISIONS.includes(revision) && type === WIN_CERT_TYPE_PKCS_SIGNED_DATA
            ? length - 8 : 0);
    });
}

/**
 * The signature form a file is, or null for one no SIP here answers for:
 * its headers read from its start, its signature from where they say.
 *
 * @param {SubjectFile} file
 * @returns {Subject | null | Promise<Subject | null>}
 */
export function subjectOf(file){
    return after(file.read(0, Math.min(file.size, HEAD_BYTES)),
        head=>cabinetSubject(head, file) ?? peSubject(head, file));
}

/**
 * `subjectOf` for bytes held whole, which answers at once.
 *
 * @param {Uint8Array} bytes
 * @returns {Subject | null}
 */
export function readSubject(bytes){
    return /** @type {Subject | null} */ (subjectOf(bytesFile(bytes)));
}

/** The streams of an installer database the signature is kept in, out of its digest. */
const MSI_SIGNATURE = '\u0005DigitalSignature';
const MSI_SIGNATURE_EX = '\u0005MsiDigitalSignatureEx';
/** How much of a stream is read at once to be digested. */
const STREAM_PIECE = 64 * 1024;

/**
 * An installer database (any compound file) as a signature's subject, as
 * Windows' MSI SIP answers it: the signature is the \x05DigitalSignature
 * stream, and the digest covers every other stream's contents and every
 * storage's class, a storage's children taken in the order of their names'
 * UTF-16LE bytes - a shorter name first where one starts the other - and its
 * class after them. That order was measured: Microsoft's own signed
 * databases (Visual C++ 2010's, PhysX's) digest to their stated value in it,
 * not in the directory's. A database signed with \x05MsiDigitalSignatureEx
 * also signs the entries' metadata: that stream holds a digest of every entry
 * but the two signature streams -- its name's UTF-16LE (none for the root), a
 * storage's class or a stream's size (four bytes), its state bits, and its
 * creation and modification times (none for the root) -- each storage before
 * its children, taken in the contents' order (measured too: the .NET Framework
 * 4.8 setup's databases match it, not the directory's); the signed digest is
 * then of that stream's bytes first, the contents after them. A stream whose
 * bytes differ from the metadata digest computed afresh says the database
 * was changed: its digest is that of nothing (TRUST_E_BAD_DIGEST).
 *
 * @param {SubjectFile} file
 * @returns {Subject | null | Promise<Subject | null>}  null at once for a file that does not
 *     start as a compound file
 */
export function msiSubject(file){
    return after(file.read(0, Math.min(file.size, 8)), bytes=>(bytes.length < 8
        || bytes[0] !== 0xd0 || bytes[1] !== 0xcf || bytes[2] !== 0x11 || bytes[3] !== 0xe0
        ? null : databaseSubject(file)));
}

/**
 * `msiSubject` of a file that starts as a compound file.
 *
 * @param {SubjectFile} file
 * @returns {Promise<Subject | null>}
 */
async function databaseSubject(file){
    let compound;
    try
    {
        compound = await openCompound({ size: file.size, read: file.read });
    }
    catch (e){
        if (e instanceof CompoundError)
        {
            return null;
        }
        throw e;
    }
    /** @param {Uint8Array} a @param {Uint8Array} b */
    const byBytes = (a, b)=>{
        for (let i = 0; i < Math.min(a.length, b.length); i++)
        {
            if (a[i] !== b[i])
            {
                return a[i] - b[i];
            }
        }
        return a.length - b.length;
    };
    /** What the digest covers, in order: streams, read when digested, and classes. */
    /** @type {(import('../msi/compound.js').CompoundNode | Uint8Array)[]} */
    const covered = [];
    let signature = null;
    /** The metadata digest the database was signed with, when it was. @type {Uint8Array | null} */
    let extended = null;
    /** @param {import('../msi/compound.js').CompoundNode} storage @param {boolean} root */
    const walk = async(storage, root)=>{
        const children = [...storage.children.values()]
            .map(node=>({ node, key: utf16(node.name) }))
            .sort((one, two)=>byBytes(one.key, two.key));
        for (const { node } of children)
        {
            if (root && node.name === MSI_SIGNATURE)
            {
                signature = await compound.readAll(node);
                continue;
            }
            if (root && node.name === MSI_SIGNATURE_EX)
            {
                extended = await compound.readAll(node);
                continue;
            }
            if (node.kind === 'stream')
            {
                covered.push(node);
            }
            else
            {
                await walk(node, false);
            }
        }
        covered.push(/** @type {Uint8Array} */ (parseGuid(storage.clsid
            ?? '{00000000-0000-0000-0000-000000000000}')));
    };
    await walk(compound.root, true);
    /**
     * The entries' metadata, in the directory's order, each storage before its
     * children; the signature streams left out.
     *
     * @param {import('../msi/compound.js').CompoundNode} node @param {boolean} root
     * @param {(piece: Uint8Array) => void} take
     */
    const metadata = (node, root, take)=>{
        const entry = node.entry ?? new Uint8Array(0x80);
        if (!root)
        {
            take(utf16(node.name));
        }
        take(node.kind === 'stream' ? entry.subarray(0x78, 0x7c) : entry.subarray(0x50, 0x60));
        take(entry.subarray(0x60, 0x64));
        if (!root)
        {
            take(entry.subarray(0x64, 0x74));
        }
        if (node.kind === 'storage')
        {
            const children = [...node.children.values()]
                .sort((one, two)=>byBytes(utf16(one.name), utf16(two.name)));
            for (const child of children)
            {
                if (!(root && (child.name === MSI_SIGNATURE || child.name === MSI_SIGNATURE_EX)))
                {
                    metadata(child, false, take);
                }
            }
        }
    };
    return {
        form: 'msi',
        signature,
        digest: async digestOid=>{
            const digest = createDigestFor(digestOid);
            if (!digest)
            {
                return null;
            }
            if (extended)
            {
                const prehash = /** @type {NonNullable<typeof digest>} */ (
                    createDigestFor(digestOid));
                metadata(compound.root, true, piece=>prehash.update(piece));
                if (!sameBytes(prehash.digest(), extended))
                {
                    return new Uint8Array(0);
                }
                digest.update(extended);
            }
            for (const piece of covered)
            {
                if (piece instanceof Uint8Array)
                {
                    digest.update(piece);
                    continue;
                }
                // A stream a piece at a time: never the database whole.
                for (let at = 0; at < piece.size; at += STREAM_PIECE)
                {
                    digest.update(await compound.read(piece, at,
                        Math.min(STREAM_PIECE, piece.size - at)));
                }
            }
            return digest.digest();
        },
    };
}
