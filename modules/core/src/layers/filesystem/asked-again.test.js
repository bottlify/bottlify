/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A path asked again is answered from what was found last: the same answers, whatever was made,
 * deleted, renamed or pointed elsewhere between, as a path never spelled so before gets.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../process/page-file.fixture.js';
import { logHost } from '../log/testing.fixture.js';
import { matchName } from './internal/paths.js';
import { filesystemModule } from './module.js';

const NAMES = ['a', 'B', 'c.txt', 'Long Name.dat'];

/** What `ask` answers, or the code it is refused with. @param {() => any} ask */
const said = ask=>{
    try
    {
        return ask();
    }
    catch (e){
        return /** @type {any} */ (e).code ?? e;
    }
};

test('a path asked again answers as one never asked, whatever changed between', async()=>{
    const pageFile = await testPageFile({ budget: 8 << 20, segmentBytes: 1 << 20, disk: false });
    const fs = await filesystemModule.create({ pageFile }, await logHost());
    let seed = 5;
    const next = (/** @type {number} */ n)=>{
        seed = Math.imul(seed, 1103515245) + 12345 | 0;
        return (seed >>> 8) % n;
    };
    const place = ()=>Array.from({ length: 1 + next(3) }, ()=>NAMES[next(NAMES.length)]).join('\\');
    const asked = Array.from({ length: 6 }, place);
    let [found, changed] = [0, 0];
    for (let step = 0; step < 4000; step++)
    {
        // Asked just before the change and just after it: what was found is still known.
        const one = asked[next(asked.length)];
        const known = [`C:\\${one}`, one];
        known.forEach(path=>said(()=>fs.stat(path)));
        const path = `C:\\${next(2) === 0 ? one : place()}`;
        const kind = next(7);
        const done = said(()=>{
            kind === 0 ? fs.createDirectory(path) : kind === 1
                ? fs.close(fs.open(path, { write: true, disposition: 'open-always' }))
                : kind === 2 ? fs.deleteFile(path) : kind === 3 ? fs.removeDirectory(path)
                    : kind === 4 ? fs.rename(path, `C:\\${place()}`)
                        : kind === 5 ? fs.setReparse(path, next(2) === 0 ? null
                            : { tag: 0xa0000003, data: null, target: `C:\\${place()}` })
                            : fs.setCurrentDirectory(path);
            return 'done';
        });
        changed += done === 'done' ? 1 : 0;
        // In words never used: as many steps in place as no path had before.
        const steps = '.\\'.repeat(step + 1);
        const anew = [`C:\\${steps}${one}`, `${steps}${one}`];
        known.forEach((asks, k)=>{
            const answer = said(()=>fs.stat(asks));
            assert.deepEqual(answer, said(()=>fs.stat(anew[k])), `step ${step}, ${kind}: ${asks}`);
            found += answer?.path ? 1 : 0;
        });
    }
    assert.ok(found > 1000 && changed > 400, `${found} found, ${changed} changes`);
});

test('a name listed by itself is what the whole folder has of it', async()=>{
    const pageFile = await testPageFile({ budget: 8 << 20, segmentBytes: 1 << 20, disk: false });
    const fs = await filesystemModule.create({ pageFile }, await logHost());
    for (const name of ['readme', 'Readme.txt', 'save.1', 'gone.txt'])
    {
        fs.close(fs.open(`C:\\${name}`, { write: true, disposition: 'open-always' }));
    }
    fs.deleteFile('C:\\gone.txt');
    const all = fs.list('C:\\', '*');
    for (const pattern of ['README', 'readme.', 'readme.TXT', 'save.1', 'save', 'gone.txt', 'no',
        '*.txt', 'save.?', 'readme.*'])
    {
        assert.deepEqual(fs.list('C:\\', pattern),
            all.filter((/** @type {any} */ entry)=>matchName(pattern, entry.name)), pattern);
    }
    assert.equal(fs.list('C:\\', 'readme.').length, 1, 'a last dot is none');
});
