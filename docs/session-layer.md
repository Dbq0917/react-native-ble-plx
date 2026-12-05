# 多页面共享设备的会话层（BleSessionManager）

`react-native-ble-plx` 提供的是底层 `BleManager`：每次 `connectToDevice`、每次
`monitorCharacteristicForDevice` 都是一次独立的原生调用。手环应用里首页、详情页
各自连接同一台设备、各自订阅心率和电量时，就会出现四条具体的故障：

- 一台设备被开了多条连接，两个页面各持一份 `Device` 对象和对象池；
- 同一特征值被订阅多次，同一条通知在原生侧注册了多个监听，业务被处理两遍；
- 应用被系统杀掉后，内存里的订阅全部消失，重启后要用户重新点一遍；
- 断线重连的几秒里到达的值没有落点，页面状态断档，也没有状态通知；
- 会话存档写到一半被杀，重启后把半截 JSON 当成完整存档读入。

`src/session/` 在 `BleManager` 之上加了一层编排，把“连接”和“订阅”拆成两层，
再用一份按行写入的会话存档把意图持久化。它不替换 `BleManager`，可以注入已有的
`BleManager` 实例，也可以让它内部创建。

## 组成

| 文件 | 职责 |
| --- | --- |
| `src/session/BleSessionManager.js` | 门面：把连接层、订阅层、存档串成一条流水线，对外提供 `watch` / `subscribe` / `unsubscribe` / `restore` / `onStateChange` |
| `src/session/ConnectionLayer.js` | 连接层：每个设备 id 只保留一个连接条目；并发 `acquire` 合并到同一个进行中的 Promise；断连事件分类；指数退避重连 |
| `src/session/SubscriptionLayer.js` | 订阅层：按 `设备 id + 服务 UUID + 特征 UUID` 三元组只建一条原生监听，向多个页面监听器扇出；维护最新值快照和有界缓冲 |
| `src/session/SessionArchive.js` | JSON Lines 会话存档：逐行追加、逐行校验（含 CRC），坏尾行只丢弃那一行；订阅墓碑；快照压缩；兼容旧的单文档存档 |
| `src/session/storage.js` | `MemoryLineStorage`、`KeyValueLineStorage`（适配 AsyncStorage/MMKV 这类 `getItem/setItem`）、`createAsyncStorageLineStorage` |
| `src/session/FileLineStorage.js` | Node/测试用的文件行存储（追加写、临时文件 + rename 压缩），不从包入口导出，避免 RN 打包引入 `fs` |
| `src/session/keys.js`、`checksum.js`、`constants.js` | UUID 规范化与三元组 key、FNV-1a 校验、状态/来源常量 |

包入口 `src/index.js` 与 `src/index.d.ts` 已导出全部公开 API 和类型。

## 用法

在应用启动时创建一个单例。持久化存储建议传入 AsyncStorage 兼容对象；不传时用
内存存储，只适合测试。

```js
import { BleSessionManager, createAsyncStorageLineStorage } from 'react-native-ble-plx'
import AsyncStorage from '@react-native-async-storage/async-storage'

export const session = new BleSessionManager({
  // 不传 bleManager 时内部 new BleManager()；也可以传入带
  // restoreStateIdentifier / restoreStateFunction 的自己的 BleManager。
  storage: createAsyncStorageLineStorage(AsyncStorage),
  reconnect: { enabled: true, maxAttempts: 8, baseDelayMs: 400, maxDelayMs: 8000 }
})

// 应用启动、蓝牙可用后，照着存档把设备连回来并续订所有特征值。
await session.restore()

// 页面订阅：首页和详情页对同一三元组调用 watch，底层只有一条原生订阅。
const hrHandle = session.watch(
  'AA:BB:CC:DD:EE:FF',
  '180D',
  '2A37',
  (error, event) => {
    if (error) return console.warn(error)
    // event: { value(base64), source: 'notification' | 'read' | 'snapshot' | 'replay', ... }
    setHeartRate(decodeBase64(event.value))
  }
)

// 页面卸载只移除自己的监听器，不动共享订阅：
// hrHandle.remove()

// 用户明确关掉心率监测时，才删除持久意图并取消原生订阅：
await session.unsubscribe('AA:BB:CC:DD:EE:FF', '180D', '2A37')

// 所有页面都可以监听连接状态，断线/重连/恢复时更新 UI（如显示“重连中”）。
session.onStateChange(event => {
  // event.state: connecting | connected | disconnected | reconnecting | failed
  // event.type 还包括 session-ready、session-restored、session-error
  console.log(event.type, event.state, event.reason)
})
```

