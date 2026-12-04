/**
 * Lightweight transaction lifecycle hook registry.
 * Kept isolated from config/database.js so unit tests mocking database.js
 * do not break callers registering commit/rollback compensation hooks.
 */

const activeManagedTxClients = new WeakSet();
const txLifecycleHooks = new WeakMap();

export function markManagedTransactionClient(client) {
  if (client && typeof client === 'object') {
    activeManagedTxClients.add(client);
  }
}

export function unmarkManagedTransactionClient(client) {
  if (client && typeof client === 'object') {
    activeManagedTxClients.delete(client);
    txLifecycleHooks.delete(client);
  }
}

export function isManagedTransactionClient(client) {
  return Boolean(client && typeof client === 'object' && activeManagedTxClients.has(client));
}

export function registerTransactionHooks(client, { onCommit, onRollback } = {}) {
  if (!isManagedTransactionClient(client)) {
    return false;
  }
  let hooks = txLifecycleHooks.get(client);
  if (!hooks) {
    hooks = { onCommit: [], onRollback: [] };
    txLifecycleHooks.set(client, hooks);
  }
  if (typeof onCommit === 'function') {
    hooks.onCommit.push(onCommit);
  }
  if (typeof onRollback === 'function') {
    hooks.onRollback.push(onRollback);
  }
  return true;
}

export async function runTransactionHooks(client, phase, onError = null) {
  const hooks = client && typeof client === 'object' ? txLifecycleHooks.get(client) : null;
  if (!hooks) return;
  txLifecycleHooks.delete(client);
  const fns = phase === 'commit' ? hooks.onCommit : hooks.onRollback;
  for (const fn of fns) {
    try {
      await fn();
    } catch (err) {
      if (typeof onError === 'function') {
        onError(err, phase);
      }
    }
  }
}
