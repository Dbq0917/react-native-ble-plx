// @flow
'use strict'

import { BleManager } from '../BleManager'
import { ConnectionLayer } from './ConnectionLayer'
import { SubscriptionLayer } from './SubscriptionLayer'
import { SessionArchive } from './SessionArchive'
import { MemoryLineStorage } from './storage'
import { ConnectionState } from './constants'
import { canonicalUuid, characteristicKey } from './keys'

export type SessionStateEvent = {
  type: string,
  source?: string,
  deviceId?: string,
  state?: string,
  previousState?: string,
  error?: ?Error,
  intentional?: boolean,
  attempt?: number,
  at?: number,
  reason?: string,
  replayed?: number,
  armed?: Object,
  read?: Object,
  devices?: Array<Object>,
  discardedLines?: number,
  legacyImported?: boolean
}

export type WatchHandle = {
  key: string,
  remove: () => void,
  ready: Promise<Object>
}

const noopLogger = {
  warn: () => {},
  error: () => {},
  info: () => {},
  debug: () => {}
}

function errorMessage(error: mixed): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

/**
 * High-level BLE session manager for a bracelet-style application where several
 * pages share one device.
 *
 * It composes three layers:
 * - {@link ConnectionLayer}: one shared connection per device, coalesced
 *   connects, state events and backoff reconnect.
 * - {@link SubscriptionLayer}: one native notification subscription per
 *   (device, service, characteristic) triple with fan-out, latest snapshot
 *   and gap buffering.
 * - {@link SessionArchive}: line-oriented durable record of subscribed
 *   characteristics and known services, tolerant of torn writes.
 *
 * Call {@link BleSessionManager.restore} after process start to reconnect and
 * re-subscribe everything recorded in the archive without user interaction.
 */
export class BleSessionManager {
  bleManager: Object
  archive: SessionArchive
  connection: ConnectionLayer
  subscriptions: SubscriptionLayer
  logger: Object
  options: Object
  _stateListeners: Set<(event: SessionStateEvent) => void>
  _devicePipelines: Map<string, Promise<Object>>
  _unsubscribeConnection: () => void
  _restoreSnapshot: ?Object

  constructor(
    options?: {
      bleManager?: Object,
      bleManagerOptions?: Object,
      storage?: Object,
      archive?: SessionArchive,
      logger?: Object,
      now?: () => number,
      sleep?: (ms: number) => Promise<void>,
      random?: () => number,
      reconnect?: Object,
      bufferSize?: number,
      readAfterResume?: boolean
    } = {}
  ) {
    this.options = options
    this.logger = options.logger || noopLogger
    this.bleManager = options.bleManager || new BleManager(options.bleManagerOptions || {})
    this.archive =
      options.archive ||
      new SessionArchive({
        storage: options.storage || new MemoryLineStorage(),
        now: options.now
      })
    this.connection = new ConnectionLayer({
      bleManager: this.bleManager,
      logger: this.logger,
      now: options.now,
      sleep: options.sleep,
      random: options.random,
      reconnect: options.reconnect
    })
    this.subscriptions = new SubscriptionLayer({
      bleManager: this.bleManager,
      logger: this.logger,
      now: options.now,
      bufferSize: options.bufferSize
    })
    this._stateListeners = new Set()
    this._devicePipelines = new Map()
    this._restoreSnapshot = null
    this._unsubscribeConnection = this.connection.onStateChange(event => this._handleConnectionState(event))
  }

  /**
   * Subscribes to session/connection state events (connecting, connected,
   * disconnected, reconnecting, session-ready, restored, error). Pages use
   * this to render connection state instead of guessing.
   *
   * @returns {() => void} Unsubscribe function.
   */
  onStateChange(listener: (event: SessionStateEvent) => void): () => void {
    this._stateListeners.add(listener)
    return () => {
      this._stateListeners.delete(listener)
    }
  }

  /**
   * Alias for {@link BleSessionManager.onStateChange}.
   */
  onConnectionState(listener: (event: SessionStateEvent) => void): () => void {
    return this.onStateChange(listener)
  }

  /**
   * Connects the single shared connection to a device and discovers its
   * services, persisting the known service UUIDs to the archive. Concurrent
   * callers reuse the same connection result.
   */
  async connectDevice(deviceId: string, options?: ?Object = null): Promise<Object> {
    const entry = await this.connection.acquire(deviceId, options)
    await this._discoverAndPersist(deviceId)
    return entry
  }

