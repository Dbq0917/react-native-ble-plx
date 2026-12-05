// @flow
'use strict'

/**
 * Format version of the line-oriented session archive.
 * Records written by older versions are still replayed as long as their
 * envelope type is recognized; unknown future versions are skipped line by
 * line instead of taking down the whole archive.
 */
export const SESSION_ARCHIVE_VERSION = 1

/**
 * Default storage key used by key/value backed line storages.
 */
export const SESSION_ARCHIVE_KEY = 'react-native-ble-plx:session-archive:v1'

/**
 * Connection lifecycle states reported by {@link ConnectionLayer}.
 */
export const ConnectionState = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  RECONNECTING: 'reconnecting',
  FAILED: 'failed'
})

/**
 * Where a characteristic value event came from.
 */
export const ValueSource = Object.freeze({
  NOTIFICATION: 'notification',
  READ: 'read',
  SNAPSHOT: 'snapshot',
  REPLAY: 'replay'
})

/**
 * Record types stored as one JSON object per archive line.
 */
export const ArchiveRecordType = Object.freeze({
  META: 'meta',
  SERVICE: 'service',
  SUBSCRIPTION: 'subscription',
  UNSUBSCRIPTION: 'unsubscription',
  STATE: 'state'
})

export const DEFAULT_BUFFER_SIZE = 50

export const DEFAULT_RECONNECT_OPTIONS = Object.freeze({
  enabled: true,
  maxAttempts: 8,
  baseDelayMs: 400,
  maxDelayMs: 8000,
  jitterRatio: 0.25
})
