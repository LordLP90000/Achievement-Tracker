import sodium, { type SecureBuffer } from 'sodium-native';
import { DecryptionError, keyWrapAssociatedData, open, seal } from './aead.ts';
import { constantTimeEqual } from './compare.ts';
import type { Kek } from './kek-source.ts';

/** Per-user data keys (DEKs) wrapped by the KEK (ADR-0006, ADR-0013). */

const DATA_KEY_BYTES = 32;
/** `0x01 ‖ nonce(24) ‖ encrypted key(32) ‖ tag(16)`. */
const WRAPPED_BYTES = 1 + 24 + DATA_KEY_BYTES + 16;

export interface WrappedKey {
  readonly blob: Buffer;
  readonly kekId: string;
  readonly kekVersion: number;
}

export interface KeyWrapper {
  wrap(dataKey: Uint8Array, userId: string): WrappedKey;
  /** The data key in guarded memory; throws `DecryptionError` for another user or a damaged blob. */
  unwrap(wrapped: WrappedKey, userId: string): SecureBuffer;
}

/** The data key was wrapped by another KEK item than the one this process holds (rotation: `rewrap-data-keys`). */
export class UnknownKekError extends Error {
  override readonly name = 'UnknownKekError';

  constructor() {
    super('data key was wrapped by an unknown KEK');
  }
}

/** Which step of the self-test failed. Only this code is kept: it is all the log is allowed to see. */
export type KekSelfTestFailure = 'wrap_failed' | 'unwrap_failed' | 'mismatch';

/** The process holds a KEK it cannot work with, so it does not start (R-ENC-05). */
export class KekSelfTestError extends Error {
  override readonly name = 'KekSelfTestError';
  readonly code: KekSelfTestFailure;

  constructor(code: KekSelfTestFailure) {
    super(`KEK self-test failed (${code})`);
    this.code = code;
  }
}

/** Never an account: the wrapped key of the self-test is thrown away, only its associated data needs a user. */
const SELF_TEST_USER_ID = '00000000-0000-4000-8000-000000000000';

export function generateDataKey(): SecureBuffer {
  const dataKey = sodium.sodium_malloc(DATA_KEY_BYTES);
  sodium.randombytes_buf(dataKey);
  return dataKey;
}

/** XChaCha20-Poly1305 in-process with the KEK; associated data `questline|v1|dek|<user_id>`. */
export function localKeyWrapper(kek: Kek): KeyWrapper {
  return {
    wrap(dataKey, userId) {
      if (dataKey.length !== DATA_KEY_BYTES) throw new RangeError('a data key must be 32 bytes');
      return { blob: seal(kek.key, dataKey, keyWrapAssociatedData(userId)), kekId: kek.id, kekVersion: kek.version };
    },
    unwrap(wrapped, userId) {
      // Only the item decides: its version rises with every edit of the item and is kept for information (Q-56).
      if (wrapped.kekId !== kek.id) throw new UnknownKekError();
      if (wrapped.blob.length !== WRAPPED_BYTES) throw new DecryptionError();
      const dataKey = sodium.sodium_malloc(DATA_KEY_BYTES);
      open(kek.key, wrapped.blob, keyWrapAssociatedData(userId), dataKey);
      return dataKey;
    },
  };
}

function attempt<T>(step: () => T, failure: KekSelfTestFailure): T {
  try {
    return step();
  } catch {
    // The cause stays here: it may describe the key.
    throw new KekSelfTestError(failure);
  }
}

/**
 * Run once at startup, before the process serves or works: wraps a fresh data key, opens it again and compares.
 * It shows that this process can use the key it was given. Whether that key is the one the stored data keys were
 * wrapped with, only a stored key can tell: the first request that needs one, or `rewrap-data-keys`.
 */
export function selfTestKeyWrapper(wrapper: KeyWrapper): void {
  const dataKey = generateDataKey();
  let opened: SecureBuffer | undefined;
  try {
    const wrapped = attempt(() => wrapper.wrap(dataKey, SELF_TEST_USER_ID), 'wrap_failed');
    opened = attempt(() => wrapper.unwrap(wrapped, SELF_TEST_USER_ID), 'unwrap_failed');
    if (!constantTimeEqual(opened, dataKey)) throw new KekSelfTestError('mismatch');
  } finally {
    sodium.sodium_memzero(dataKey);
    if (opened !== undefined) sodium.sodium_memzero(opened);
  }
}
