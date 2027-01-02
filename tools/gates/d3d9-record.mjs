/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';

/** A call as the ring has it: its slot, its length in bytes and its arguments.
 * @param {string} name @param {number[]} args */
export const record = (name, ...args)=>[commandSlot(name), (args.length + 2) * 4, ...args];