`watch` 是同步返回句柄的，句柄上的 `ready` Promise 在“共享连接建立 → 发现服务 →
原生订阅挂上 → 首次读值对账”整条设备流水线完成后 resolve；需要等待就绪可以用
`await session.subscribe(...)`，它返回同一个句柄。

## 四条故障是怎么被消掉的

**一台设备只认一条连接。** `ConnectionLayer` 为每个 deviceId 维护唯一条目，
`acquire` 发现已有 `connectPromise` 或重连 Promise 时直接等同一个结果；连接成功后
所有调用方拿到同一个条目和同一个 `Device` 对象。连接状态通过
`onStateChange` / `onDeviceState` 广播，页面不再靠自己猜。

**同一条通知只处理一回。** `SubscriptionLayer` 用规范化后的三元组 key 维护唯一的
原生 monitor（事务 id 每次武装唯一，重连换代）。原生回调里把 `Characteristic`
归一化成一个 `BleValueEvent`、更新一次最新值，再扇出给所有页面监听器。两个页面
各自收到一次是“各自的回调”，原生订阅和归一化处理都只有一次。后挂载的页面会立刻
收到 `source: 'snapshot'` 的最近值，不会看到空白。

**重启后订过的东西自己回来。** 每次 `watch` 一个新三元组都会向存档追加一条
`subscription` 记录；发现的服务追加 `service` 记录；`unsubscribe` 追加
`unsubscription` 墓碑。`restore()` 逐行重放得到当前期望集合，然后对每台设备执行
同一条流水线：共享连接 → 重新发现服务并补存 → 为每个期望三元组重新武装 monitor →
重放缓冲 → 对每个特征做一次读值对账。整个过程不需要用户再点订阅。换新的
`BleManager` 实例、共用同一份存储时同样成立。

**断线几秒的推送不白丢。** 收到 `disconnected` 状态后，该设备的所有 key 进入
offline：这期间进入订阅层的值（包括旧 monitor 尾部到达的通知和恢复前没有页面
监听的推送）进入每个 key 的有界环形缓冲（默认 50 条），同时更新最新值。重连并
重新武装后，缓冲按顺序以 `source: 'replay'` 投递给当前页面一次并清空；随后的首次
读值以 `source: 'read'` 补一次设备当前状态。页面因此能区分实时值、补放值和对账
读值，且每条缓冲只投递一次。连接状态事件让页面能展示断档/重连，而不是停在旧
界面。

**存档坏在半截不会被当成完整存档。** 存档是 JSON Lines：一行一条自包含记录
（`v/seq/ts/type` + 业务字段 + FNV-1a `crc`）。读取时逐行 `JSON.parse` 和校验：
进程被杀造成的半截尾行解析失败只计入 `discardedLines` 并跳过，前面的完整行照常
重放；CRC 不符的行同样只丢该行。`unsubscription` 墓碑保证删掉的订阅不会在重启
后复活；`compact()` 用 `meta + state` 两行快照重写存档，文件存储走临时文件 +
rename，KV 存储走一次 `setItem`。如果存档是更早的单 JSON 文档格式，`load()` 还有
legacy 导入兜底，老内容认得出来。

## 存储选择

- React Native 应用：传一个 AsyncStorage 兼容对象（`getItem/setItem`，返回
  Promise 或同步值都可以），用 `createAsyncStorageLineStorage(AsyncStorage)`；
  MMKV 也可以包一层 `getString/set` 适配成同样的接口。
- Node 脚本/测试：用 `src/session/FileLineStorage.js` 的 `FileLineStorage(path)`，
  它是真实的追加文件实现，测试里直接构造半截文件验证尾行丢弃。
- 纯单元测试：`MemoryLineStorage`。

所有存档写操作都经过 `SessionArchive` 内部的串行 Promise 链，并发订阅不会交错写行。

## 验证

会话层自带 30 个 Jest 用例，覆盖存档撕裂/校验/墓碑/压缩/legacy、连接合并与退避
重连、订阅去重扇出/快照/缓冲重放/换代、以及用仓库同款原生模块 mock 跑通的
“多页面共享”“重启恢复”“断线补放”“半截存档恢复”四条端到端链路：

```bash
# 会话层专用配置（把 react-native shim 掉，不依赖本机 babel 对 RN 源码的解析）
yarn jest --config jest.session.config.js

# 或用仓库标准配置只跑会话层测试
yarn jest --config jest.config.js __tests__/session
```

测试辅助在 `test-utils/ble-harness.js`，用 `__tests__/BleManager.js` 同样的方式
替换 `src/BleModule` 命名空间和 `NativeEventEmitter`。
