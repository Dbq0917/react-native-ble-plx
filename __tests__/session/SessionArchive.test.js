import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { SessionArchive } from '../../src/session/SessionArchive'
import { FileLineStorage } from '../../src/session/FileLineStorage'
import { KeyValueLineStorage, MemoryLineStorage } from '../../src/session/storage'
import { HEART_RATE_CHARACTERISTIC, HEART_RATE_SERVICE } from '../../test-utils/ble-harness'

const HR = {
  deviceId: 'AA:BB:CC:DD:EE:FF',
  serviceUUID: '180d',
  characteristicUUID: '2a37'
}
const BATTERY = {
  deviceId: 'AA:BB:CC:DD:EE:FF',
  serviceUUID: '180f',
  characteristicUUID: '2a19'
}

describe('SessionArchive JSONL persistence', () => {
  test('appends one JSON record per line and replays subscriptions and services', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1000 })

    await archive.recordService({ deviceId: HR.deviceId, serviceUUID: HR.serviceUUID })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)

    expect(storage._lines).toHaveLength(3)
    for (const line of storage._lines) {
      expect(() => JSON.parse(line)).not.toThrow()
    }

    const snapshot = await new SessionArchive({ storage, now: () => 2000 }).load()
    expect(snapshot.validRecords).toBe(3)
    expect(snapshot.discardedLines).toBe(0)
    expect(snapshot.subscriptions.map(record => record.characteristicUUID).sort()).toEqual(
      ['00002a19-0000-1000-8000-00805f9b34fb', HEART_RATE_CHARACTERISTIC].sort()
    )
    expect(snapshot.subscriptions[0].serviceUUID).toBe(HEART_RATE_SERVICE)
    expect(snapshot.services).toHaveLength(1)
    expect(snapshot.services[0].serviceUUID).toBe(HEART_RATE_SERVICE)
    expect(snapshot.records.every(record => typeof record.crc === 'string')).toBe(true)
  })

  test('a torn half-written tail line is discarded while earlier lines survive', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1 })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)

    storage.appendLine(
      '{"v":1,"seq":3,"ts":1,"type":"subscription","deviceId":"dev-torn","serviceUUID":"0000180d-0000-1000-8000-00805f9b34fb","characteristicUUID":"00002a37'
    )

    const snapshot = await new SessionArchive({ storage }).load()
    expect(snapshot.totalLines).toBe(3)
    expect(snapshot.discardedLines).toBe(1)
    expect(snapshot.validRecords).toBe(2)
    expect(snapshot.subscriptions).toHaveLength(2)
    expect(snapshot.subscriptions.map(record => record.deviceId)).toEqual([HR.deviceId, HR.deviceId])
  })

  test('a line with a bad checksum is skipped without losing other records', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1 })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)

    const lines = storage._lines
    const tampered = JSON.parse(lines[0])
    tampered.deviceId = 'CHANGED:DEVICE'
    lines[0] = JSON.stringify(tampered)

    const snapshot = await new SessionArchive({ storage }).load()
    expect(snapshot.checksumFailures).toBe(1)
    expect(snapshot.discardedLines).toBe(1)
    expect(snapshot.subscriptions).toHaveLength(1)
    expect(snapshot.subscriptions[0].characteristicUUID).toBe('00002a19-0000-1000-8000-00805f9b34fb')
  })

  test('unsubscription tombstones remove previously recorded subscriptions on replay', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1 })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)
    await archive.recordUnsubscription(HR)

    const snapshot = await new SessionArchive({ storage }).load()
    expect(snapshot.subscriptions).toHaveLength(1)
    expect(snapshot.subscriptions[0].characteristicUUID).toBe('00002a19-0000-1000-8000-00805f9b34fb')
  })

  test('compaction writes a meta plus state snapshot that reloads to the same state', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1 })
    await archive.recordService({ deviceId: HR.deviceId, serviceUUID: HR.serviceUUID })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)
    const before = await archive.load()

    await archive.compact(before)
    expect(storage._lines).toHaveLength(2)
    expect(JSON.parse(storage._lines[1]).type).toBe('state')

    const reloaded = await new SessionArchive({ storage }).load()
    expect(reloaded.subscriptions.map(record => record.key).sort()).toEqual(
      before.subscriptions.map(record => record.key).sort()
    )
    expect(reloaded.services.map(record => record.key)).toEqual(before.services.map(record => record.key))

    await new SessionArchive({ storage, now: () => 2 }).recordSubscription({
      deviceId: HR.deviceId,
      serviceUUID: '180d',
      characteristicUUID: '2a38'
    })
    const afterAppend = await new SessionArchive({ storage }).load()
    expect(afterAppend.subscriptions).toHaveLength(3)
  })

  test('a legacy single-document archive is still recognized and imported', async () => {
    const legacyDocument = {
      version: 1,
      subscriptions: [{ deviceId: HR.deviceId, serviceUUID: '180d', characteristicUUID: '2a37' }],
      services: [{ deviceId: HR.deviceId, serviceUUID: '180d' }]
    }
    const storage = new MemoryLineStorage([JSON.stringify(legacyDocument)])

    const snapshot = await new SessionArchive({ storage }).load()
    expect(snapshot.legacyImported).toBe(true)
    expect(snapshot.subscriptions).toHaveLength(1)
    expect(snapshot.subscriptions[0].characteristicUUID).toBe(HEART_RATE_CHARACTERISTIC)
    expect(snapshot.services).toHaveLength(1)
  })

  test('completely unreadable content yields an empty snapshot instead of throwing', async () => {
    const storage = new MemoryLineStorage(['not json at all', '{"type":"unknown","x":1}'])
    const snapshot = await new SessionArchive({ storage }).load()
    expect(snapshot.subscriptions).toEqual([])
    expect(snapshot.services).toEqual([])
    expect(snapshot.discardedLines).toBe(2)
  })

  test('KeyValueLineStorage works over an AsyncStorage-like KV and survives a truncated value', async () => {
    const kv = new Map()
    const asyncStorage = {
      getItem: jest.fn(async key => (kv.has(key) ? kv.get(key) : null)),
      setItem: jest.fn(async (key, value) => {
        kv.set(key, value)
      })
    }
    const store = new KeyValueLineStorage(asyncStorage, 'session-archive')
    const archive = new SessionArchive({ storage: store, now: () => 1 })
    await archive.recordSubscription(HR)
    await archive.recordSubscription(BATTERY)
    expect(asyncStorage.setItem).toHaveBeenCalledTimes(2)

    const stored = kv.get('session-archive')
    const firstLineEnd = stored.indexOf('\n')
    kv.set('session-archive', stored.slice(0, firstLineEnd + 1 + 24))

    const recovered = await new SessionArchive({ storage: store }).load()
    expect(recovered.discardedLines).toBe(1)
    expect(recovered.subscriptions).toHaveLength(1)
    expect(recovered.subscriptions[0].characteristicUUID).toBe(HEART_RATE_CHARACTERISTIC)
  })

  test('FileLineStorage reads a real torn file and compacts via atomic rename', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ble-session-archive-'))
    const filePath = path.join(directory, 'session.jsonl')
    try {
      const fileStore = new FileLineStorage(filePath)
      const archive = new SessionArchive({ storage: fileStore, now: () => 1 })
      await archive.recordSubscription(HR)
      await archive.recordSubscription(BATTERY)

      writeFileSync(filePath, `${readFileSync(filePath, 'utf8')}{"type":"subscription","seq":3,"broken":`)

      const recovered = await new SessionArchive({ storage: new FileLineStorage(filePath) }).load()
      expect(recovered.discardedLines).toBe(1)
      expect(recovered.subscriptions).toHaveLength(2)

      const snapshot = await new SessionArchive({ storage: new FileLineStorage(filePath) }).load()
      await new SessionArchive({ storage: new FileLineStorage(filePath) }).compact(snapshot)
      expect(readFileSync(filePath, 'utf8').split('\n').filter(Boolean)).toHaveLength(2)
      const afterCompact = await new SessionArchive({ storage: new FileLineStorage(filePath) }).load()
      expect(afterCompact.subscriptions).toHaveLength(2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
