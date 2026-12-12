/**
 * lib/local-inference/registry.js: the process-wide handle of the instance runtime.
 *
 * The embedding provider is created deep inside the engine and cannot receive the runtime as an
 * argument; it asks `current()` at call time. One slot per process, kept on globalThis under a
 * Symbol.for key so a plugin reload that loads this module twice still sees the same handle.
 */

const KEY = Symbol.for("plur1bus.openclaw.localInferenceRuntime");

/**
 * Publish the runtime of this process.
 * @param {object|null} runtime Runtime from createInstanceRuntime; null clears the handle.
 * @returns {void}
 */
export function setCurrent(runtime) {
  if (runtime === null || runtime === undefined) delete globalThis[KEY];
  else globalThis[KEY] = runtime;
}

/** @returns {object|null} The published runtime, or null. */
export function current() {
  return globalThis[KEY] ?? null;
}

/**
 * Clear the handle only if it still is `runtime` (a newer runtime stays published).
 * @param {object} runtime The runtime that is going away.
 * @returns {boolean} True when the handle was cleared.
 */
export function clear(runtime) {
  if (globalThis[KEY] !== runtime) return false;
  delete globalThis[KEY];
  return true;
}
