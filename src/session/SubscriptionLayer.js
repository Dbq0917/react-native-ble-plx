// @flow
'use strict'

import { DEFAULT_BUFFER_SIZE, ValueSource } from './constants'
import { canonicalUuid, characteristicKey } from './keys'

export type BleValueEvent = {
  key: string,
  deviceId: string,
  serviceUUID: string,
  characteristicUUID: string,
  value: ?string,
  characteristic: ?Object,
  timestamp: number,
  seq: number,
  source: string
}

type PageListener = (error: ?Error, event: ?BleValueEvent) => void

type KeyState = {
  key: string,
  deviceId: string,
  serviceUUID: string,
  characteristicUUID: string,
  subscriptionType: ?string,
  desired: boolean,
  online: boolean,
  listeners: Map<number, PageListener>,
  monitorSubscription: ?{ remove: () => void },
  txId: ?string,
  generation: number,
  armed: boolean,
  arming: ?Promise<void>,
  latest: ?BleValueEvent,
  buffer: Array<BleValueEvent>
}

const noopLogger = {
  warn: () => {},
  error: () => {},
  info: () => {},
  debug: () => {}
}

/**
 * Subscription layer.
 *
 * Exactly one native `monitorCharacteristicForDevice` call exists per
 * (device, service, characteristic) triple, no matter how many pages listen.
 * Every native notification is normalized once and fanned out to all page
 * listeners, so the same BLE notification can never be processed twice.
 *
 * Values that arrive while the device is offline (reconnect window) or while
 * no page listener is attached are kept in a bounded per-key buffer and
 * replayed once after the subscription is re-armed. The most recent value is
 * also kept as a snapshot and delivered immediately to newly attached pages,
 * closing the state gap after navigation or process restart.
 */
export class SubscriptionLayer {
  ble: Object
  logger: Object
  now: () => number
  bufferSize: number
  _keys: Map<string, KeyState>
  _listenerSeq: number
  _eventSeq: number
  _txSeq: number

  constructor(
    options?: {
      bleManager?: Object,
      logger?: Object,
      now?: () => number,
      bufferSize?: number
    } = {}
  ) {
    if (!options.bleManager || typeof options.bleManager.monitorCharacteristicForDevice !== 'function') {
      throw new Error('SubscriptionLayer requires a BleManager-like instance with monitorCharacteristicForDevice')
    }
    this.ble = options.bleManager
    this.logger = options.logger || noopLogger
    this.now = options.now || (() => Date.now())
    this.bufferSize = options.bufferSize || DEFAULT_BUFFER_SIZE
    this._keys = new Map()
    this._listenerSeq = 0
    this._eventSeq = 0
    this._txSeq = 0
  }

  hasKey(key: string): boolean {
    return this._keys.has(key)
  }

  getKey(key: string): ?KeyState {
    return this._keys.get(key) || null
  }

  /**
   * Marks a triple as a durable desired subscription (the archive owns
   * persistence; this only updates runtime state).
   */
  markDesired(spec: {
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    subscriptionType?: ?string
  }): KeyState {
    const state = this._stateFor(spec)
    state.desired = true
    return state
  }

  /**
   * Attaches a page-level listener to a triple. The listener is invoked with
   * `(error, event)` following the react-native-ble-plx monitor convention.
   * A cached latest value is delivered as a snapshot right away when available.
   *
   * @returns {{ key: string, id: number, remove: () => void }} Page handle.
   */
  attach(
    spec: {
      deviceId: string,
      serviceUUID: string,
      characteristicUUID: string
    },
    listener: PageListener,
    options?: { replayLatest?: boolean } = {}
  ): { key: string, id: number, remove: () => void } {
    const state = this._stateFor(spec)
    const id = (this._listenerSeq += 1)
    state.listeners.set(id, listener)

    if (options.replayLatest !== false && state.latest) {
      const snapshot: BleValueEvent = { ...state.latest, source: ValueSource.SNAPSHOT }
      this._callListener(listener, null, snapshot)
    }

    return {
      key: state.key,
      id,
      remove: () => {
        state.listeners.delete(id)
      }
    }
  }

