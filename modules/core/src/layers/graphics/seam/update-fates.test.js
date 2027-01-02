/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateFates } from './update-fates.js';

test('each texture sent is counted once, by what came first after it', ()=>{
    const updates = createUpdateFates();
    const [one, other, third] = [{}, {}, {}];
    updates.sent(one, true);
    updates.sent(other, true);
    updates.letGo(one);
    updates.letGo(one);
    updates.sent(other, false);
    updates.sent(third, true);
    updates.locked(third);
    updates.played();
    updates.letGo(other);
    updates.played();
    updates.sent(one, true);
    const fates = updates.fates();
    assert.deepEqual(fates, { plain: 4, other: 1, played: 1, letGo: 1, locked: 1, again: 1,
        waiting: 1 });
    const { plain, other: rest, waiting, played, letGo, locked, again } = fates;
    assert.equal(played + letGo + locked + again + waiting, plain + rest);
});
