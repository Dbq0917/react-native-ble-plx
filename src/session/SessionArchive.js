// @flow
'use strict'

import { fnv1a32Hex, stableStringify } from './checksum'
import { ArchiveRecordType, SESSION_ARCHIVE_VERSION } from './constants'
import { canonicalUuid, characteristicKey, serviceKey } from './keys'
import { MemoryLineStorage } from './storage'

type SubscriptionRecord = {
  type: string,
  key: string,
  deviceId: string,
  serviceUUID: string,
  characteristicUUID: string,
  subscriptionType: ?string,
  ts: ?number
}

type ServiceRecord = {
  type: string,
  key: string,
  deviceId: string,
  serviceUUID: string,
  ts: ?number
}

export type ArchiveSnapshot = {
  version: number,
  totalLines: number,
  validRecords: number,
  discardedLines: number,
  checksumFailures: number,
  legacyImported: boolean,
  subscriptions: Array<SubscriptionRecord>,
  services: Array<ServiceRecord>,
  records: Array<Object>
}

/**
 * Append-only JSON Lines session archive.
 *
 * Every record is serialized as a single JSON line. When the process is killed
 * mid-write the last line can be truncated or corrupted; {@link SessionArchive.load}
 * parses line by line and drops only the lines that cannot be validated, so all
 * earlier complete records survive and the archive is never read as one
 * half-written document. Subscription records plus `unsubscription`
 * tombstones replay into the current desired subscription set; `service`
 * records remember discovered services. A `state` record produced by
 * {@link SessionArchive.compact} replaces the replay state.
 */
export class SessionArchive {
  storage: Object
  now: () => number
  seq: number
  _writeChain: Promise<void>

  constructor(options?: { storage?: Object, now?: () => number } = {}) {
    this.storage = options.storage || new MemoryLineStorage()
    this.now = options.now || (() => Date.now())
    this.seq = 0
    this._writeChain = Promise.resolve()
  }

  /**
   * Reads and replays the archive. Never throws for a corrupt/torn archive:
   * bad lines are counted in the returned statistics and skipped.
   *
   * @returns {Promise<ArchiveSnapshot>} Replayed desired state plus diagnostics.
   */
  async load(): Promise<ArchiveSnapshot> {
    const lines = await this.storage.readLines()
    const snapshot: ArchiveSnapshot = {
      version: SESSION_ARCHIVE_VERSION,
      totalLines: 0,
      validRecords: 0,
      discardedLines: 0,
      checksumFailures: 0,
      legacyImported: false,
      subscriptions: [],
      services: [],
      records: []
    }
    const subscriptionMap = new Map<string, SubscriptionRecord>()
    const serviceMap = new Map<string, ServiceRecord>()
    const validRecords: Array<Object> = []

    for (const rawLine of lines) {
      const line = String(rawLine == null ? '' : rawLine).trim()
      if (line === '') {
        continue
      }
      snapshot.totalLines += 1

      let record: Object
      try {
        record = JSON.parse(line)
      } catch (error) {
        // Truncated tail line (process killed while appending) lands here.
        snapshot.discardedLines += 1
        continue
      }

      if (!this._isValidEnvelope(record)) {
        snapshot.discardedLines += 1
        continue
      }

      if (record.crc != null) {
        const payload = { ...record }
        delete payload.crc
        if (record.crc !== fnv1a32Hex(stableStringify(payload))) {
          snapshot.checksumFailures += 1
          snapshot.discardedLines += 1
          continue
        }
      }

      snapshot.validRecords += 1
      this.seq = Math.max(this.seq, Number(record.seq) || 0)
      validRecords.push(record)
      this._applyRecord(record, subscriptionMap, serviceMap)
    }

    // Tolerate a pre-JSONL archive that stored one whole JSON document.
    if (snapshot.validRecords === 0 && snapshot.totalLines > 0) {
      const legacy = this._parseLegacyDocument(lines.join('\n'))
      if (legacy) {
        snapshot.legacyImported = true
        for (const subscription of legacy.subscriptions) {
          subscriptionMap.set(subscription.key, subscription)
        }
        for (const service of legacy.services) {
          serviceMap.set(service.key, service)
        }
      }
    }

    snapshot.subscriptions = Array.from(subscriptionMap.values())
    snapshot.services = Array.from(serviceMap.values())
    snapshot.records = validRecords
    return snapshot
  }

