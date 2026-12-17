# 我的书架（my-bookshelf）

纯静态、手机优先的私人书架网站，托管在 GitHub Pages。没有后端、没有构建步骤、没有 CDN 和外部字体——库全部在仓库 `vendor/` 里，国内无 VPN 也能加载（`github.io` / `api.github.com` 本身偶尔慢，那是网络的事）。

- **实体书 / 电子书**两页签：封面墙、搜书名/作者/ISBN、按最近或书名排序。
- **详情与笔记**：实体书笔记页码必填，引用写成《书名》第X页；电子书笔记按章节引用，并明确标注「不是纸书页码」。可跨书搜笔记。
- **只读 / 编辑**：没有令牌就是只读；粘贴 GitHub 令牌后可增删改书、记笔记、导入电子书。
- **入库三路**：扫 ISBN 条码（ZXing 纯 JS，后置相机 1920×1080 连续对焦、取景裁剪约 10 次/秒解 EAN-13、闪光灯开关、拍照识别兜底；不依赖 iOS Safari 没有的 BarcodeDetector）、手输 ISBN 自动补全、手动填。
- **导入电子书文件夹**：选整个文件夹或多选文件，浏览器本地解析 EPUB（OPF 元数据 + 封面）、MOBI/AZW3（尽力读 PalmDB/EXTH）、PDF（文件名 + 待补全），去重预览确认后才写回。**书文件本身永远不上传**，只上传元数据和压缩后的封面小图。

## 数据怎么存

照 Kindle 家庭看板那套：数据是本仓库的 `data.json`，封面在 `covers/`。编辑凭 fine-grained 令牌经 `api.github.com` Contents API 写回（GET 拿 sha → PUT，UTF-8 base64；409 冲突时重新拉取、把本次变更重放到最新数据上合并、重试一次）。每次提交都会触发 `.github/workflows/pages.yml` 重新部署 Pages，约几分钟；保存完的当前页面已经是最新，不用等。批量导入封面是逐张串行提交，工作流用 `concurrency: cancel-in-progress` 让旧部署被新部署取消。

有令牌时页面优先经 API 拉仓库最新数据；无令牌读同目录 `data.json`（带 cache-bust）。

`data.json` 结构：

```json
{
  "version": 1,
  "updatedAt": "ISO 时间",
  "books": [{
    "id": 1, "type": "physical | ebook",
    "title": "", "author": "", "translator": "", "publisher": "",
    "publishYear": null, "isbn": "13 位", "pages": null,
    "cover": "covers/<id>.jpg", "coverUrl": "",
    "source": "", "purchaseDate": "", "purchasePriceYuan": null,
    "location": "", "locations": ["电子书多处位置"], "format": "EPUB",
    "status": "unread | reading | read | want | dropped",
    "rating": null, "remark": "",
    "editionConfirmed": true, "pendingEnrichment": false,
    "notes": [{
      "id": "", "page": null, "chapter": "",
      "excerpt": "", "note": "", "tags": [], "createdAt": ""
    }]
  }]
}
```

多出来的标量字段（如 `binding`、`language`）详情页有则显示；编辑时会保留未知字段，不会把别的工具写的数据抹掉。`assets/covers.b64.json` 若存在，部署时解码补齐 `covers/`，仓库里已有的同名实文件永远优先、不覆盖。

## 令牌创建（概要）

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token。
2. Repository access 只选 **`sandy6675/my-bookshelf`** 一个仓库。
3. Permissions 只给 **Contents: Read and write**，其余都不给。有效期按自己习惯选。
4. 生成后到书架网页「设置」粘贴一次。令牌只存这台设备浏览器 localStorage，不进源码、不发给第三方；换设备再粘一次。

注意：Kindle 家庭看板那枚令牌**不能复用**——它只授权了 `kindle-daily-board`，写不了这个仓库。书架要单独一枚。令牌原件自己收好，不要发进聊天或群里；怀疑泄露就去 GitHub 撤销重建。

## 第三方库（vendor/）

| 库 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| `@zxing/library`（`vendor/zxing.min.js`） | 0.23.0 | Apache-2.0（`vendor/LICENSE-zxing.txt`） | 纯 JS EAN-13 条码解码 |
| `jszip`（`vendor/jszip.min.js`） | 3.10.2 | MIT OR GPL-3.0-or-later（`vendor/LICENSE-jszip.md`） | 本地解析 EPUB |

均取自 npm 官方源 tarball 的 UMD/min 构建。

## 已知限制

- **ISBN 自动补全在纯前端查不全中文书。** 浏览器 CORS 实测：Google Books 放行（但国内网络多半不通、无 key 还可能 429 限流），Open Library 放行（中文书收录少）；豆瓣网页无 CORS 头、其移动接口对浏览器请求回 400，微信读书 CORS 只放行自家域名且要登录——这两个纯前端查不了。页面每源独立 6 秒超时、写清哪源没通，查不到/不全就标 `pendingEnrichment`「待 Muse 补全」，由 Muse 在服务端查豆瓣等补齐。绝不编字段。
- **扫码**要 HTTPS + 相机权限。条码两边要留一点白（静区被切掉 ZXing 会拒读），贴满框反而读不出；反光、太暗、条码本身印刷差时用拍照兜底或手输。闪光灯开关只在设备/浏览器支持 `torch` 时出现，iOS Safari 历来不支持网页闪光灯。
- **导入**：百度网盘网页端不能扫（浏览器拿不到网盘文件），先下载到电脑再导入，或把文件列表交给 Muse。PDF 不读正文元数据，只用文件名；MOBI/AZW3 的 EXTH 各家写法不一，读不出就退文件名。EPUB 元数据以文件自带为准，盗版/自制书常有错作者（如工具名）、无 ISBN，预览时扫一眼。无 ISBN 按书名+作者去重，同名不同版可能误判，预览可取消勾选。文件夹选择（`webkitdirectory`）在 iOS 上支持有限，手机上可用「多选文件」，整批导入建议在电脑做。
- **大批量导入**每张封面一次 GitHub 提交，几百本会慢、提交历史会长；建议分批。Contents API 写单个文件有大小上限，`data.json` 超 1MB 时读取已改走 blob 接口，但书目到几千本时应考虑拆分。
- 封面 `coverUrl` 指向 Google/Open Library 时，国内网络可能显示不出来，页面会退回书名占位块；重要封面应进仓库 `covers/`。
- 仓库若为公开，`data.json` 和书目笔记就是公开的——笔记里别写不想公开的内容。