  /**
   * Watches a characteristic from a page.
   *
   * The first watch for a triple records the durable subscription and arms
   * the single native monitor; later watches (e.g. the detail page while the
   * home page is still mounted) only attach another fan-out listener and
   * receive the latest cached value immediately.
   *
   * The returned handle's `ready` promise resolves once the shared connection,
   * service discovery and native monitor arming for the device completed.
   * `handle.remove()` detaches this page listener only; the durable
   * subscription and its native monitor stay alive for other pages and for
   * process restart. Use {@link BleSessionManager.unsubscribe} to remove the
   * durable intent.
   */
  watch(
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    listener: (error: ?Error, event: ?Object) => void,
    options?: { subscriptionType?: ?string, replayLatest?: boolean } = {}
  ): WatchHandle {
    const spec = {
      deviceId,
      serviceUUID: canonicalUuid(serviceUUID),
      characteristicUUID: canonicalUuid(characteristicUUID),
      subscriptionType: options.subscriptionType || null
    }
    const key = characteristicKey(spec.deviceId, spec.serviceUUID, spec.characteristicUUID)
    const alreadyDesired = this.subscriptions.hasKey(key) && this.subscriptions.getKey(key)?.desired === true
    this.subscriptions.markDesired(spec)

    if (!alreadyDesired) {
      this.archive.recordSubscription(spec).catch(error => {
        this.logger.error?.('BleSessionManager failed to persist subscription', error)
      })
    }

    const page = this.subscriptions.attach(spec, listener, { replayLatest: options.replayLatest })
    const ready = this._runDevicePipeline(deviceId, { reason: 'watch' }).catch(error => {
      this._emitState({
        type: 'session-error',
        deviceId,
        state: ConnectionState.FAILED,
        error
      })
      throw error
    })

    return {
      key,
      remove: () => page.remove(),
      ready
    }
  }

  /**
   * Async variant of {@link BleSessionManager.watch} that waits until the
   * shared device pipeline (connect, discover, arm) has settled.
   */
  async subscribe(
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    listener: (error: ?Error, event: ?Object) => void,
    options?: { subscriptionType?: ?string, replayLatest?: boolean } = {}
  ): Promise<WatchHandle> {
    const handle = this.watch(deviceId, serviceUUID, characteristicUUID, listener, options)
    await handle.ready
    return handle
  }

  /**
   * Removes a durable subscription: writes a tombstone to the archive (so a
   * restart does not restore it) and tears down the shared native monitor.
   */
  async unsubscribe(deviceId: string, serviceUUID: string, characteristicUUID: string): Promise<void> {
    const spec = {
      deviceId,
      serviceUUID: canonicalUuid(serviceUUID),
      characteristicUUID: canonicalUuid(characteristicUUID)
    }
    await this.archive.recordUnsubscription(spec)
    this.subscriptions.removeKey(characteristicKey(spec.deviceId, spec.serviceUUID, spec.characteristicUUID))
  }

  /**
   * Restores the session from the archive after process start or when a new
   * manager instance takes over the same storage. Every archived device is
   * connected through the shared connection layer, its services are
   * rediscovered, and every archived characteristic subscription is re-armed
   * automatically. Buffered gap values are replayed and a fresh read fills
   * the current state.
   *
   * @returns {Promise<Object>} Archive diagnostics plus per-device results.
   */
  async restore(): Promise<Object> {
    const snapshot = await this.archive.load()
    this._restoreSnapshot = snapshot

    for (const subscription of snapshot.subscriptions) {
      this.subscriptions.markDesired(subscription)
    }

    const deviceIds = Array.from(
      new Set([
        ...snapshot.subscriptions.map(record => record.deviceId),
        ...snapshot.services.map(record => record.deviceId)
      ])
    )
    const devices: Array<{ deviceId: string, ok: boolean, error?: string }> = []
    for (const deviceId of deviceIds) {
      try {
        await this._runDevicePipeline(deviceId, { reason: 'restore' })
        devices.push({ deviceId, ok: true })
      } catch (error) {
        devices.push({ deviceId, ok: false, error: errorMessage(error) })
      }
    }

    this._emitState({
      type: 'session-restored',
      devices,
      discardedLines: snapshot.discardedLines,
      checksumFailures: snapshot.checksumFailures,
      legacyImported: snapshot.legacyImported
    })
    return {
      ...snapshot,
      devices,
      restoredSubscriptionKeys: snapshot.subscriptions.map(record => record.key)
    }
  }

