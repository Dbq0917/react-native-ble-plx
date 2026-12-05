import { SubscriptionLayer } from '../../src/session/SubscriptionLayer'
import { ValueSource } from '../../src/session/constants'
import {
  BATTERY_CHARACTERISTIC,
  DEVICE_ID,
  HEART_RATE_CHARACTERISTIC,
  HEART_RATE_SERVICE
} from '../../test-utils/ble-harness'

const hrSpec = {
  deviceId: DEVICE_ID,
  serviceUUID: '180d',
  characteristicUUID: '2a37'
}
const batterySpec = {
  deviceId: DEVICE_ID,
  serviceUUID: '180f',
  characteristicUUID: '2a19'
}

function createFakeBle() {
  const monitors = []
  const ble = {
    monitorCharacteristicForDevice: jest.fn((deviceId, serviceUUID, characteristicUUID, listener, txId) => {
      const monitor = {
        deviceId,
        serviceUUID,
        characteristicUUID,
        txId,
        listener,
        remove: jest.fn()
      }
      monitors.push(monitor)
      return { remove: monitor.remove }
    }),
    readCharacteristicForDevice: jest.fn(async (deviceId, serviceUUID, characteristicUUID) => ({
      id: 'char',
      uuid: characteristicUUID,
      serviceUUID,
      deviceID: deviceId,
      value: 'AQ=='
    })),
    monitors
  }
  return ble
}

function createLayer(ble, options = {}) {
  return new SubscriptionLayer({ bleManager: ble, now: () => 5000, bufferSize: 10, ...options })
}

const charValue = (uuid, value) => ({ id: 'c', uuid, value })

