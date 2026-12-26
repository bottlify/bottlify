/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** region-limits - how much one region takes in, whoever forms it. */

/** The blocks of a region, at most, unless forming says otherwise (the runtime's
 * `maxRegionBlocks`). */
export const REGION_BLOCKS = 128;
export const REGION_BYTES = 8192;

/** The callee a direct call is formed into its caller with, at most: a leaf,
 * or one with direct calls of its own (formed one level deep; the runtime's
 * `leafBytes`). */
export const LEAF_BLOCKS = 16;
export const LEAF_BYTES = 512;

/** Levels of callees formed in that may keep direct calls of their own (the
 * runtime's `formDepth`). */
export const FORM_DEPTH = 1;

/** How far a callee's conditional branch may reach and still be followed (`coldBranch`;
 * the runtime's `coldReach`). */
export const COLD_REACH = 4096;
