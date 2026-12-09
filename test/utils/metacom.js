'use strict';

const timers = require('node:timers/promises');

const tick = () => timers.setImmediate();

// Not the one of Metautil: tests mock setTimeout while they wait here
const until = async (check, limit = 5000) => {
  const deadline = performance.now() + limit;
  while (!check()) {
    if (performance.now() > deadline) {
      throw new Error('Condition is not reached');
    }
    await tick();
  }
};

module.exports = { tick, until };
