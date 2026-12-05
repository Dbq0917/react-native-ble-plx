// @flow
'use strict'

import { SESSION_ARCHIVE_KEY } from './constants'

/**
 * A line-oriented append-only store. The session archive speaks JSON Lines:
 * every record is one self-contained JSON line. Implementations only need
 * `readLines`, `appendLine` and optionally `replaceLines` (used by compaction).
 *
 * @interface LineStorage
 */

/**
 * In-memory line store. Useful for tests and for environments without a
 * persistent KV store. Data lives only for the lifetime of the process.
 */
export class MemoryLineStorage {
  constructor(lines?: Array<string> = []) {
    this._lines = lines.map(line => String(line))
  }

  async readLines(): Promise<Array<string>> {
    return this._lines.slice()
  }

  async appendLine(line: string): Promise<void> {
    this._lines.push(String(line))
  }

  async replaceLines(lines: Array<string>): Promise<void> {
    this._lines = lines.map(line => String(line))
  }
}

/**
 * Adapts any AsyncStorage-like key/value store (`getItem`/`setItem`, e.g.
 * @react-native-async-storage/async-storage) to the line store interface.
 * The whole JSONL text is kept under one key; appending is read-modify-write
 * and all archive writes are serialized by {@link SessionArchive}.
 */
export class KeyValueLineStorage {
  constructor(
    keyValueStorage: {
      getItem: (key: string) => Promise<?string> | ?string,
      setItem: (key: string, value: string) => Promise<void> | void
    },
    key: string = SESSION_ARCHIVE_KEY
  ) {
    if (
      !keyValueStorage ||
      typeof keyValueStorage.getItem !== 'function' ||
      typeof keyValueStorage.setItem !== 'function'
    ) {
      throw new Error('KeyValueLineStorage requires a storage with getItem and setItem')
    }
    this.kv = keyValueStorage
    this.key = key
  }

  async readLines(): Promise<Array<string>> {
    const raw = await this.kv.getItem(this.key)
    if (raw == null || raw === '') {
      return []
    }
    return String(raw).split('\n')
  }

  async appendLine(line: string): Promise<void> {
    const lines = await this.readLines()
    const existing = lines.length > 0 ? lines.join('\n') : ''
    const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
    await this.kv.setItem(this.key, `${prefix}${line}\n`)
  }

  async replaceLines(lines: Array<string>): Promise<void> {
    const text = lines.length > 0 ? `${lines.join('\n')}\n` : ''
    await this.kv.setItem(this.key, text)
  }
}

/**
 * Convenience factory for React Native apps using AsyncStorage or any
 * compatible KV implementation.
 *
 * @param {Object} asyncStorage AsyncStorage-compatible instance.
 * @param {string} key Storage key.
 * @returns {KeyValueLineStorage} Line store backed by the KV store.
 */
export function createAsyncStorageLineStorage(asyncStorage: Object, key?: string): KeyValueLineStorage {
  return new KeyValueLineStorage(asyncStorage, key)
}
