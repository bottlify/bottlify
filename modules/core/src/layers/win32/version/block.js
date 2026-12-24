/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A version resource as VerQueryValue walks it (winver.h VS_VERSIONINFO): a
 * tree of nodes, the fixed numbers at its root and the string tables under it.
 */

/** @typedef {Uint8Array | import('../../../system/port.js').GuestFields} Block */

/** @param {Block} block @param {number} at */
const field16 = (block, at)=>(block instanceof Uint8Array ? block[at] | block[at + 1] << 8
    : block.getUint16(at, true));

/** Rounds up to the next dword, which every part of this structure sits on. */
export const aligned = (/** @type {number} */ at)=>at + 3 & ~3;

/**
 * One node of the tree, and where its parts are.
 *
 * @param {Block} block
 * @param {number} at
 * @returns {{ length: number, valueLength: number, type: number, key: string,
 *             value: number, children: number, end: number } | null}
 */
export function readNode(block, at){
    if (at + 6 > block.byteLength)
    {
        return null;
    }
    const length = field16(block, at);
    const valueLength = field16(block, at + 2);
    const type = field16(block, at + 4);
    if (length < 6 || at + length > block.byteLength)
    {
        return null;
    }

    let cursor = at + 6;
    let key = '';
    while (cursor + 1 < at + length)
    {
        const unit = field16(block, cursor);
        cursor += 2;
        if (unit === 0)
        {
            break;
        }
        key += String.fromCharCode(unit);
    }

    const value = aligned(cursor);
    // Text values count characters, binary ones count bytes. Everything after
    // the value is a child, so this asymmetry decides where the children start.
    const valueBytes = type === 1 ? valueLength * 2 : valueLength;
    return {
        length,
        valueLength,
        type,
        key,
        value,
        children: aligned(value + valueBytes),
        end: at + length,
    };
}

/**
 * Walks a path of keys down the tree.
 *
 * @param {Block} block
 * @param {string[]} path
 * @returns {ReturnType<typeof readNode>}
 */
export function find(block, path){
    let node = readNode(block, 0);
    for (const step of path)
    {
        if (!node)
        {
            return null;
        }
        let at = node.children;
        /** @type {ReturnType<typeof readNode>} */
        let found = null;
        while (at < node.end)
        {
            const child = readNode(block, at);
            if (!child)
            {
                break;
            }
            if (child.key.toLowerCase() === step.toLowerCase())
            {
                found = child;
                break;
            }
            // A node of no length would make this loop for ever on a block that
            // is merely damaged rather than hostile.
            at = aligned(child.end);
            if (child.length === 0)
            {
                break;
            }
        }
        node = found;
    }
    return node;
}

/**
 * A text the block's first string table holds under a key -- `CompanyName`,
 * `OriginalFilename` -- whatever language that table is in; null when there
 * is none.
 *
 * @param {Uint8Array} block @param {string} key
 */
export function versionStringOf(block, key){
    const tables = find(block, ['StringFileInfo']);
    const table = tables && tables.children < tables.end ? readNode(block, tables.children) : null;
    const entry = table && find(block, ['StringFileInfo', table.key, key]);
    if (!entry || entry.type !== 1)
    {
        return null;
    }
    let text = '';
    for (let at = entry.value; at + 1 < entry.end; at += 2)
    {
        const unit = field16(block, at);
        if (unit === 0)
        {
            break;
        }
        text += String.fromCharCode(unit);
    }
    return text;
}