  /**
   * Appends one validated record line. Writes are serialized so concurrent
   * callers never interleave lines.
   *
   * @param {Object} record Record body without envelope fields.
   * @returns {Promise<Object>} The serialized envelope.
   */
  async append(record: Object): Promise<Object> {
    this.seq += 1
    const envelope: Object = {
      v: SESSION_ARCHIVE_VERSION,
      seq: this.seq,
      ts: this.now(),
      ...record
    }
    if (envelope.crc == null) {
      envelope.crc = fnv1a32Hex(stableStringify(envelope))
    }
    const line = JSON.stringify(envelope)
    await this._enqueue(() => this.storage.appendLine(line))
    return envelope
  }

  /**
   * Records a discovered service for a device.
   */
  recordService(spec: { deviceId: string, serviceUUID: string }): Promise<Object> {
    return this.append({
      type: ArchiveRecordType.SERVICE,
      deviceId: spec.deviceId,
      serviceUUID: canonicalUuid(spec.serviceUUID)
    })
  }

  /**
   * Records a desired characteristic subscription.
   */
  recordSubscription(spec: {
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    subscriptionType?: ?string
  }): Promise<Object> {
    return this.append({
      type: ArchiveRecordType.SUBSCRIPTION,
      deviceId: spec.deviceId,
      serviceUUID: canonicalUuid(spec.serviceUUID),
      characteristicUUID: canonicalUuid(spec.characteristicUUID),
      subscriptionType: spec.subscriptionType || null
    })
  }

  /**
   * Records a subscription removal tombstone so a restart does not restore
   * a characteristic the user explicitly unsubscribed from.
   */
  recordUnsubscription(spec: { deviceId: string, serviceUUID: string, characteristicUUID: string }): Promise<Object> {
    return this.append({
      type: ArchiveRecordType.UNSUBSCRIPTION,
      deviceId: spec.deviceId,
      serviceUUID: canonicalUuid(spec.serviceUUID),
      characteristicUUID: canonicalUuid(spec.characteristicUUID)
    })
  }

  /**
   * Rewrites the archive as a meta line plus a single state snapshot line.
   * The underlying store performs the replacement atomically (temp file +
   * rename for files, one KV setItem for key/value stores).
   *
   * @param {{ subscriptions?: Array<SubscriptionRecord>, services?: Array<ServiceRecord> }} state
   * @returns {Promise<void>}
   */
  async compact(
    state: {
      subscriptions?: Array<SubscriptionRecord>,
      services?: Array<ServiceRecord>
    } = {}
  ): Promise<void> {
    this.seq += 1
    const metaLine = this._serialize(
      {
        type: ArchiveRecordType.META,
        compacted: true
      },
      this.seq
    )
    const stateLine = this._serialize(
      {
        type: ArchiveRecordType.STATE,
        subscriptions: (state.subscriptions || []).map(record => this._plainSubscription(record)),
        services: (state.services || []).map(record => this._plainService(record))
      },
      this.seq + 1
    )
    this.seq += 1
    await this._enqueue(() => this.storage.replaceLines([metaLine, stateLine]))
  }

  _serialize(body: Object, seq: number): string {
    const envelope: Object = {
      v: SESSION_ARCHIVE_VERSION,
      seq,
      ts: this.now(),
      ...body
    }
    envelope.crc = fnv1a32Hex(stableStringify(envelope))
    return JSON.stringify(envelope)
  }

  _enqueue(task: () => Promise<void> | void): Promise<void> {
    const run = this._writeChain.then(() => task())
    this._writeChain = run.catch(() => {
      // A failed write must not poison the chain for later records.
    })
    return run
  }

