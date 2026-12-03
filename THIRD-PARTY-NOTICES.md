# 第三方许可说明

本仓库与发行包**不包含** MTool、Locale Emulator、游戏本体、存档或任何第三方游戏资源；相关工具需要你自行从官方渠道获取。

## 随发行包分发的组件

| 组件 | 用途 | 许可 | 位置 |
| --- | --- | --- | --- |
| Node.js v26.13.1（Windows x64） | 运行本地服务 | MIT 及其附带的第三方许可（见原始 LICENSE） | 发行包 `runtime\node.exe`、`runtime\LICENSE`（由构建脚本下载并校验） |
| OpenCC 简繁转换数据 | 中文字段转换 | Apache License 2.0 | `data\TSCharacters.txt`、`data\TSPhrases.txt`、`data\OpenCC-LICENSE.txt` |
| pinyin-data | 拼音首字母搜索 | MIT | `data\pinyin-initials.json`、`data\pinyin-data-LICENSE.txt` |
| 7-Zip Zstandard Edition（7-Zip ZS）26.05 / v1.5.7-R1，基于 7-Zip 26.05（mcmilk 改版） | 解压全 CG 存档压缩包，额外支持 LZ4、LZ5、Zstd、Lizard、Brotli、Fast LZMA2 等 | GNU LGPL + unRAR restriction；随包附加 codec 的 BSD/MIT 等许可见 `tools\7z\License.txt` 与上游项目 | 发行包 `tools\7z\7z.exe`、`tools\7z\7z.dll` |
| Zstandard / LZ4 / LZ5 / Lizard / Brotli / Fast LZMA2 codec | 7-Zip ZS 的附加压缩算法 | 各自上游开源许可证（BSD/MIT 等），见 <https://github.com/mcmilk/7-Zip-zstd> | 随 `7z.dll` 链接分发 |

Node.js 的完整许可见构建产物中的 `runtime\LICENSE`。这些数据只在本地读取，不会上传。

## 外部服务

- DLsite、Steam、VNDB、Bangumi 仅在你启用「联网资料查询」并触发检索时接收清理后的公开标题或作品编号；内容与条款归各自权利人。
- Brave Search 是可选的自带密钥服务；本仓库不包含密钥。
- MTool 是独立第三方工具，官方页面 <https://trs.mtool.app/release.php?lang=chs>。是否使用、如何配置由你决定；本仓库不附带也不分发 MTool。

## 本项目

ButterCoding 代码以 [MIT License](LICENSE) 发布。游戏名称、封面、商标归各自权利人；本仓库不包含这些内容。
