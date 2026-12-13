/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { opensBare } from './check-run-links.mjs';

test('a side of a link opened by Cellar alone is found; one through linkSide, or none, is not',
    ()=>{
        assert.equal(opensBare('const link = openLink(end, handlers);'), true);
        assert.equal(opensBare('joined({ handlers, calls })'), true);
        assert.equal(opensBare('await run.attach(worker, { link: SHAPE, handlers })'), true);
        assert.equal(opensBare(`const side = linkSide({ handlers, lost });
            const link = side.open(openLink(end, side.handlers));`), false);
        assert.equal(opensBare('app.input.attach(viewport, { listen: false });'), false);
        assert.equal(opensBare('const x = 1;'), false);
    });
