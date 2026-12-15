// Document storage for KYC files. Every file is encrypted by Tadfuq before it
// leaves the API (AES-256-GCM), so the storage provider only ever holds
// ciphertext. Production: an S3-compatible bucket in Egypt (Huawei Cloud OBS,
// Cairo region) behind this same interface. Development: local disk.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import type { FieldCipher } from '../lib/secrets.js';

export interface DocumentStorage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
}

/** Wraps any storage so that what it stores is encrypted. */
export class EncryptedStorage implements DocumentStorage {
  constructor(private readonly inner: DocumentStorage, private readonly cipher: FieldCipher) {}
  async put(key: string, data: Buffer) { await this.inner.put(key, Buffer.from(this.cipher.encrypt(data.toString('base64')), 'utf8')); }
  async get(key: string) { return Buffer.from(this.cipher.decrypt((await this.inner.get(key)).toString('utf8')), 'base64'); }
}

export class MemoryStorage implements DocumentStorage {
  readonly files = new Map<string, Buffer>();
  async put(key: string, data: Buffer) { this.files.set(key, Buffer.from(data)); }
  async get(key: string) {
    const f = this.files.get(key);
    if (!f) throw new Error(`No file at ${key}`);
    return Buffer.from(f);
  }
}

export class LocalDiskStorage implements DocumentStorage {
  constructor(private readonly root: string) {}
  private path(key: string) {
    const p = normalize(join(this.root, key));
    if (!p.startsWith(normalize(this.root) + sep)) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data, { mode: 0o600 });
  }
  async get(key: string) { return readFile(this.path(key)); }
}
