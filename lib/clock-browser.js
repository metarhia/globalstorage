'use strict';

// A page has no clock of its own that goes on in a suspend: after one
// the wall clock may seem to jump and the periods wait for a confirm
const systemElapsed = () => performance.now();

module.exports = { systemElapsed };
