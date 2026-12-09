# 展签来源复核台

离线检查采用合成资料的展位、样品、准用范围与展签。在展会上可用于归档演示。样例不表示真实产品、许可或认证。

```sh
npm ci
npm run build
npm test
npm run acceptance
npm start -- encode --scope samples/scope.json --entries samples/entries.json --output /tmp/exhibit.seq
npm start -- review --scope samples/scope.json --file /tmp/exhibit.seq --request samples/request.json
```

源文件采用 UTF-8 JSON 文本序列。每条以 ASCII RS（0x1e）开头，紧接 JSON 对象，外部以 LF 结束。允许对象内部换行。原文范围是从零起算的半开区间。外层对象严格解析，重复键、无效文字、序列中断保留源位置，单条最大 64 KiB。

批次由 open、样品或撤样记录、seal 或 abandon 组成。封口计数须与实际记录一致；未封口的材料不能加入台账。新批次日期按已确认收件顺序递增或相等，来源版次递增。重传的内容需与已接收批次相同。样品记录注明来源、展位、产区、批号、重量及约定的多语称谓。只有合法来件才能生成展卡，撤样不擦除历史依据。

可用 `compare --widths 1,83,4096` 复算不同读取边界。`inspect --salvage yes` 排查坏尾，不能用于正式签样。`seal` 将完整展签保存到新路径，`verify` 可核对原输入和原许可。查样品用 `lot`，按源字节反查用 `locate`。收件清单通过 `receiving` 核对，均匹配时使用 `close-receiving` 留档。盘点用 `reconcile`，按日期对照及现场查询可使用 `changes`、`tour` 等，运行 `npm start -- --help` 查看命令。

## 分装与合并办结

第一场展示已经领过展签的份额继续保留原凭证；剩下的茶随实际包装分装移动，部分小包装再与随另一批来件送到的茶合并。分装和合并在展签台用独立的分装说明序列办结，格式与来件序列相同（RS + JSON + LF），批次由 `pack-open`、`claim` / `split` / `merge` 记录、`pack-seal` 组成，封口计数须一致。整项操作封口确认前，新包装没有可领取份额，母样余额也不提前扣减；坏尾或校验失败时 `pack --salvage yes` 只给出诊断，已封口批次不受影响。

- `claim` 登记第一场已领展签覆盖的净重、语种与称谓，必须与原样品登记的称谓一致；该份额冻结在原始来件凭证上，不再参与分装，也不会在新视图里重复发签。
- `split` 指定一个母样坐标和若干新包装（编号、展位、净重、可选称谓）。各新包装重量之和不得超过母样扣除已领、已移出后的余额；每个新包装都保留它具体涉及的原来件分量与凭证哈希。
- `merge` 把两个以上来源节点的分量合成一个合并样，各分量之和必须等于合并样净重。只有全部来源能核对为 Scope 中同一产区、同一可用称谓时，合并样才为 `verified` 并取得规范多语称谓；`check:"pending"`（来源仍在核查）或称谓不一致时记为 `checking` / `mismatch`，称谓留空，不能继承任何一份原料的称谓，只能进入 hold。

`pack` 结算并返回每个母样与包装的 `registered` / `claimed` / `movedOut` / `available` 余额、组成出处链和批次回执；`balanceDigest` 只覆盖余额与结构出处（不含分装文件自身字节位置），所以同一分装说明重新发送（流内重复批次第二次记 `duplicate`，余额只计一次）或用 `pack-compare --widths 1,83,4096` 换分块读入，余额指纹与每个新包装涉及的原来件清单都相同。`pack-review` 给出展签台当前可领视图：母样只显示剩余余额，已移入包装的重量从母样扣除，中间包装若已全部并入合并样也不再计可领重量，杜绝同一份重量在母样和子样重复展示。`pack-seal` 生成绑定原始来件、分装说明与 Scope 摘要的 schema 2 展签回执，`pack-verify` 可复算验证。不带 `--instructions` 的旧 `review` / `seal` / `verify` 语义完全不变，第一场旧展签仍按原始来件文件查询和验证；`review` 与 `seal` 也接受可选的 `--instructions` 直接切换到办结视图。

```sh
npm start -- encode --scope samples/scope.json --entries samples/pack-source.json --output /tmp/pack-source.seq
npm start -- pack-encode --scope samples/scope.json --entries samples/pack-entries.json --output /tmp/pack.seq
npm start -- pack --scope samples/scope.json --file /tmp/pack-source.seq --instructions /tmp/pack.seq
npm start -- pack-compare --scope samples/scope.json --file /tmp/pack-source.seq --instructions /tmp/pack.seq --widths 1,83,4096
npm start -- pack-review --scope samples/scope.json --file /tmp/pack-source.seq --instructions /tmp/pack.seq --request samples/pack-request.json --chunk 1
npm start -- pack-seal --scope samples/scope.json --file /tmp/pack-source.seq --instructions /tmp/pack.seq --request samples/pack-request.json --output /tmp/pack-cards.json
npm start -- pack-verify --scope samples/scope.json --file /tmp/pack-source.seq --instructions /tmp/pack.seq --certificate /tmp/pack-cards.json
```

`samples/pack-source.json` 是叙事中的原始来件：Board 机构 Main 展位 Hill 产区「山岚茶」T1 3000g（第一场的一罐茶），以及 2026-12-09 第二批次的 T2 1200g、T3 700g。`samples/pack-entries.json` 中 T1 的 1000g 已凭旧展签领取（`claim`），其余 2000g 分成 T1-A 900g、T1-B 1100g；T1-A 与 T2 合并为 MH-01 2100g，两个来源核对为同一可用称谓，可领「山岚茶」展签；T1-B 与 T3 合成的 MH-02 1800g 标记 `check:"pending"`，来源仍在核查，只登记余额与出处，不发签、不继承称谓。

