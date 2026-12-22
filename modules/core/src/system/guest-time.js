/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The most of the host's time the guest's clock is credited with at once, and so the most
 * its time-stamp counter goes on by itself between two credits. More is a stall, not the
 * program's time: generous next to a turn, a few milliseconds and tens of them while its
 * code is translated, and short next to what a person would notice as the page hanging.
 */
export const CLOCK_CREDIT_CAP_MS = 250;
