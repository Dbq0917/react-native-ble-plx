// @flow
'use strict'

import { ConnectionState, DEFAULT_RECONNECT_OPTIONS } from './constants'

type ConnectionEntry = {
  deviceId: string,
  state: string,
  previousState: string,
  device: ?Object,
  options: ?Object,
  connectPromise: ?Promise<ConnectionEntry>,
  reconnectPromise: ?Promise<ConnectionEntry>,
  reconnecting: boolean,
  abortController: ?{ aborted: boolean },
  intentional: boolean,
  disconnectSubscription: ?{ remove: () => void },
  attempts: number,
  lastError: ?Error
}

type ConnectionStateEvent = {
  type: string,
  deviceId: string,
  state: string,
  previousState: string,
  error: ?Error,
  intentional: boolean,
  attempt: number,
  at: number
}

const noopLogger = {
  warn: () => {},
  error: () => {},
  info: () => {},
  debug: () => {}
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Connection layer.
 *
 * Guarantees at most one live connection per device id: the first caller starts
 * `BleManager.connectToDevice`, every concurrent caller awaits the same promise
 * and receives the same stable entry (and therefore the same Device object).
 * Unexpected disconnections are reported through state listeners and, when
 * enabled, retried with exponential backoff. Explicit {@link ConnectionLayer.disconnect}
 * is never auto-reconnected.
 */
export class ConnectionLayer {
  ble: Object
  logger: Object
  now: () => number
  sleep: (ms: number) => Promise<void>
  random: () => number
  reconnectOptions: Object
  _entries: Map<string, ConnectionEntry>
  _stateListeners: Set<(event: ConnectionStateEvent) => void>

  constructor(
    options?: {
      bleManager?: Object,
      logger?: Object,
      now?: () => number,
      sleep?: (ms: number) => Promise<void>,
      random?: () => number,
      reconnect?: Object
    } = {}
  ) {
    if (!options.bleManager || typeof options.bleManager.connectToDevice !== 'function') {
      throw new Error('ConnectionLayer requires a BleManager-like instance with connectToDevice')
    }
    this.ble = options.bleManager
    this.logger = options.logger || noopLogger
    this.now = options.now || (() => Date.now())
    this.sleep = options.sleep || defaultSleep
    this.random = options.random || Math.random
    this.reconnectOptions = { ...DEFAULT_RECONNECT_OPTIONS, ...(options.reconnect || {}) }
    this._entries = new Map()
    this._stateListeners = new Set()
  }

  /**
   * Subscribes to connection state events for every device.
   *
   * @param {(event: ConnectionStateEvent) => void} listener
   * @returns {() => void} Unsubscribe function.
   */
  onStateChange(listener: (event: ConnectionStateEvent) => void): () => void {
    this._stateListeners.add(listener)
    return () => {
      this._stateListeners.delete(listener)
    }
  }

  /**
   * Subscribes to state events of one device only.
   */
  onDeviceState(deviceId: string, listener: (event: ConnectionStateEvent) => void): () => void {
    return this.onStateChange(event => {
      if (event.deviceId === deviceId) {
        listener(event)
      }
    })
  }

  getState(deviceId: string): string {
    return this._getEntry(deviceId).state
  }

  getDevice(deviceId: string): ?Object {
    return this._getEntry(deviceId).device
  }

  getEntry(deviceId: string): ConnectionEntry {
    return this._getEntry(deviceId)
  }

  /**
   * Acquires the single shared connection for a device. Concurrent calls while
   * a connection or reconnect is in progress join the same result.
   *
   * @param {string} deviceId Device identifier.
   * @param {?Object} options Connection options passed to BleManager.
   * @returns {Promise<ConnectionEntry>} Shared connection entry.
   */
  async acquire(deviceId: string, options?: ?Object = null): Promise<ConnectionEntry> {
    const entry = this._getEntry(deviceId)
    if (options != null) {
      entry.options = options
    }
    if (entry.state === ConnectionState.CONNECTED && entry.device) {
      return entry
    }
    if (entry.reconnecting && entry.reconnectPromise) {
      return entry.reconnectPromise
    }
    if (entry.connectPromise) {
      return entry.connectPromise
    }
    entry.connectPromise = this._connect(entry, entry.options)
    try {
      return await entry.connectPromise
    } finally {
      entry.connectPromise = null
    }
  }

  /**
   * Explicitly closes the shared connection and cancels any reconnect loop.
   */
  async disconnect(deviceId: string): Promise<ConnectionEntry> {
    const entry = this._getEntry(deviceId)
    entry.intentional = true
    this._abortReconnect(entry)
    try {
      await this.ble.cancelDeviceConnection(deviceId)
    } catch (error) {
      this.logger.warn?.('ConnectionLayer.cancelDeviceConnection failed', error)
    } finally {
      entry.state = ConnectionState.DISCONNECTED
      this._emit(entry, ConnectionState.DISCONNECTED, { intentional: true })
    }
    return entry
  }

  /**
   * Starts (or joins) the backoff reconnect loop for a device.
   *
   * @returns {Promise<ConnectionEntry>} Resolves once reconnected; rejects when
   * the attempt budget is exhausted.
   */
  startReconnect(deviceId: string): Promise<ConnectionEntry> {
    const entry = this._getEntry(deviceId)
    if (entry.reconnecting && entry.reconnectPromise) {
      return entry.reconnectPromise
    }
    entry.reconnecting = true
    entry.abortController = { aborted: false }
    const config = this.reconnectOptions

    entry.reconnectPromise = (async () => {
      let attempt = 0
      try {
        while (!entry.abortController || !entry.abortController.aborted) {
          attempt += 1
          entry.attempts = attempt
          this._emit(entry, ConnectionState.RECONNECTING, { attempt })
          try {
            await this._connect(entry, entry.options)
            entry.reconnecting = false
            entry.reconnectPromise = null
            entry.abortController = null
            return entry
          } catch (error) {
            entry.lastError = error
            if (config.maxAttempts > 0 && attempt >= config.maxAttempts) {
              entry.state = ConnectionState.FAILED
              entry.reconnecting = false
              entry.reconnectPromise = null
              this._emit(entry, ConnectionState.FAILED, { error, attempt })
              throw error
            }
            const delayMs = this._backoffDelay(attempt)
            await this.sleep(delayMs)
          }
        }
        entry.reconnecting = false
        entry.reconnectPromise = null
        return entry
      } catch (error) {
        entry.reconnecting = false
        entry.reconnectPromise = null
        throw error
      }
    })()

    return entry.reconnectPromise
  }

  /**
   * Removes all listeners and disconnect subscriptions.
   */
  destroy(): void {
    for (const entry of this._entries.values()) {
      this._abortReconnect(entry)
      try {
        entry.disconnectSubscription?.remove?.()
      } catch (error) {
        this.logger.warn?.('ConnectionLayer disconnect subscription remove failed', error)
      }
    }
    this._entries.clear()
    this._stateListeners.clear()
  }

  _getEntry(deviceId: string): ConnectionEntry {
    let entry = this._entries.get(deviceId)
    if (!entry) {
      entry = {
        deviceId,
        state: ConnectionState.IDLE,
        previousState: ConnectionState.IDLE,
        device: null,
        options: null,
        connectPromise: null,
        reconnectPromise: null,
        reconnecting: false,
        abortController: null,
        intentional: false,
        disconnectSubscription: null,
        attempts: 0,
        lastError: null
      }
      this._entries.set(deviceId, entry)
    }
    return entry
  }

  async _connect(entry: ConnectionEntry, options: ?Object): Promise<ConnectionEntry> {
    entry.previousState = entry.state
    entry.state = ConnectionState.CONNECTING
    entry.lastError = null
    this._emit(entry, ConnectionState.CONNECTING)
    try {
      const device = await this.ble.connectToDevice(entry.deviceId, options)
      entry.device = device
      entry.previousState = ConnectionState.CONNECTING
      entry.state = ConnectionState.CONNECTED
      entry.attempts = 0
      entry.intentional = false
      this._attachDisconnectListener(entry)
      this._emit(entry, ConnectionState.CONNECTED)
      return entry
    } catch (error) {
      entry.previousState = entry.state
      entry.state = ConnectionState.DISCONNECTED
      entry.lastError = error
      this._emit(entry, ConnectionState.DISCONNECTED, { error })
      throw error
    }
  }

  _attachDisconnectListener(entry: ConnectionEntry): void {
    if (entry.disconnectSubscription || typeof this.ble.onDeviceDisconnected !== 'function') {
      return
    }
    entry.disconnectSubscription = this.ble.onDeviceDisconnected(entry.deviceId, (error: ?Error, device: ?Object) => {
      const intentional = entry.intentional
      entry.intentional = false
      if (device) {
        entry.device = device
      }
      entry.previousState = entry.state
      entry.state = ConnectionState.DISCONNECTED
      this._emit(entry, ConnectionState.DISCONNECTED, { error: error || null, intentional })
      if (!intentional && this.reconnectOptions.enabled) {
        this.startReconnect(entry.deviceId).catch(reconnectError => {
          this.logger.warn?.('ConnectionLayer reconnect failed', reconnectError)
        })
      }
    })
  }

  _abortReconnect(entry: ConnectionEntry): void {
    if (entry.abortController) {
      entry.abortController.aborted = true
    }
  }

  _backoffDelay(attempt: number): number {
    const config = this.reconnectOptions
    const exponential = config.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1))
    const capped = Math.min(exponential, config.maxDelayMs)
    const jitterFactor = 1 + config.jitterRatio * (this.random() * 2 - 1)
    return Math.max(0, Math.round(capped * jitterFactor))
  }

  _emit(
    entry: ConnectionEntry,
    state: string,
    extra?: { error?: ?Error, intentional?: boolean, attempt?: number } = {}
  ): void {
    const event: ConnectionStateEvent = {
      type: 'connection-state',
      deviceId: entry.deviceId,
      state,
      previousState: entry.previousState,
      error: extra.error || null,
      intentional: !!extra.intentional,
      attempt: extra.attempt != null ? extra.attempt : entry.attempts,
      at: this.now()
    }
    for (const listener of Array.from(this._stateListeners)) {
      try {
        listener(event)
      } catch (error) {
        this.logger.error?.('ConnectionLayer state listener threw', error)
      }
    }
  }
}