  /**
   * Latest cached value event for a characteristic, or null when none seen.
   */
  getLatestValue(deviceId: string, serviceUUID: string, characteristicUUID: string): ?Object {
    return this.subscriptions.getLatest(
      characteristicKey(deviceId, canonicalUuid(serviceUUID), canonicalUuid(characteristicUUID))
    )
  }

  /**
   * Buffered (not yet delivered) value events for a characteristic.
   */
  getBufferedValues(deviceId: string, serviceUUID: string, characteristicUUID: string): Array<Object> {
    return this.subscriptions.getBuffered(
      characteristicKey(deviceId, canonicalUuid(serviceUUID), canonicalUuid(characteristicUUID))
    )
  }

  /**
   * Stops the session: detaches state bridges and tears down all monitors.
   * By default also destroys the underlying BleManager (and its native client).
   */
  async destroy(options?: { destroyBleManager?: boolean } = {}): Promise<void> {
    this._unsubscribeConnection()
    this._stateListeners.clear()
    this.subscriptions.destroy()
    this.connection.destroy()
    if (options.destroyBleManager !== false && typeof this.bleManager.destroy === 'function') {
      await this.bleManager.destroy()
    }
  }

  /**
   * Runs the connect -> discover -> arm -> replay -> reconcile pipeline for a
   * device, coalescing concurrent triggers (watch, restore, reconnect event)
   * into one in-flight pipeline.
   */
  _runDevicePipeline(deviceId: string, options?: { reason?: string } = {}): Promise<Object> {
    const existing = this._devicePipelines.get(deviceId)
    if (existing) {
      return existing
    }
    const reason = options.reason || 'manual'
    const pipeline = (async () => {
      try {
        await this.connection.acquire(deviceId)
        await this._discoverAndPersist(deviceId)
        const armed = await this.subscriptions.armDevice(deviceId)
        this.subscriptions.setDeviceOnline(deviceId, true)
        const replayed = await this.subscriptions.flushDevice(deviceId)
        let read = { fulfilled: 0, rejected: 0 }
        if (this.options.readAfterResume !== false) {
          read = await this.subscriptions.readLatestForDevice(deviceId)
        }
        this._emitState({
          type: 'session-ready',
          deviceId,
          reason,
          replayed,
          armed,
          read
        })
        return { reason, replayed, armed, read }
      } finally {
        this._devicePipelines.delete(deviceId)
      }
    })()
    this._devicePipelines.set(deviceId, pipeline)
    return pipeline
  }

  async _discoverAndPersist(deviceId: string): Promise<Object> {
    const device = await this.bleManager.discoverAllServicesAndCharacteristicsForDevice(deviceId)
    const serviceUUIDs: Array<string> = (device && device.serviceUUIDs) || []
    await Promise.all(
      serviceUUIDs.map(serviceUUID =>
        this.archive.recordService({
          deviceId,
          serviceUUID: canonicalUuid(serviceUUID)
        })
      )
    )
    return device
  }

  _handleConnectionState(event: SessionStateEvent): void {
    this._emitState({ ...event, type: 'connection-state' })
    if (event.state === ConnectionState.DISCONNECTED) {
      this.subscriptions.setDeviceOnline(event.deviceId || '', false)
    } else if (event.state === ConnectionState.CONNECTED && event.deviceId) {
      this._runDevicePipeline(event.deviceId, { reason: 'reconnect' }).catch(error => {
        this._emitState({
          type: 'session-error',
          deviceId: event.deviceId,
          state: ConnectionState.FAILED,
          error
        })
      })
    }
  }

  _emitState(event: SessionStateEvent): void {
    const enriched: SessionStateEvent = {
      source: 'ble-session',
      at: this.options.now ? this.options.now() : Date.now(),
      ...event
    }
    for (const listener of Array.from(this._stateListeners)) {
      try {
        listener(enriched)
      } catch (error) {
        this.logger.error?.('BleSessionManager state listener threw', error)
      }
    }
  }
}
