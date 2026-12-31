/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFileReads } from './file-reads.js';

test('which reads a window would have answered: those within it, till it is left or written', ()=>{
    const reads = createFileReads({ onStack: to=>to < 0x1000 });
    assert.deepEqual(reads.diagnostics(), {});
    const file = { path: 'C:\\a.pak', node: { key: 'c:a.pak' }, terms: { shareWrite: false } };
    const again = { path: 'C:\\a.pak', node: file.node };
    /** @param {any} of @param {number} at @param {number} asked @param {boolean} [placed] */
    const read = (of, at, asked, placed = false)=>reads.read(
        of, at, asked, of === file ? 0x800 : 0x20000,
        2, placed, asked);
    read(file, 0, 4); // fills each
    read(file, 4, 4); // in each
    read(file, 4090, 10); // past 4 KB, in the others
    read(file, 0, 4); // before 4 KB's, in the others
    read(file, 65530, 6); // the last of 64 KB: in it alone
    read(file, 65530, 7); // past 64 KB; in the two filled by the one before
    read(again, 0, 4); // an open of its own: fills each
    read(again, 0, 5000); // more than 4 KB holds, in the others
    read(again, 0, 4, true); // placed: none is asked
    reads.wrote(file.node);
    read(again, 0, 4); // written since: fills each
    const { guest, protection, ...said } = reads.diagnostics();
    assert.match(guest, /^with 16 KB the guest answers 5 of 10, /);
    assert.match(protection, /^VirtualProtect 0, VirtualFree 0 in \d+ s$/);
    assert.deepEqual(said, {
        sizes: 'to 4 B 6 in 12 ms; to 16 B 3 in 6 ms; to 16 KB 1 in 2 ms',
        windows: '4 KB answers 2 of 10, 4 ms, filled 6 times; 16 KB answers 5 of 10, 10 ms,'
            + ' filled 4 times; 64 KB answers 5 of 10, 10 ms, filled 4 times',
        calls: '1 go on where the last ended; 1 by an OVERLAPPED; 0 waited for their bytes',
        opens: 'read alone 6, 4 answered by 16 KB; read, writers let in 4, 1 answered by 16 KB',
        buffers: "6 on the caller's stack; 8 within 64 KB of the last of the same open",
        turns: 'the same 8; one of 4 0; one of 8 0; one of 16 0; one of 32 0; further back 2',
        files: 'C:\\a.pak 10 of 505 B',
    });
});

test('how far back the read before of the same open was, among those that take turns', ()=>{
    const reads = createFileReads({ onStack: ()=>false });
    const files = Array.from({ length: 40 }, (_, k)=>({ path: `C:\\${k}`, node: { key: `c:${k}` },
        write: k === 0, overlapped: k === 1 }));
    /** @param {number} k */
    const read = k=>reads.read(files[k], 0, 4, 0x20000, 0, false, 4);
    for (const k of files.keys())
    {
        read(k);
    }
    // The last, then what one, five, ten and thirty others were read since; the first's record is
    // another's by now, its window with it.
    [39, 38, 34, 29, 9, 0].forEach(read);
    const { turns, opens } = reads.diagnostics();
    assert.equal(turns,
        'the same 1; one of 4 1; one of 8 1; one of 16 1; one of 32 1; further back 41');
    assert.match(opens, /written too 2, 0 answered by 16 KB; overlapped 1, 0 answered by 16 KB$/);
});

test('what sends a read to the host, the first that holds, and which buffers were looked at', ()=>{
    const reads = createFileReads({ onStack: ()=>false });
    const node = { key: 'c:a' };
    const alone = { path: 'C:\\A', node };
    /** @param {any} file @param {number} at
     * @param {{ to?: number, placed?: boolean, got?: number }} [how] */
    const read = (file, at, { to = 0x20000, placed = false, got = 4 } = {})=>
        reads.read(file, at, 4, to, 0, placed, got);
    read(alone, 0); // outside: the first
    read(alone, 4); // answered, its buffer looked at by the one before
    read(alone, 8, { to: 0x50000 }); // answered, into another place
    reads.reprotected('protect');
    read(alone, 12, { to: 0x50000 }); // answered, to be looked at again
    read(alone, 16, { to: 0x50000, got: 2 }); // past the end
    read(alone, 20, { to: 0x50000, got: -1 }); // answered, however the host came by it
    read(alone, 24, { placed: true }); // how it is open
    read({ ...alone, mode: 8 }, 0); // how it is open
    read({ ...alone, write: true }, 0); // how it is open
    reads.writer({ key: 'c:a' }, 1);
    reads.writer(node, 1);
    reads.writer(node, -1);
    read(alone, 24); // a writer, still
    reads.writer(node, -1);
    read(alone, 28, { to: 0x50000 }); // answered
    assert.equal(reads.diagnostics().guest, 'with 16 KB the guest answers 5 of 11, 2 of them into a'
        + ' buffer looked at before; to the host: how it is open 3, a writer 1, past the end 1,'
        + ' outside the window 1');
});