  _isValidEnvelope(record: mixed): boolean {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      return false
    }
    const envelope = record
    if (typeof envelope.type !== 'string') {
      return false
    }
    switch (envelope.type) {
      case ArchiveRecordType.META:
        return true
      case ArchiveRecordType.SERVICE:
        return this._hasDeviceAndService(envelope)
      case ArchiveRecordType.SUBSCRIPTION:
      case ArchiveRecordType.UNSUBSCRIPTION:
        return this._hasTriple(envelope)
      case ArchiveRecordType.STATE:
        return Array.isArray(envelope.subscriptions) && Array.isArray(envelope.services)
      default:
        return false
    }
  }

  _hasDeviceAndService(record: { deviceId?: mixed, serviceUUID?: mixed }): boolean {
    return typeof record.deviceId === 'string' && typeof record.serviceUUID === 'string'
  }

  _hasTriple(record: { deviceId?: mixed, serviceUUID?: mixed, characteristicUUID?: mixed }): boolean {
    return this._hasDeviceAndService(record) && typeof record.characteristicUUID === 'string'
  }

  _applyRecord(
    record: Object,
    subscriptionMap: Map<string, SubscriptionRecord>,
    serviceMap: Map<string, ServiceRecord>
  ): void {
    const envelope = record
    switch (envelope.type) {
      case ArchiveRecordType.SERVICE: {
        const service: ServiceRecord = this._plainService(envelope)
        serviceMap.set(service.key, service)
        break
      }
      case ArchiveRecordType.SUBSCRIPTION: {
        const subscription: SubscriptionRecord = this._plainSubscription(envelope)
        subscriptionMap.set(subscription.key, subscription)
        break
      }
      case ArchiveRecordType.UNSUBSCRIPTION: {
        const key = characteristicKey(envelope.deviceId, envelope.serviceUUID, envelope.characteristicUUID || '')
        subscriptionMap.delete(key)
        break
      }
      case ArchiveRecordType.STATE: {
        subscriptionMap.clear()
        serviceMap.clear()
        for (const raw of envelope.subscriptions || []) {
          if (this._isValidEnvelope({ ...raw, type: ArchiveRecordType.SUBSCRIPTION })) {
            const subscription = this._plainSubscription(raw)
            subscriptionMap.set(subscription.key, subscription)
          }
        }
        for (const raw of envelope.services || []) {
          if (this._isValidEnvelope({ ...raw, type: ArchiveRecordType.SERVICE })) {
            const service = this._plainService(raw)
            serviceMap.set(service.key, service)
          }
        }
        break
      }
      case ArchiveRecordType.META:
      default:
        break
    }
  }

  _plainSubscription(record: Object): SubscriptionRecord {
    const envelope = record
    const serviceUUID = canonicalUuid(envelope.serviceUUID)
    const characteristicUUID = canonicalUuid(envelope.characteristicUUID)
    return {
      type: ArchiveRecordType.SUBSCRIPTION,
      key: characteristicKey(envelope.deviceId, serviceUUID, characteristicUUID),
      deviceId: envelope.deviceId,
      serviceUUID,
      characteristicUUID,
      subscriptionType: envelope.subscriptionType || null,
      ts: envelope.ts == null ? null : Number(envelope.ts)
    }
  }

  _plainService(record: Object): ServiceRecord {
    const envelope = record
    const serviceUUID = canonicalUuid(envelope.serviceUUID)
    return {
      type: ArchiveRecordType.SERVICE,
      key: serviceKey(envelope.deviceId, serviceUUID),
      deviceId: envelope.deviceId,
      serviceUUID,
      ts: envelope.ts == null ? null : Number(envelope.ts)
    }
  }

  _parseLegacyDocument(text: string): ?{
    subscriptions: Array<SubscriptionRecord>,
    services: Array<ServiceRecord>
  } {
    let document: Object
    try {
      document = JSON.parse(text)
    } catch (error) {
      return null
    }
    if (document === null || typeof document !== 'object' || Array.isArray(document)) {
      return null
    }
    const candidate = document
    const rawSubscriptions = Array.isArray(candidate.subscriptions)
      ? candidate.subscriptions
      : Array.isArray(candidate.subscribedCharacteristics)
        ? candidate.subscribedCharacteristics
        : null
    const rawServices = Array.isArray(candidate.services) ? candidate.services : null
    if (!rawSubscriptions && !rawServices) {
      return null
    }
    const subscriptions: Array<SubscriptionRecord> = []
    for (const raw of rawSubscriptions || []) {
      if (raw && typeof raw === 'object' && this._hasTriple(raw)) {
        subscriptions.push(this._plainSubscription({ ...raw, type: ArchiveRecordType.SUBSCRIPTION }))
      }
    }
    const services: Array<ServiceRecord> = []
    for (const raw of rawServices || []) {
      if (raw && typeof raw === 'object' && this._hasDeviceAndService(raw)) {
        services.push(this._plainService({ ...raw, type: ArchiveRecordType.SERVICE }))
      }
    }
    return { subscriptions, services }
  }
}