  /**
   * Arms the single native monitor for one key. Concurrent calls share the
   * same arming promise; re-arming after a disconnect creates a fresh
   * generation so stale callbacks from the previous monitor are ignored.
   */
  armKey(key: string): Promise<void> {
    const state = this._keys.get(key)
    if (!state) {
      return Promise.reject(new Error(`Unknown subscription key: ${key}`))
    }
    if (state.armed && state.monitorSubscription) {
      return Promise.resolve()
    }
    if (state.arming) {
      return state.arming
    }
    state.generation += 1
    const generation = state.generation
    this._txSeq += 1
    const txId = `ble-session-${this._txSeq}`

    if (state.monitorSubscription) {
      try {
        state.monitorSubscription.remove()
      } catch (error) {
        this.logger.warn?.('SubscriptionLayer stale monitor remove failed', error)
      }
      state.monitorSubscription = null
    }

    state.arming = this._arm(state, generation, txId).finally(() => {
      state.arming = null
    })
    return state.arming
  }

  /**
   * Arms every desired key of a device. Settles even when one monitor fails so
   * a single bad characteristic does not block the rest of the session.
   */
  async armDevice(deviceId: string): Promise<{ fulfilled: number, rejected: number, errors: Array<Error> }> {
    const states = this._keysForDevice(deviceId).filter(state => state.desired)
    const results = await Promise.allSettled(states.map(state => this.armKey(state.key)))
    let fulfilled = 0
    let rejected = 0
    const errors: Array<Error> = []
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        fulfilled += 1
      } else {
        rejected += 1
        errors.push(result.reason instanceof Error ? result.reason : new Error(String(result.reason)))
        this._notifyError(states[index], errors[errors.length - 1])
      }
    })
    return { fulfilled, rejected, errors }
  }

  /**
   * Marks all keys of a device online/offline. While offline, ingested values
   * are buffered instead of fanned out. Going offline also clears the armed
   * flag: the native monitor is dead after a link drop and must be re-armed
   * by the next pipeline run. The old callback stays generation-valid until
   * re-arm so trailing values from the disconnect window are still captured.
   */
  setDeviceOnline(deviceId: string, online: boolean): void {
    for (const state of this._keysForDevice(deviceId)) {
      state.online = online
      if (!online) {
        state.armed = false
      }
    }
  }

  /**
   * Replays every buffered value of a device to its current page listeners,
   * each event exactly once, and clears the buffers.
   */
  async flushDevice(deviceId: string): Promise<number> {
    let flushed = 0
    for (const state of this._keysForDevice(deviceId)) {
      flushed += this.flushKey(state.key)
    }
    return flushed
  }

  flushKey(key: string): number {
    const state = this._keys.get(key)
    if (!state || state.buffer.length === 0) {
      return 0
    }
    const queued = state.buffer.splice(0, state.buffer.length)
    for (const event of queued) {
      const replay: BleValueEvent = { ...event, source: ValueSource.REPLAY }
      state.latest = replay
      this._fanoutValue(state, replay)
    }
    return queued.length
  }

  /**
   * Performs an immediate read of every desired characteristic on a device
   * and feeds the result through the same value pipeline. This reconciles the
   * state gap left by notifications missed during the reconnect window.
   */
  async readLatestForDevice(deviceId: string): Promise<{ fulfilled: number, rejected: number }> {
    const states = this._keysForDevice(deviceId).filter(state => state.desired)
    const results = await Promise.allSettled(states.map(state => this._readLatest(state)))
    let fulfilled = 0
    let rejected = 0
    results.forEach(result => {
      if (result.status === 'fulfilled') {
        fulfilled += 1
      } else {
        rejected += 1
      }
    })
    return { fulfilled, rejected }
  }

  getLatest(key: string): ?BleValueEvent {
    const state = this._keys.get(key)
    return state && state.latest ? { ...state.latest } : null
  }

  getBuffered(key: string): Array<BleValueEvent> {
    const state = this._keys.get(key)
    return state ? state.buffer.slice() : []
  }

  keysForDevice(deviceId: string): Array<string> {
    return this._keysForDevice(deviceId).map(state => state.key)
  }

  /**
   * Removes a durable subscription: cancels the native monitor, drops listeners
   * and buffered values. Called after an explicit unsubscribe (the archive
   * tombstone is written by the facade).
   */
  removeKey(key: string): void {
    const state = this._keys.get(key)
    if (!state) {
      return
    }
    state.generation += 1
    try {
      state.monitorSubscription?.remove?.()
    } catch (error) {
      this.logger.warn?.('SubscriptionLayer remove monitor failed', error)
    }
    state.listeners.clear()
    state.buffer.length = 0
    this._keys.delete(key)
  }

  destroy(): void {
    for (const key of Array.from(this._keys.keys())) {
      this.removeKey(key)
    }
  }

  _stateFor(spec: {
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    subscriptionType?: ?string
  }): KeyState {
    const serviceUUID = canonicalUuid(spec.serviceUUID)
    const characteristicUUID = canonicalUuid(spec.characteristicUUID)
    const key = characteristicKey(spec.deviceId, serviceUUID, characteristicUUID)
    let state = this._keys.get(key)
    if (!state) {
      state = {
        key,
        deviceId: spec.deviceId,
        serviceUUID,
        characteristicUUID,
        subscriptionType: spec.subscriptionType || null,
        desired: false,
        online: true,
        listeners: new Map(),
        monitorSubscription: null,
        txId: null,
        generation: 0,
        armed: false,
        arming: null,
        latest: null,
        buffer: []
      }
      this._keys.set(key, state)
    }
    if (spec.subscriptionType != null) {
      state.subscriptionType = spec.subscriptionType
    }
    return state
  }

  _keysForDevice(deviceId: string): Array<KeyState> {
    return Array.from(this._keys.values()).filter(state => state.deviceId === deviceId)
  }

  async _arm(state: KeyState, generation: number, txId: string): Promise<void> {
    const subscription = this.ble.monitorCharacteristicForDevice(
      state.deviceId,
      state.serviceUUID,
      state.characteristicUUID,
      (error: ?Error, characteristic: ?Object) => {
        if (generation !== state.generation) {
          return
        }
        if (error) {
          state.armed = false
          this._notifyError(state, error)
          return
        }
        this._ingest(state, characteristic, ValueSource.NOTIFICATION)
      },
      txId,
      state.subscriptionType
    )
    state.monitorSubscription = subscription
    state.txId = txId
    state.armed = true
  }

  async _readLatest(state: KeyState): Promise<void> {
    const characteristic = await this.ble.readCharacteristicForDevice(
      state.deviceId,
      state.serviceUUID,
      state.characteristicUUID
    )
    this._ingest(state, characteristic, ValueSource.READ)
  }

  _ingest(state: KeyState, characteristic: ?Object, source: string): BleValueEvent {
    const event: BleValueEvent = {
      key: state.key,
      deviceId: state.deviceId,
      serviceUUID: state.serviceUUID,
      characteristicUUID: state.characteristicUUID,
      value: characteristic && characteristic.value != null ? characteristic.value : null,
      characteristic: characteristic || null,
      timestamp: this.now(),
      seq: (this._eventSeq += 1),
      source
    }
    state.latest = event

    if (state.online && state.listeners.size > 0) {
      this._fanoutValue(state, event)
    } else {
      state.buffer.push(event)
      if (state.buffer.length > this.bufferSize) {
        state.buffer.splice(0, state.buffer.length - this.bufferSize)
      }
    }
    return event
  }

  _fanoutValue(state: KeyState, event: BleValueEvent): void {
    for (const listener of Array.from(state.listeners.values())) {
      this._callListener(listener, null, event)
    }
  }

  _notifyError(state: KeyState, error: Error): void {
    for (const listener of Array.from(state.listeners.values())) {
      this._callListener(listener, error, null)
    }
  }

  _callListener(listener: PageListener, error: ?Error, event: ?BleValueEvent): void {
    try {
      listener(error, event)
    } catch (listenerError) {
      this.logger.error?.('Subscription page listener threw', listenerError)
    }
  }
}
