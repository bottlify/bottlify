/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';

/**
 * Keep the old page pinned until the second frame has to use another one.
 * @param {ReturnType<typeof import('./internal/cork-host.js').createCorkHost>} cpu
 * @param {number} second
 */
export function backDisjoint(cpu, second){
    const size = 0x10000;
    assert.ok(cpu.back(second - size, second + size));
    const next = cpu.placed(second - size) + size;
    if (cpu.placed(second) === next)
    {
        const frames = cpu.frames();
        assert.equal(frames.pin(second, size), 'ok');
        const epoch = frames.epoch();
        assert.equal(frames.detach(second, size, second + 0x1000000), 'ok');
        assert.equal(frames.pin(second, size), 'ok');
        assert.ok(frames.release(second, size));
        assert.ok(frames.release(second, size, epoch));
    }
    assert.notEqual(cpu.placed(second), next, 'apart');
}
