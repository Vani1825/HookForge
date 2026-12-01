/**
 * HmacSha256Signer - HMAC-SHA256 webhook signature implementation.
 * Generates and verifies X-Webhook-Signature headers.
 *
 * Format:
 *   Single secret:  t=<unix>,v1=hex(HMAC_SHA256(secret, "<t>.<body>"))
 *   During rotation: t=<unix>,v1=<hex_primary>,v1=<hex_previous>
 */

import crypto from 'crypto';

const DEFAULT_TOLERANCE_SECONDS = 300; // 5 minutes replay protection window

/**
 * Compute raw hex HMAC-SHA256 signature for a payload and timestamp.
 * @param {string} secret
 * @param {string} body
 * @param {number} timestamp
 * @returns {string} Hex digest
 */
function computeSignatureHex(secret, body, timestamp) {
  const signedPayload = `${timestamp}.${body}`;
  return crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
}

/**
 * Sign a webhook payload with a single secret.
 * @param {string} secret - HMAC signing secret
 * @param {string} body - Raw payload body
 * @param {number} timestamp - Unix timestamp in seconds
 * @returns {string} Signature header value
 */
export function sign(secret, body, timestamp) {
  const signature = computeSignatureHex(secret, body, timestamp);
  return `t=${timestamp},v1=${signature}`;
}

/**
 * Sign a webhook payload with a primary secret and optional active previous secret (rotation grace period).
 * Produces `t=<ts>,v1=<primarySig>` or `t=<ts>,v1=<primarySig>,v1=<prevSig>`.
 *
 * @param {string} primarySecret - Current active signing secret
 * @param {string} body - Raw payload body
 * @param {number} timestamp - Unix timestamp in seconds
 * @param {string|null} [previousSecret=null] - Previous signing secret within grace period
 * @returns {string} Signature header value
 */
export function signWithRotation(primarySecret, body, timestamp, previousSecret = null) {
  const primarySig = computeSignatureHex(primarySecret, body, timestamp);
  if (previousSecret && typeof previousSecret === 'string' && previousSecret !== primarySecret) {
    const prevSig = computeSignatureHex(previousSecret, body, timestamp);
    return `t=${timestamp},v1=${primarySig},v1=${prevSig}`;
  }
  return `t=${timestamp},v1=${primarySig}`;
}

/**
 * Timing-safe verification of an X-Webhook-Signature header against one or more secrets.
 *
 * @param {string|string[]} secretOrSecrets - Secret or array of valid secrets (e.g. [current, previous])
 * @param {string} body - Raw payload body
 * @param {string} signatureHeader - X-Webhook-Signature header value
 * @param {Object} [options]
 * @param {number} [options.toleranceSeconds=300] - Max allowed age skew in seconds
 * @param {number} [options.nowSeconds] - Current unix timestamp override for testing
 * @param {boolean} [options.ignoreTimestamp=false] - Skip timestamp skew check if true
 * @returns {{ valid: boolean, timestamp?: number, matchedSecretIndex?: number, reason?: string }}
 */
export function verify(secretOrSecrets, body, signatureHeader, options = {}) {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { valid: false, reason: 'Missing or invalid signature header' };
  }

  const secrets = (Array.isArray(secretOrSecrets) ? secretOrSecrets : [secretOrSecrets]).filter(
    (s) => typeof s === 'string' && s.length > 0
  );
  if (secrets.length === 0) {
    return { valid: false, reason: 'No signing secrets provided' };
  }

  const parts = signatureHeader
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  let timestamp = null;
  const v1Signatures = [];

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (!/^\d+$/.test(val)) {
        return { valid: false, reason: 'Invalid timestamp format in signature header' };
      }
      timestamp = Number(val);
    } else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(val)) {
      v1Signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isSafeInteger(timestamp)) {
    return { valid: false, reason: 'Missing timestamp in signature header' };
  }

  if (v1Signatures.length === 0) {
    return { valid: false, reason: 'No v1 signature found in signature header' };
  }

  if (!options.ignoreTimestamp) {
    const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestamp) > tolerance) {
      return { valid: false, timestamp, reason: 'Signature timestamp outside tolerance window' };
    }
  }

  for (let i = 0; i < secrets.length; i++) {
    const expectedHex = computeSignatureHex(secrets[i], body ?? '', timestamp);
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    for (const candidateHex of v1Signatures) {
      const candidateBuf = Buffer.from(candidateHex, 'hex');
      if (
        candidateBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(candidateBuf, expectedBuf)
      ) {
        return { valid: true, timestamp, matchedSecretIndex: i };
      }
    }
  }

  return { valid: false, timestamp, reason: 'Signature mismatch' };
}

export default {
  sign,
  signWithRotation,
  verify,
};
