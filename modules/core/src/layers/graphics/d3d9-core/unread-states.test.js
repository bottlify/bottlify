/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { D3DRENDERSTATE } from '../d3d7/constants.js';
import { D3DRS as D3DRS8 } from '../d3d8/constants.js';
import { D3DRS as D3DRS9 } from '../d3d9/constants.js';
import { device } from '../d3d8/drawn-by-core.fixture.js';
import { D3DFMT, D3D_OK } from '../d3d8/constants.js';
import { UNREAD_STATES } from '../../../../scripts/d3d9-unread-states.mjs';

const CORE = new URL('./', import.meta.url);
const rust = readdirSync(CORE).filter(name=>name.endsWith('.rs'))
    .map(name=>readFileSync(new URL(name, CORE), 'utf8')).join('\n').replaceAll(/\/\/.*/g, '');
/** The states the core reads by a run of numbers, or by its number alone. */
const runs = [...rust.matchAll(/render\[(\d+)(?:\.\.(\d+))?\]/g)]
    .map(([, from, to])=>[Number(from), Number(to ?? Number(from) + 1)]);
const written = [...rust.matchAll(/render\[(\d+)\] = /g)].map(one=>Number(one[1]));
/** @param {string} name @param {number} state */
const isRead = (name, state)=>new RegExp(`\\b${name}\\b`).test(rust)
    || runs.some(([from, to])=>state >= from && state < to);

test('a render state is read by the core or listed with why it is not, and not both', ()=>{
    const listed = new Map(UNREAD_STATES.map(one=>[one.state, one]));
    assert.equal(listed.size, UNREAD_STATES.length, 'each once');
    const states = new Map([D3DRENDERSTATE, D3DRS8, D3DRS9].flatMap(table=>
        Object.entries(table).map(([name, state])=>[state, name])));
    const neither = [], both = [];
    for (const [state, name] of states)
    {
        const read = isRead(name, state);
        if (!read && !listed.has(state))
        {
            neither.push(`${name} ${state}`);
        }
        if (read && listed.has(state) && !written.includes(state))
        {
            both.push(`${name} ${state}`);
        }
    }
    assert.deepEqual({ neither, both }, { neither: [], both: [] });
    assert.deepEqual(UNREAD_STATES.filter(one=>!states.has(one.state) || !one.why), []);
});

test('a state no draw reads is said once, and not at the value it has anyway', async()=>{
    /** @type {string[]} */
    const said = [];
    const { device: d3d } = device(D3DFMT.X8R8G8B8, (_api, detail)=>said.push(detail));
    for (const [state, value] of [[D3DRS8.WRAP0, 0], [D3DRS8.LASTPIXEL, 1], [D3DRS8.WRAP0, 1],
        [D3DRS8.WRAP0, 0], [D3DRS8.WRAP0, 3], [D3DRS8.LASTPIXEL, 0]])
    {
        assert.equal(d3d.SetRenderState(state, value), D3D_OK);
    }
    // One in a submit.
    for (let frame = 0; frame < 3; frame++)
    {
        d3d.Clear(0, null, 1, frame, 1, 0);
        d3d.Present();
        await d3d.idle();
    }
    assert.deepEqual(said.map(one=>/^D3DRS_\w+/.exec(one)?.[0]), ['D3DRS_WRAP0', 'D3DRS_LASTPIXEL']);
});
