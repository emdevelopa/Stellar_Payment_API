/**
 * Middleware to sanitize metadata JSON payloads
 * Prevents XSS, NoSQL injection, and excessive nesting
 */

const MAX_NESTING_DEPTH = 4;
const MAX_STRING_LENGTH = 1000;
const MAX_KEY_LENGTH = 128;
const MAX_KEYS = 50;
const MAX_ARRAY_LENGTH = 100;
const MAX_PAYLOAD_BYTES = 65_536; // 64 KiB serialised

// Keys that rewrite an object's prototype chain when assigned (issue #1447).
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Patterns that indicate potential XSS or injection attacks
const DANGEROUS_PATTERNS = [
  /<script[^>]*>.*?<\/script>/gi,
  /javascript:/gi,
  /on\w+\s*=/gi, // event handlers like onclick=
  /\$where/gi, // MongoDB injection
  /\$ne/gi,
  /\$gt/gi,
  /\$lt/gi,
  /\$regex/gi,
];

const MAX_DLQ_ENTRIES = 100;
const metadataDeadLetterQueue = [];
let recoveryRunning = false;

function enqueueMetadataDeadLetter(metadata, error) {
  if (metadataDeadLetterQueue.length >= MAX_DLQ_ENTRIES) metadataDeadLetterQueue.shift();
  metadataDeadLetterQueue.push({ metadata, error: error instanceof Error ? error.message : String(error), attempts: 0, enqueuedAt: Date.now() });
}

export function getMetadataDeadLetterQueue() {
  return metadataDeadLetterQueue.map((entry) => ({ ...entry }));
}

export async function recoverMetadataDeadLetters({ limit = MAX_DLQ_ENTRIES } = {}) {
  if (recoveryRunning) return { recovered: 0, remaining: metadataDeadLetterQueue.length };
  recoveryRunning = true;
  let recovered = 0;
  try {
    for (let i = 0; i < Math.min(limit, metadataDeadLetterQueue.length); i++) {
      const entry = metadataDeadLetterQueue[0];
      entry.attempts += 1;
      try { validateMetadata(entry.metadata); metadataDeadLetterQueue.shift(); recovered += 1; }
      catch { metadataDeadLetterQueue.push(metadataDeadLetterQueue.shift()); }
    }
  } finally { recoveryRunning = false; }
  return { recovered, remaining: metadataDeadLetterQueue.length };
}

/**
 * Check nesting depth of an object
 */
function getDepth(obj, currentDepth = 0) {
  if (typeof obj !== 'object' || obj === null) {
    return currentDepth;
  }

  if (Array.isArray(obj)) {
    if (obj.length === 0) return currentDepth + 1;
    return Math.max(...obj.map(item => getDepth(item, currentDepth + 1)));
  }

  const keys = Object.keys(obj);
  if (keys.length === 0) return currentDepth + 1;

  return Math.max(...keys.map(key => getDepth(obj[key], currentDepth + 1)));
}

/**
 * Count total keys in nested object
 */
function countKeys(obj) {
  if (typeof obj !== 'object' || obj === null) {
    return 0;
  }

  let count = 0;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      count += countKeys(item);
    }
    return count;
  }

  const keys = Object.keys(obj);
  count += keys.length;

  for (const key of keys) {
    count += countKeys(obj[key]);
  }

  return count;
}

/**
 * Whether any own key anywhere in obj is a prototype-pollution key.
 */
function hasForbiddenKey(obj) {
  if (typeof obj !== 'object' || obj === null) {
    return false;
  }
  if (Array.isArray(obj)) {
    return obj.some(item => hasForbiddenKey(item));
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || hasForbiddenKey(obj[key])) {
      return true;
    }
  }
  return false;
}

/**
 * Validate every key in the object tree for length and allowed characters.
 * Returns the first offending key name, or null if all keys are clean.
 */
function findInvalidKey(obj) {
  if (typeof obj !== 'object' || obj === null) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const bad = findInvalidKey(item);
      if (bad !== null) return bad;
    }
    return null;
  }
  for (const key of Object.keys(obj)) {
    if (key.length > MAX_KEY_LENGTH) return key;
    if (!SAFE_KEY_PATTERN.test(key)) return key;
    const bad = findInvalidKey(obj[key]);
    if (bad !== null) return bad;
  }
  return null;
}

/**
 * Validate array lengths throughout the object tree.
 * Returns true if any array exceeds MAX_ARRAY_LENGTH.
 */
function hasOversizedArray(obj) {
  if (typeof obj !== 'object' || obj === null) return false;
  if (Array.isArray(obj)) {
    if (obj.length > MAX_ARRAY_LENGTH) return true;
    return obj.some(item => hasOversizedArray(item));
  }
  return Object.values(obj).some(v => hasOversizedArray(v));
}

