import { ConnectionLayer } from '../../src/session/ConnectionLayer'
import { ConnectionState } from '../../src/session/constants'

const DEVICE_ID = 'AA:BB:CC:DD:EE:FF'
const immediateSleep = () => Promise.resolve()
const noJitterRandom = () => 0.5

function createFakeBle(connectImpl) {
  const disconnectHandlers = []
  return {
    connectToDevice: jest.fn(connectImpl || (async deviceId => ({ id: deviceId, name: 'Band' }))),
    cancelDeviceConnection: jest.fn(async deviceId => ({ id: deviceId })),
    onDeviceDisconnected: jest.fn((deviceId, listener) => {
      disconnectHandlers.push({ deviceId, listener })
      return { remove: jest.fn() }
    }),
    emitDisconnect: (deviceId, error = null, device) => {
      disconnectHandlers
        .filter(handler => handler.deviceId === deviceId)
        .forEach(handler => handler.listener(error, device || { id: deviceId }))
    },
    disconnectHandlers
  }
}

function createLayer(ble, options = {}) {
  return new ConnectionLayer({
    bleManager: ble,
    now: () => 1000,
    sleep: immediateSleep,
    random: noJitterRandom,
    reconnect: { enabled: true, maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 100, jitterRatio: 0 },
    ...options
  })
}

const flush = (times = 8) => {
  let chain = Promise.resolve()
  for (let index = 0; index < times; index += 1) {
    chain = chain.then(() => new Promise(resolve => setImmediate(resolve)))
  }
  return chain
}

describe('ConnectionLayer single connection per device', () => {
  test('concurrent acquires share one connect call and one entry', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)

    const [first, second] = await Promise.all([layer.acquire(DEVICE_ID), layer.acquire(DEVICE_ID)])

    expect(ble.connectToDevice).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    expect(layer.getState(DEVICE_ID)).toBe(ConnectionState.CONNECTED)
    expect(layer.getDevice(DEVICE_ID)).toEqual({ id: DEVICE_ID, name: 'Band' })

    await layer.acquire(DEVICE_ID)
    expect(ble.connectToDevice).toHaveBeenCalledTimes(1)
    layer.destroy()
  })

  test('reports connecting and connected state changes to listeners', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    const events = []
    layer.onStateChange(event => events.push(event.state))

    await layer.acquire(DEVICE_ID)
    expect(events).toEqual([ConnectionState.CONNECTING, ConnectionState.CONNECTED])
    layer.destroy()
  })

  test('unexpected disconnect triggers backoff reconnect and succeeds', async () => {
    let connectCalls = 0
    const ble = createFakeBle(async deviceId => {
      connectCalls += 1
      if (connectCalls === 2) {
        throw new Error('GATT_ERROR 19')
      }
      return { id: deviceId }
    })
    const layer = createLayer(ble)
    const states = []
    layer.onStateChange(event => states.push(event.state))

    await layer.acquire(DEVICE_ID)
    expect(ble.onDeviceDisconnected).toHaveBeenCalledWith(DEVICE_ID, expect.any(Function))

    ble.emitDisconnect(DEVICE_ID)
    await flush(12)

    expect(connectCalls).toBe(3)
    expect(layer.getState(DEVICE_ID)).toBe(ConnectionState.CONNECTED)
    expect(states).toContain(ConnectionState.DISCONNECTED)
    expect(states).toContain(ConnectionState.RECONNECTING)
    expect(states.at(-1)).toBe(ConnectionState.CONNECTED)
    layer.destroy()
  })

  test('explicit disconnect is intentional and never auto-reconnects', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    await layer.acquire(DEVICE_ID)

    await layer.disconnect(DEVICE_ID)
    expect(ble.cancelDeviceConnection).toHaveBeenCalledWith(DEVICE_ID)

    ble.emitDisconnect(DEVICE_ID, null, { id: DEVICE_ID })
    await flush(6)

    expect(ble.connectToDevice).toHaveBeenCalledTimes(1)
    expect(layer.getState(DEVICE_ID)).toBe(ConnectionState.DISCONNECTED)
    layer.destroy()
  })

  test('reconnect gives up after maxAttempts and emits failed', async () => {
    const ble = createFakeBle(async () => {
      throw new Error('unreachable')
    })
    const layer = createLayer(ble, { reconnect: { enabled: true, maxAttempts: 2, baseDelayMs: 1 } })

    await expect(layer.acquire(DEVICE_ID)).rejects.toThrow('unreachable')
    await expect(layer.startReconnect(DEVICE_ID)).rejects.toThrow('unreachable')

    expect(ble.connectToDevice).toHaveBeenCalledTimes(3)
    expect(layer.getState(DEVICE_ID)).toBe(ConnectionState.FAILED)
    layer.destroy()
  })

  test('device-scoped state listener only receives its device events', async () => {
    const ble = createFakeBle()
    const layer = createLayer(ble)
    const onDevice = jest.fn()
    layer.onDeviceState('device-A', onDevice)

    await layer.acquire('device-A')
    await layer.acquire('device-B')
    expect(onDevice).toHaveBeenCalledTimes(2)
    expect(onDevice.mock.calls[0][0].deviceId).toBe('device-A')
    layer.destroy()
  })
})
