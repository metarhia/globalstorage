'use strict';

const os = require('node:os');

// The time since the system started in ms, for the check of clock jumps.
// It goes on in a suspend, where the monotonic clock of `performance.now()`
// stands still on Linux: a wall clock that moved on in a sleep is not
// taken for a jump
const systemElapsed = () => os.uptime() * 1000;

module.exports = { systemElapsed };
