import { randomBytes, randomUUID } from 'node:crypto';
import sodium from 'sodium-native';
import { describe, expect, it } from 'vitest';
import { DecryptionError } from './aead.ts';
import { envKekSource } from './kek-source.ts';
import {
  generateDataKey,
  KekSelfTestError,
  localKeyWrapper,
  selfTestKeyWrapper,
  UnknownKekError,
  type KeyWrapper,
} from './key-wrapper.ts';

const newKek = () => envKekSource(randomBytes(32))();

describe('generateDataKey (ADR-0006)', () => {
  it('creates a fresh 32-byte data key in guarded memory', () => {
    const first = generateDataKey();
    const second = generateDataKey();

    expect(first).toHaveLength(32);
    expect(first.secure).toBe(true);
    expect(Buffer.from(first)).not.toEqual(Buffer.from(second));
  });
});

describe('localKeyWrapper (ADR-0006, ADR-0013) [R-ENC-01]', () => {
  it('wraps a data key for its user and unwraps it into guarded memory', async () => {
    const wrapper = localKeyWrapper(await newKek());
    const userId = randomUUID();
    const dek = generateDataKey();

    const wrapped = wrapper.wrap(dek, userId);
    const unwrapped = wrapper.unwrap(wrapped, userId);

    expect(wrapped.blob.includes(Buffer.from(dek))).toBe(false);
    expect(wrapped).toMatchObject({ kekId: 'local', kekVersion: 1 });
    expect(Buffer.from(unwrapped)).toEqual(Buffer.from(dek));
    expect(unwrapped.secure).toBe(true);
  });

  it('cannot unwrap a data key for another user', async () => {
    const wrapper = localKeyWrapper(await newKek());
    const wrapped = wrapper.wrap(generateDataKey(), randomUUID());

    expect(() => wrapper.unwrap(wrapped, randomUUID())).toThrow(DecryptionError);
  });

  it('cannot unwrap with another KEK of the same name, e.g. after the KEK was replaced', async () => {
    const userId = randomUUID();
    const wrapped = localKeyWrapper(await newKek()).wrap(generateDataKey(), userId);
    const replaced = localKeyWrapper(await newKek());

    expect(() => replaced.unwrap(wrapped, userId)).toThrow(DecryptionError);
  });

  it('refuses a data key wrapped by another KEK item before trying to decrypt', async () => {
    const wrapper = localKeyWrapper(await newKek());
    const userId = randomUUID();
    const wrapped = { ...wrapper.wrap(generateDataKey(), userId), kekId: 'onepassword:other' };

    expect(() => wrapper.unwrap(wrapped, userId)).toThrow(UnknownKekError);
    expect(new UnknownKekError().name).toBe('UnknownKekError');
    expect(new UnknownKekError().message).toBe('data key was wrapped by an unknown KEK');
  });

  it('opens a data key after its KEK item got a new version: an edit of the item changes nothing (ADR-0020, Q-56)', async () => {
    const kek = await newKek();
    const userId = randomUUID();
    const dek = generateDataKey();
    const wrapped = localKeyWrapper(kek).wrap(dek, userId);
    const edited = localKeyWrapper({ ...kek, version: kek.version + 1 });

    expect(Buffer.from(edited.unwrap(wrapped, userId))).toEqual(Buffer.from(dek));
    expect(edited.wrap(dek, userId)).toMatchObject({ kekId: 'local', kekVersion: 2 });
  });

  it('treats a damaged wrapped key of any length as a decryption failure', async () => {
    const wrapper = localKeyWrapper(await newKek());
    const userId = randomUUID();
    const wrapped = wrapper.wrap(generateDataKey(), userId);

    for (const blob of [wrapped.blob.subarray(0, 72), Buffer.concat([wrapped.blob, Buffer.alloc(1)])]) {
      expect(() => wrapper.unwrap({ ...wrapped, blob }, userId)).toThrow(DecryptionError);
    }
  });

  it('refuses to wrap anything but a 32-byte key', async () => {
    const wrapper = localKeyWrapper(await newKek());

    expect(() => wrapper.wrap(randomBytes(16), randomUUID())).toThrow(new RangeError('a data key must be 32 bytes'));
  });
});

describe('selfTestKeyWrapper (ADR-0013) [R-ENC-05]', () => {
  const failure = (wrapper: KeyWrapper): unknown => {
    try {
      selfTestKeyWrapper(wrapper);
    } catch (error) {
      return error;
    }
    return undefined;
  };
  const allZero = (buffer: Uint8Array): boolean => buffer.every((byte) => byte === 0);

  it('passes with a KEK that wraps a data key and opens it again', async () => {
    expect(failure(localKeyWrapper(await newKek()))).toBeUndefined();
  });

  it('fails with a KEK that cannot wrap a data key', async () => {
    const short = localKeyWrapper({ ...(await newKek()), key: sodium.sodium_malloc(16) });

    expect(failure(short)).toMatchObject({ name: 'KekSelfTestError', code: 'wrap_failed' });
  });

  it('fails when the wrapped key does not open again', async () => {
    const [one, other] = [localKeyWrapper(await newKek()), localKeyWrapper(await newKek())];
    const mixed: KeyWrapper = { ...one, unwrap: (wrapped, userId) => other.unwrap(wrapped, userId) };

    expect(failure(mixed)).toMatchObject({ name: 'KekSelfTestError', code: 'unwrap_failed' });
  });

  it('fails when the key that opens is not the key that was wrapped', async () => {
    const real = localKeyWrapper(await newKek());

    expect(failure({ ...real, unwrap: () => generateDataKey() })).toMatchObject({
      name: 'KekSelfTestError',
      code: 'mismatch',
    });
  });

  it('reports a code only: no cause and nothing of the failure that lies behind it', async () => {
    const real = localKeyWrapper(await newKek());
    const error = failure({
      ...real,
      wrap: () => {
        throw new Error('key 6f1d… is not usable');
      },
    });

    expect(error).toBeInstanceOf(KekSelfTestError);
    expect((error as Error).message).toBe('KEK self-test failed (wrap_failed)');
    expect((error as Error).cause).toBeUndefined();
  });

  it.each(['passes', 'fails'] as const)('wipes the key it made and the key it opened when it %s', async (outcome) => {
    const real = localKeyWrapper(await newKek());
    const seen: Uint8Array[] = [];
    const watched: KeyWrapper = {
      wrap: (dataKey, userId) => {
        seen.push(dataKey);
        return real.wrap(dataKey, userId);
      },
      unwrap: (wrapped, userId) => {
        const opened = outcome === 'passes' ? real.unwrap(wrapped, userId) : generateDataKey();
        seen.push(opened);
        return opened;
      },
    };

    expect(failure(watched) === undefined).toBe(outcome === 'passes');
    expect(seen).toHaveLength(2);
    expect(seen.map(allZero)).toEqual([true, true]);
  });
});
