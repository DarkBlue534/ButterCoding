# 第三方许可说明

本仓库与发行包**不包含** MTool、Locale Emulator、游戏本体、存档或任何第三方游戏资源；相关工具需要你自行从官方渠道获取。

## 随发行包分发的组件

| 组件 | 用途 | 许可 | 位置 |
| --- | --- | --- | --- |
| Node.js v26.13.1（Windows x64） | 运行本地服务 | MIT 及其附带的第三方许可（见原始 LICENSE） | 发行包 `runtime\node.exe`、`runtime\LICENSE`（由构建脚本下载并校验） |
| OpenCC 简繁转换数据 | 中文字段转换 | Apache License 2.0 | `data\TSCharacters.txt`、`data\TSPhrases.txt`、`data\OpenCC-LICENSE.txt` |
| pinyin-data | 拼音首字母搜索 | MIT | `data\pinyin-initials.json`、`data\pinyin-data-LICENSE.txt` |
| 7-Zip | 解压全CG存档压缩包 | GNU LGPL + unRAR restriction（见 `tools\7z\License.txt`） | 发行包 `tools\7z\7z.exe`、`tools\7z\7z.dll` |

Node.js 的完整许可见构建产物中的 `runtime\LICENSE`。这些数据只在本地读取，不会上传。

## 外部服务

- DLsite、Steam、VNDB、Bangumi 仅在你启用「联网资料查询」并触发检索时接收清理后的公开标题或作品编号；内容与条款归各自权利人。
- Brave Search 是可选的自带密钥服务；本仓库不包含密钥。
- MTool 是独立第三方工具，官方页面 <https://trs.mtool.app/release.php?lang=chs>。是否使用、如何配置由你决定；本仓库不附带也不分发 MTool。

## 本项目

ButterCoding 代码以 [MIT License](LICENSE) 发布。游戏名称、封面、商标归各自权利人；本仓库不包含这些内容。
