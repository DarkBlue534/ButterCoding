# 示例：外部归档客户端

`archive-client.mjs` 演示如何用本机 HTTP 把目录走完：

```
只读预检 → 明确确认入库 → 新版本进入「新游戏资料审核」
```

它只使用 Node.js 标准库，不依赖任何模型或代理。完整说明见 [`docs/外部归档接入.md`](../docs/外部归档接入.md)。

## 用合成目录试跑

1. 启动 `启动 ButterCoding.cmd`，记下窗口里的 `http://127.0.0.1:<端口>/`。
2. 建两个**空演示目录**（也可放任意占位文件；平台只扫描结构，不运行它们）：

```powershell
New-Item -ItemType Directory -Force E:\DemoLibrary,E:\DemoIncoming\示例游戏A,E:\DemoIncoming\示例游戏B | Out-Null
```

3. 预检：

```powershell
runtime\node.exe examples\archive-client.mjs --origin http://127.0.0.1:<端口> `
  --root "E:\DemoLibrary" --path "E:\DemoIncoming\示例游戏A" --add-root
```

4. 确认后入库：

```powershell
runtime\node.exe examples\archive-client.mjs --origin http://127.0.0.1:<端口> `
  --root "E:\DemoLibrary" --path "E:\DemoIncoming\示例游戏A" --confirm
```

5. 打开界面的「新游戏资料审核」，核对候选并自行决定是否应用。

说明：

- 目标目录必须在库根内；库根外的目录默认拒绝（平台不会自动搬动你的文件）。
- 有查重提示时，客户端默认停下；核对后需显式加 `--accept-duplicates`，同路径只会跳过、不覆盖。
- 预检和入库都不需要联网；不要用真实游戏或存档做第一次试跑。
