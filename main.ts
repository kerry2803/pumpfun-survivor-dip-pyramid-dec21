// Pump.fun 6H Paper Sprint entry: survivor dip-pyramid (see strategy.ts).
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored in vendor/.
// Paper money only, deterministic, no network, no clock, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createStrategy(DEFAULT_PARAMS);

// Read-back guard: refuse to start on a silently broken parameter set (a zero or
// inverted band would trade nothing, or everything, for the whole window).
if (!(DEFAULT_PARAMS.sMinRq > 0 && DEFAULT_PARAMS.sDdMin < DEFAULT_PARAMS.sDdMax
  && DEFAULT_PARAMS.sTranche > 0 && DEFAULT_PARAMS.sMaxPos >= DEFAULT_PARAMS.sTranche
  && DEFAULT_PARAMS.probeTarget >= 20)) {
  throw new Error('strategy parameters failed the read-back guard');
}

await runBot({ onBatch });