describe('SubscriptionLayer shared native subscription', () => {
  test('multiple page listeners share one native monitor and each notification fans out once', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const home = jest.fn()
    const detail = jest.fn()
    layer.attach(hrSpec, home)
    layer.attach(hrSpec, detail)

    await layer.armKey(`${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`)

    expect(ble.monitorCharacteristicForDevice).toHaveBeenCalledTimes(1)
    const monitor = ble.monitors[0]
    expect(monitor.serviceUUID).toBe(HEART_RATE_SERVICE)
    expect(monitor.characteristicUUID).toBe(HEART_RATE_CHARACTERISTIC)

    monitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, '01'))
    monitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, '02'))

    expect(home).toHaveBeenCalledTimes(2)
    expect(detail).toHaveBeenCalledTimes(2)
    expect(home.mock.calls[0][1].value).toBe('01')
    expect(home.mock.calls[0][1].source).toBe(ValueSource.NOTIFICATION)
    expect(home.mock.calls[1][1].value).toBe('02')
    expect(detail.mock.calls[1][1].value).toBe('02')
  })

  test('different characteristics get separate native monitors', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    layer.markDesired(batterySpec)

    await layer.armDevice(DEVICE_ID)

    expect(ble.monitorCharacteristicForDevice).toHaveBeenCalledTimes(2)
    const uuids = ble.monitors.map(monitor => monitor.characteristicUUID).sort()
    expect(uuids).toEqual([BATTERY_CHARACTERISTIC, HEART_RATE_CHARACTERISTIC].sort())
  })

  test('a newly attached page receives the latest cached value as a snapshot', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    await layer.armKey(`${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`)
    ble.monitors[0].listener(null, charValue(HEART_RATE_CHARACTERISTIC, '77'))

    const latePage = jest.fn()
    layer.attach(hrSpec, latePage)

    expect(latePage).toHaveBeenCalledTimes(1)
    const [error, event] = latePage.mock.calls[0]
    expect(error).toBeNull()
    expect(event.value).toBe('77')
    expect(event.source).toBe(ValueSource.SNAPSHOT)
  })

  test('values arriving while offline are buffered and replayed exactly once after flush', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const page = jest.fn()
    layer.attach(hrSpec, page)
    const key = `${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`
    await layer.armKey(key)
    const monitor = ble.monitors[0]

    layer.setDeviceOnline(DEVICE_ID, false)
    monitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, '11'))
    monitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, '12'))

    expect(page).not.toHaveBeenCalled()
    expect(layer.getBuffered(key).map(event => event.value)).toEqual(['11', '12'])

    const flushed = await layer.flushDevice(DEVICE_ID)
    expect(flushed).toBe(2)

    const replayCalls = page.mock.calls.filter(([, event]) => event.source === ValueSource.REPLAY)
    expect(replayCalls.map(([, event]) => event.value)).toEqual(['11', '12'])
    expect(page).toHaveBeenCalledTimes(2)

    expect(await layer.flushDevice(DEVICE_ID)).toBe(0)
    expect(page).toHaveBeenCalledTimes(2)
  })

  test('re-arming creates a new generation and stale monitor callbacks are ignored', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const page = jest.fn()
    layer.attach(hrSpec, page)
    const key = `${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`

    await layer.armKey(key)
    const oldMonitor = ble.monitors[0]
    layer.setDeviceOnline(DEVICE_ID, false)
    await layer.armKey(key)

    expect(ble.monitorCharacteristicForDevice).toHaveBeenCalledTimes(2)
    const newMonitor = ble.monitors[1]
    expect(newMonitor.txId).not.toBe(oldMonitor.txId)
    expect(oldMonitor.remove).toHaveBeenCalled()

    oldMonitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, 'stale'))
    expect(page).not.toHaveBeenCalled()

    layer.setDeviceOnline(DEVICE_ID, true)
    newMonitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, 'fresh'))
    expect(page).toHaveBeenCalledTimes(1)
    expect(page.mock.calls[0][1].value).toBe('fresh')
  })

  test('monitor errors are delivered to page listeners', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const page = jest.fn()
    layer.attach(hrSpec, page)
    await layer.armKey(`${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`)

    ble.monitors[0].listener(new Error('subscription refused'), null)

    expect(page).toHaveBeenCalledTimes(1)
    expect(page.mock.calls[0][0].message).toBe('subscription refused')
    expect(page.mock.calls[0][1]).toBeNull()
  })

  test('readLatestForDevice feeds current values through the fan-out pipeline', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const page = jest.fn()
    layer.attach(hrSpec, page)

    const result = await layer.readLatestForDevice(DEVICE_ID)
    expect(result).toEqual({ fulfilled: 1, rejected: 0 })
    expect(ble.readCharacteristicForDevice).toHaveBeenCalledWith(
      DEVICE_ID,
      HEART_RATE_SERVICE,
      HEART_RATE_CHARACTERISTIC
    )
    expect(page).toHaveBeenCalledTimes(1)
    expect(page.mock.calls[0][1].source).toBe(ValueSource.READ)
    expect(page.mock.calls[0][1].value).toBe('AQ==')
  })

  test('removeKey cancels the native monitor and drops listeners and buffer', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    layer.markDesired(hrSpec)
    const page = jest.fn()
    layer.attach(hrSpec, page)
    const key = `${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`
    await layer.armKey(key)
    layer.setDeviceOnline(DEVICE_ID, false)
    ble.monitors[0].listener(null, charValue(HEART_RATE_CHARACTERISTIC, 'buffered'))

    layer.removeKey(key)
    expect(ble.monitors[0].remove).toHaveBeenCalled()
    expect(layer.hasKey(key)).toBe(false)
    expect(layer.getBuffered(key)).toEqual([])
  })

  test('buffer is bounded to the configured size', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble, { bufferSize: 3 })
    layer.markDesired(hrSpec)
    const key = `${DEVICE_ID}::${HEART_RATE_SERVICE}::${HEART_RATE_CHARACTERISTIC}`
    await layer.armKey(key)
    layer.setDeviceOnline(DEVICE_ID, false)
    const monitor = ble.monitors[0]
    for (let index = 1; index <= 5; index += 1) {
      monitor.listener(null, charValue(HEART_RATE_CHARACTERISTIC, `v${index}`))
    }
    const buffered = layer.getBuffered(key).map(event => event.value)
    expect(buffered).toEqual(['v3', 'v4', 'v5'])
  })
})