/**
 * Reject scalar leaf values that are not string, number, boolean, or null.
 * Symbols, functions, and BigInts must never reach the database.
 */
function hasDisallowedType(obj) {
  if (obj === null) return false;
  const t = typeof obj;
  if (t === 'boolean' || t === 'number') {
    // Reject NaN and ±Infinity — they cannot round-trip through JSON.
    if (t === 'number' && !Number.isFinite(obj)) return true;
    return false;
  }
  if (t === 'string') return false;
  if (t === 'object') {
    if (Array.isArray(obj)) return obj.some(item => hasDisallowedType(item));
    return Object.values(obj).some(v => hasDisallowedType(v));
  }
  // bigint, symbol, function, undefined
  return true;
}

/**
 * Sanitize string values to remove dangerous patterns
 */
function sanitizeString(str) {
  if (typeof str !== 'string') return str;

  // Truncate overly long strings
  if (str.length > MAX_STRING_LENGTH) {
    str = str.substring(0, MAX_STRING_LENGTH);
  }

  // Remove dangerous patterns
  let sanitized = str;
  for (const pattern of DANGEROUS_PATTERNS) {
    sanitized = sanitized.replace(pattern, '');
  }

  // HTML encode special characters
  sanitized = sanitized
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');

  return sanitized;
}

/**
 * Recursively sanitize object
 */
function sanitizeObject(obj) {
  if (typeof obj !== 'object' || obj === null) {
    return typeof obj === 'string' ? sanitizeString(obj) : obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeObject(item));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    // Never assign prototype-pollution keys: `sanitized.__proto__ = x`
    // would replace the object's prototype instead of adding a key.
    if (FORBIDDEN_KEYS.has(key)) continue;
    // Sanitize key names too
    const cleanKey = sanitizeString(key);
    sanitized[cleanKey] = sanitizeObject(value);
  }

  return sanitized;
}

/**
 * Validate and sanitize metadata
 */
export function validateMetadata(metadata) {
  // Allow null/undefined
  if (metadata === null || metadata === undefined) {
    return { valid: true, sanitized: null };
  }

  // Must be an object or array
  if (typeof metadata !== 'object') {
    return {
      valid: false,
      error: 'Metadata must be a JSON object or array'
    };
  }

  // Reject disallowed leaf types (functions, symbols, BigInt, NaN, Infinity)
  if (hasDisallowedType(metadata)) {
    return {
      valid: false,
      error: 'Metadata contains a value of a disallowed type (function, symbol, BigInt, NaN, or Infinity)'
    };
  }

  // Enforce serialised payload size before any expensive traversal
  const serialized = JSON.stringify(metadata);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
    return {
      valid: false,
      error: `Metadata payload exceeds the maximum serialised size of ${MAX_PAYLOAD_BYTES} bytes`
    };
  }

  // Check nesting depth
  const depth = getDepth(metadata);
  if (depth > MAX_NESTING_DEPTH) {
    return {
      valid: false,
      error: `Metadata nesting depth exceeds maximum of ${MAX_NESTING_DEPTH} levels`
    };
  }

  // Check total keys
  const keyCount = countKeys(metadata);
  if (keyCount > MAX_KEYS) {
    return {
      valid: false,
      error: `Metadata contains too many keys (max: ${MAX_KEYS})`
    };
  }

  // Check array lengths
  if (hasOversizedArray(metadata)) {
    return {
      valid: false,
      error: `Metadata contains an array that exceeds the maximum length of ${MAX_ARRAY_LENGTH}`
    };
  }

  if (hasForbiddenKey(metadata)) {
    return {
      valid: false,
      error: 'Metadata contains a forbidden key (__proto__, constructor or prototype)'
    };
  }

  // Validate key names (length + charset)
  const badKey = findInvalidKey(metadata);
  if (badKey !== null) {
    return {
      valid: false,
      error: `Metadata contains an invalid key: key length must not exceed ${MAX_KEY_LENGTH} and must only contain printable characters`
    };
  }

  // Sanitize the metadata
  const sanitized = sanitizeObject(metadata);

  return { valid: true, sanitized };
}

/**
 * Express middleware for sanitizing metadata in request body
 */
export function sanitizeMetadataMiddleware(req, res, next) {
  if (!req.body || req.body.metadata === undefined) {
    return next();
  }

  let result;
  try { result = validateMetadata(req.body.metadata); }
  catch (error) {
    enqueueMetadataDeadLetter(req.body.metadata, error);
    return res.status(400).json({ error: 'Metadata could not be sanitized' });
  }

  if (!result.valid) {
    return res.status(400).json({ error: result.error });
  }

  // Replace with sanitized version
  req.body.metadata = result.sanitized;
  next();
}
