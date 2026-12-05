// @flow
'use strict'

import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'fs'

/**
 * File-backed line store for Node.js hosts and tests. Appends use
 * `appendFileSync` so every archive record is written as one line; compaction
 * writes a temporary file and atomically renames it over the archive.
 *
 * This module is intentionally not re-exported from the package entry point:
 * React Native bundles have no `fs` module, while Node-based tests and local
 * tooling can import it through the deep path.
 */
export class FileLineStorage {
  constructor(filePath: string) {
    if (!filePath) {
      throw new Error('FileLineStorage requires a file path')
    }
    this.filePath = filePath
  }

  readLines(): Array<string> {
    let raw
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return []
      }
      throw error
    }
    return raw.split('\n')
  }

  appendLine(line: string): void {
    appendFileSync(this.filePath, `${line}\n`)
  }

  replaceLines(lines: Array<string>): void {
    const tempPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tempPath, lines.length > 0 ? `${lines.join('\n')}\n` : '')
    renameSync(tempPath, this.filePath)
  }
}
