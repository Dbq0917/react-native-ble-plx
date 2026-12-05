import { BleSessionManager } from '../../src/session/BleSessionManager'
import { SessionArchive } from '../../src/session/SessionArchive'
import { MemoryLineStorage } from '../../src/session/storage'
import { BleManager } from '../../src/BleManager'
import * as blePlx from '../../src'
import {
  BATTERY_CHARACTERISTIC,
  BATTERY_SERVICE,
  DEVICE_ID,
  HEART_RATE_CHARACTERISTIC,
  HEART_RATE_SERVICE,
  createBleHarness,
  nativeCharacteristic,
  tick
} from '../../test-utils/ble-harness'

const immediateSleep = () => Promise.resolve()
const fastReconnect = { enabled: true, maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 10, jitterRatio: 0 }

function createManager(harness, options = {}) {
  return new BleSessionManager({
    bleManager: harness.bleManager,
    now: () => 1000,
    sleep: immediateSleep,
    random: () => 0.5,
    reconnect: fastReconnect,
    bufferSize: 10,
    ...options
  })
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timed out')
}

describe('BleSessionManager end-to-end', () => {
  const managers = []

  afterEach(async () => {
    while (managers.length > 0) {
      const manager = managers.pop()
      await manager.destroy().catch(() => {})
    }
    BleManager.sharedInstance = null
    jest.clearAllMocks()
  })

  test('package entry exports the session layer', () => {
    expect(typeof blePlx.BleSessionManager).toBe('function')
    expect(typeof blePlx.ConnectionLayer).toBe('function')
    expect(typeof blePlx.SubscriptionLayer).toBe('function')
    expect(typeof blePlx.SessionArchive).toBe('function')
    expect(blePlx.ConnectionState.CONNECTED).toBe('connected')
  })

  test('home and detail pages share one connection and one native subscription per characteristic', async () => {
    const harness = createBleHarness()
    const manager = createManager(harness)
    managers.push(manager)

    const homeListener = jest.fn()
    const detailListener = jest.fn()
    const homeHandle = manager.watch(DEVICE_ID, '180d', '2a37', homeListener)
    const detailHandle = manager.watch(
      DEVICE_ID,
      '0000180d-0000-1000-8000-00805f9b34fb',
      '00002A37-0000-1000-8000-00805f9b34fb',
      detailListener
    )
    const batteryListener = jest.fn()
    const batteryHandle = manager.watch(DEVICE_ID, '180f', '2a19', batteryListener)

    await Promise.all([homeHandle.ready, detailHandle.ready, batteryHandle.ready])

    expect(harness.bleModule.connectToDevice).toHaveBeenCalledTimes(1)
    expect(harness.bleModule.discoverAllServicesAndCharacteristicsForDevice).toHaveBeenCalledTimes(1)

    const hrMonitors = harness.bleModule.monitorCharacteristicForDevice.mock.calls.filter(
      call => call[1] === HEART_RATE_SERVICE && call[2] === HEART_RATE_CHARACTERISTIC
    )
    const batteryMonitors = harness.bleModule.monitorCharacteristicForDevice.mock.calls.filter(
      call => call[1] === BATTERY_SERVICE && call[2] === BATTERY_CHARACTERISTIC
    )
    expect(hrMonitors).toHaveLength(1)
    expect(batteryMonitors).toHaveLength(1)

    homeListener.mockClear()
    detailListener.mockClear()
    const txId = harness.txIdFor(HEART_RATE_SERVICE, HEART_RATE_CHARACTERISTIC)

    harness.emitRead(txId, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '01'))
    harness.emitRead(txId, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '02'))

    expect(homeListener).toHaveBeenCalledTimes(2)
    expect(detailListener).toHaveBeenCalledTimes(2)
    expect(homeListener.mock.calls[0][1].value).toBe('01')
    expect(detailListener.mock.calls[1][1].value).toBe('02')

    homeHandle.remove()
    harness.emitRead(txId, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '03'))
    expect(homeListener).toHaveBeenCalledTimes(2)
    expect(detailListener).toHaveBeenCalledTimes(3)

    detailHandle.remove()
    batteryHandle.remove()
  })

  test('after process restart the archive drives reconnect and re-subscription without user action', async () => {
    const storage = new MemoryLineStorage()

    const firstHarness = createBleHarness()
    const firstManager = createManager(firstHarness, { storage })
    managers.push(firstManager)

    const hrPage = jest.fn()
    const batteryPage = jest.fn()
    await firstManager.subscribe(DEVICE_ID, '180d', '2a37', hrPage)
    await firstManager.subscribe(DEVICE_ID, '180f', '2a19', batteryPage)
    await firstManager.subscribe(DEVICE_ID, '180d', '2a38', jest.fn())
    await firstManager.unsubscribe(DEVICE_ID, '180d', '2a38')
    await tick(10)

    const archivedLines = storage._lines.length
    expect(archivedLines).toBeGreaterThan(4)

    await firstManager.destroy()
    managers.pop()
    BleManager.sharedInstance = null

    const secondHarness = createBleHarness()
    const secondManager = createManager(secondHarness, { storage })
    managers.push(secondManager)

    const restored = await secondManager.restore()

    expect(restored.discardedLines).toBe(0)
    expect(restored.subscriptions.map(record => record.characteristicUUID).sort()).toEqual(
      [BATTERY_CHARACTERISTIC, HEART_RATE_CHARACTERISTIC].sort()
    )
    expect(restored.devices).toEqual([{ deviceId: DEVICE_ID, ok: true }])

    expect(secondHarness.bleModule.connectToDevice.mock.calls[0][0]).toBe(DEVICE_ID)
    expect(secondHarness.bleModule.discoverAllServicesAndCharacteristicsForDevice).toHaveBeenCalled()
    expect(secondHarness.bleModule.monitorCharacteristicForDevice.mock.calls).toHaveLength(2)
    const restoredChars = secondHarness.bleModule.monitorCharacteristicForDevice.mock.calls.map(call => call[2])
    expect(restoredChars).toEqual(expect.arrayContaining([HEART_RATE_CHARACTERISTIC, BATTERY_CHARACTERISTIC]))
    expect(restoredChars).not.toContain('00002a38-0000-1000-8000-00805f9b34fb')

    const latePage = jest.fn()
    const lateHandle = secondManager.watch(DEVICE_ID, '180d', '2a37', latePage)
    await lateHandle.ready

    const snapshotCall = latePage.mock.calls.find(([, event]) => event && event.source === 'snapshot')
    expect(snapshotCall).toBeTruthy()

    const restoredTx = secondHarness.txIdFor(HEART_RATE_SERVICE, HEART_RATE_CHARACTERISTIC)
    secondHarness.emitRead(restoredTx, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '09'))
    await waitFor(() =>
      latePage.mock.calls.some(([, event]) => event && event.source === 'notification' && event.value === '09')
    )

    const notification = latePage.mock.calls.find(([, event]) => event && event.source === 'notification')
    expect(notification[1].value).toBe('09')

    lateHandle.remove()
  })

  test('values pushed during the reconnect gap are buffered and replayed once with state events', async () => {
    const harness = createBleHarness()
    const manager = createManager(harness)
    managers.push(manager)

    const states = []
    manager.onStateChange(event => states.push(event.state))

    const page = jest.fn()
    const handle = manager.watch(DEVICE_ID, '180d', '2a37', page)
    await handle.ready
    page.mockClear()

    const firstTx = harness.txIdFor(HEART_RATE_SERVICE, HEART_RATE_CHARACTERISTIC)
    harness.emitRead(firstTx, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '10'))
    expect(page).toHaveBeenCalledTimes(1)
    page.mockClear()

    harness.emitDisconnect(DEVICE_ID)
    harness.emitRead(firstTx, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '11'))
    harness.emitRead(firstTx, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '12'))

    await waitFor(() => page.mock.calls.some(([, event]) => event && event.source === 'replay' && event.value === '12'))
    await tick(10)

    const replayValues = page.mock.calls
      .filter(([, event]) => event && event.source === 'replay')
      .map(([, event]) => event.value)
    expect(replayValues).toEqual(['11', '12'])

    const readEvents = page.mock.calls.filter(([, event]) => event && event.source === 'read')
    expect(readEvents.length).toBeGreaterThanOrEqual(1)

    const secondTx = harness.txIdFor(HEART_RATE_SERVICE, HEART_RATE_CHARACTERISTIC)
    expect(secondTx).toBeTruthy()
    expect(secondTx).not.toBe(firstTx)

    expect(states).toContain('disconnected')
    expect(states).toContain('reconnecting')
    expect(states.filter(state => state === 'connected').length).toBeGreaterThanOrEqual(2)

    page.mockClear()
    harness.emitRead(secondTx, nativeCharacteristic(HEART_RATE_CHARACTERISTIC, '13'))
    await waitFor(() =>
      page.mock.calls.some(([, event]) => event && event.source === 'notification' && event.value === '13')
    )
    expect(page.mock.calls[0][1].value).toBe('13')
    expect(page.mock.calls[0][1].source).toBe('notification')

    handle.remove()
  })

  test('a half-written archive tail is rejected as a line but valid subscriptions are restored', async () => {
    const storage = new MemoryLineStorage()
    const archive = new SessionArchive({ storage, now: () => 1 })
    await archive.recordSubscription({ deviceId: DEVICE_ID, serviceUUID: '180d', characteristicUUID: '2a37' })
    await archive.recordSubscription({ deviceId: DEVICE_ID, serviceUUID: '180f', characteristicUUID: '2a19' })
    await storage.appendLine(
      '{"v":1,"seq":3,"ts":1,"type":"subscription","deviceId":"dev-torn","serviceUUID":"0000180d-0000-1000-8000-00805f9b34fb","characteristicUUID":"00002a37'
    )

    const harness = createBleHarness()
    const manager = createManager(harness, { storage })
    managers.push(manager)

    const restored = await manager.restore()
    expect(restored.discardedLines).toBe(1)
    expect(restored.subscriptions).toHaveLength(2)
    expect(harness.bleModule.monitorCharacteristicForDevice.mock.calls).toHaveLength(2)
    expect(harness.bleModule.connectToDevice).toHaveBeenCalledTimes(1)
  })

  test('an unreadable archive restores nothing and does not throw', async () => {
    const storage = new MemoryLineStorage(['garbage line', '{"type":"unknown"}'])
    const harness = createBleHarness()
    const manager = createManager(harness, { storage })
    managers.push(manager)

    const restored = await manager.restore()
    expect(restored.subscriptions).toEqual([])
    expect(restored.services).toEqual([])
    expect(restored.discardedLines).toBe(2)
    expect(harness.bleModule.connectToDevice).not.toHaveBeenCalled()
  })
})
