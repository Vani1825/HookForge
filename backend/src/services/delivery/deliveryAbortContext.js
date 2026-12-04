/**
 * Per-delivery AsyncLocalStorage context propagating worker shutdown AbortSignal
 * into attempt execution and outbound HTTP requests without altering caller signatures.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const abortSignalStorage = new AsyncLocalStorage();

/**
 * Run an asynchronous delivery attempt under an optional AbortSignal.
 *
 * @param {AbortSignal|null|undefined} signal
 * @param {Function} fn
 */
export function runWithDeliveryAbortSignal(signal, fn) {
  if (!signal) {
    return fn();
  }
  return abortSignalStorage.run(signal, fn);
}

/**
 * Retrieve the currently active delivery shutdown AbortSignal, if any.
 *
 * @returns {AbortSignal|null}
 */
export function getActiveDeliveryAbortSignal() {
  return abortSignalStorage.getStore() || null;
}

export default {
  runWithDeliveryAbortSignal,
  getActiveDeliveryAbortSignal,
};
