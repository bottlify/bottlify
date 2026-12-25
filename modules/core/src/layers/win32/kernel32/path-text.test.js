/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byBackslashes, endsInSeparator, hasDrive, hasWildcard, isAbsolute, isDriveRoot,
    isPlainPath, settledPath } from './path-text.js';

/** The rules as expressions and lists, what the characters are held to. @param {string} rooted */
function settledByPieces(rooted){
    const root = rooted.startsWith('\\\\') ? '\\\\' : rooted.slice(0, 3);
    /** @type {string[]} */
    const parts = [];
    const pieces = rooted.slice(root.length).split('\\');
    pieces.forEach((part, index)=>{
        if (part === '..')
        {
            parts.pop();
            return;
        }
        const kept = part === '.' || /[*?]/.test(part) ? part
            : index === pieces.length - 1 ? part.replace(/[. ]+$/, '')
                : /[^.]\.$/.test(part) ? part.slice(0, -1) : part;
        if (kept !== '' && part !== '.')
        {
            parts.push(kept);
        }
    });
    return root + parts.join('\\');
}

test('a path read by its characters says what the expressions say of it', ()=>{
    const pieces = ['C', 'z', ':', '\\', '\\', '/', '.', '..', ' ', '*', '?', 'maps', 'é', 'İ',
        '\n', '[', '`', '{', 'C:\\', '\\\\?\\'];
    let state = 7;
    const next = (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >>> 8) % below;
    };
    let [plain, turned] = [0, 0];
    for (let round = 0; round < 200_000; round++)
    {
        let path = next(3) === 0 ? '' : 'C:\\';
        for (let i = next(8); i > 0; i--)
        {
            path += pieces[next(pieces.length)];
        }
        const said = JSON.stringify(path);
        assert.equal(hasDrive(path), /^[A-Za-z]:/.test(path), said);
        assert.equal(isDriveRoot(path), /^[A-Za-z]:[\\/]$/.test(path), said);
        assert.equal(isAbsolute(path), /^[A-Za-z]:\\/.test(path) || path.startsWith('\\\\'), said);
        assert.equal(endsInSeparator(path), /[\\/]$/.test(path), said);
        assert.equal(hasWildcard(path), /[*?]/.test(path), said);
        assert.equal(isPlainPath(path), /^[A-Za-z]:(?:\\[^\\/]*[^\\/. ])+$/.test(path), said);
        if (isAbsolute(path))
        {
            const settled = settledPath(path);
            assert.equal(settled, settledByPieces(path), said);
            plain += settled === path ? 1 : 0;
            turned += settled === path ? 0 : 1;
        }
    }
    assert.ok(plain > 1000 && turned > 1000, `${plain} as they were, ${turned} turned`);
});

test('a path is turned to backslashes as replacing each slash turns it', ()=>{
    const long = 'C:/base/maps/level_one.map';
    for (const path of ['', '/', 'C:\\plain.txt', 'C:/a', long, 'a/b', '//server/share',
        'C:/\u0416\u4e2d/\ud83d\ude00', `C:/${'folder/'.repeat(400)}x`])
    {
        assert.equal(byBackslashes(path), path.replaceAll('/', '\\'));
    }
    assert.equal(byBackslashes('C:/b'), 'C:\\b', 'a shorter one after a longer');
});
