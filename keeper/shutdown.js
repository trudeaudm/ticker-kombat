// Graceful shutdown for the keepers (server.js handles SIGTERM).
//
// Render stops the old instance before the new one starts (a service with a persistent disk can't overlap two
// instances), so two keepers never run at once. What a stop can still cut short is a keeper pass in the middle of
// sending a transaction and writing what it did to the disk. On SIGTERM every keeper loop stops starting new
// passes, and server.js waits (up to Render's 30s grace) for the passes already running to finish before exiting.
let stopping = false, running = 0;

module.exports = {
  /** True once a shutdown has begun: keeper loops start no new pass. */
  get stopping() { return stopping; },
  /** How many keeper passes are running right now. */
  get running() { return running; },
  /** A keeper pass starts (+1) or ends (-1). */
  hold(n) { running = Math.max(0, running + n); },
  stop() { stopping = true; },
  /** Resolves once no pass is running, or after ms. */
  idle(ms) {
    const until = Date.now() + ms;
    return new Promise((done) => {
      const check = () => (running === 0 || Date.now() >= until ? done(running === 0) : setTimeout(check, 200));
      check();
    });
  },
};
