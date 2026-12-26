/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory for a test's OpenGL contexts (`GlContextOptions.run`), where
 * their matrices are placed. Tests only.
 */

import { createMemory } from '@bottlify/cellar';
import { spanRooms } from '../internal/span-rooms.js';
import { BUFFER_PAGES } from './objects.js';

// A root takes a step of spans for its buffer objects, and a test closes few of its roots.
export const glRun = await createMemory({ memory: { hot: 64 << 20 } });

/** The spans buffer objects' stores of `run` lie in: those there now (`held`), all placed. */
export const storesIn = (/** @type {any} */ run = glRun)=>spanRooms(run, BUFFER_PAGES).figures();
