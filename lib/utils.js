'use strict';

const report = async (promise, emitter) => {
  try {
    await promise;
  } catch (error) {
    if (emitter.listenerCount('error') > 0) emitter.emit('error', error);
  }
};

module.exports = { report };
