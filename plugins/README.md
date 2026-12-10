# 映想插件市场

插件目录与桌面更新索引由同一个 `imagine-releases` 仓库独立维护。映想侧栏「插件中心」可安装、更新或卸载插件；也可下载官方 `.demon` 制品后离线导入已知版本。Windows x64 插件各自包含所需转换引擎，安装完成即可处理支持格式，无需另装软件、修改 `PATH` 或在首次转换时下载组件。引擎不打进映想主程序或安装器；插件独立按需安装。转换在本机执行，不上传文件；原文件不修改，同名输出自动加编号。

| 插件 | 转换能力 | 内置引擎 |
| --- | --- | --- |
| 文档格式转换 | 文字型 PDF → DOCX；DOC/DOCX/ODT/RTF/TXT、XLS/XLSX/ODS/CSV、PPT/PPTX/ODP 各组内互转及导出 PDF | LibreOffice、CPython + pdf2docx |
| 图片格式转换 | JPEG、PNG、WebP、BMP、TIFF、GIF、ICO 互转；CR2/CR3 显影为 JPG、PNG 或 TIFF | ImageMagick、LibRaw（1.2.0 起） |

1.0.0 描述符仅声明插件能力，不包含转换引擎。只有目录收录了经验证的运行时制品，客户端才会提供在线安装；否则显示「暂不可在线安装」。

## 插件协议与发布

`plugins/packages/<id>/<version>.demon` 是 UTF-8 JSON 描述符。`schema: 1` 包含 `id`、`version`、`name`、`description`、`category` 和 `routes`；`schema: 2` 额外包含 `runtime: {size, sha256}`，分别为官方运行时制品的精确字节数与小写 SHA-256。ZIP 制品不写 `runtime.format`；TAR.XZ 制品写 `"format": "tar.xz"`。每条路由通过宿主支持的 `engine`、`inputs`、`outputs` 声明转换能力，不包含脚本、命令或下载地址。目录使用 `node plugins/build-index.mjs` 生成，并用 `node plugins/build-index.mjs --check` 校验；已发布的描述符和制品不得覆盖。

正式安装索引由 `main` 的 `plugins/packages/` 生成；尚无已验证公开附件的候选描述符留在 `plugins/unreleased/`，不进入安装索引。完整 `.demon` 附件的 Release 标签为 `<id>-v<version>`，附件名为 `<id>-<version>-windows-x64.demon`；例如在 `image-converter-v1.1.0` 标签下发布 `image-converter-1.1.0-windows-x64.demon`。插件 Release 不得标记为仓库 Latest，以免覆盖桌面正式版的 Latest Release。

完整 `.demon` 制品与同扩展名的 JSON 描述符不同。归档根目录只有 `plugin.json`（同版本的 schema 1 清单）、`THIRD-PARTY.txt`、`runtime/`。宿主从受信索引或内置离线描述符读取大小和 SHA-256，验证后才解压。

| 类别 | `runtime/` 内的入口 |
| --- | --- |
| 文档 | `libreoffice/program/soffice.com`（同目录的 `soffice.bin` 及 x64 CRT）、`pdf2docx/python.exe` |
| 图片 1.2.0 起 | `imagemagick/magick.exe`（配置文件同目录）、`libraw/dcraw_emu.exe`（含 app-local CRT）；早期包使用 `rawtherapee/rawtherapee-cli.exe` |

Python 是 3.13 x64 嵌入版。`python313._pth` 指向私有标准库和 `./Lib/site-packages`，不启用系统 `site`；宿主以 `python.exe -B -I -m pdf2docx.main convert <输入> <输出>` 调用。

## 插件定价契约

发布者在 `plugins/packages/<id>/pricing.json` 单独声明计费契约，不改动已发布的 `.demon` 描述符或运行时制品，也不把价格写入 `index.json`。同一插件 ID 的各版本共享该契约；插件版本与定价修订号独立，同类别的其他 ID 不继承该定价。没有此文件的第三方插件仍可进入安装索引；平台审核收录后，运营可为该 ID 设置每个输入文件的单价。未设置时不可报价，并非免费。

例如，`image-converter` 的契约为：

```json
{
  "schema": 1,
  "revision": 2,
  "model": "per_unit",
  "currency": "points",
  "unit": "image",
  "rate": { "source": "fixed", "unit_points": 10 }
}
```

- 文件须为无 BOM 的 UTF-8、LF，最多 2 KiB。字段均必填，不允许额外字段。`schema` 为 `1`，`model` 为 `per_unit`，`currency` 为 `points`；`revision` 为 1–2147483647 的整数。
- `unit` 可为 `image`、`document` 或 `file`；前两者必须与该 ID 所有描述符的 `category` 一致，`file` 不限类别。每个单位都是一个选中的输入文件，不按页数、输出数量或结果计费。
- `fixed` 必须提供 1–2147483647 的整数 `unit_points`，作为发布者默认价；`operator` 只写 `"rate": { "source": "operator" }`，不提供默认金额。平台运营为已收录的第三方 ID 独立设置单价后，该价格优先于发布者默认价，不回写仓库。按 **1 元 = 100 积分**，内置 `image-converter` 的单价锁定为 **10 积分/张（0.10 元）**，只能暂停或恢复接单；内置 `document-converter` 按份使用运营定价。
- 报价不扣费。用户明确确认报价后，服务端按确认的输入数量扣费，桌面端在服务端确认结算后才开始本机转换。不会上传文件；本机转换失败不会自动退款，扣费结果未知时应查询或重试原请求，不新建扣费单。
- 首次发布使用 `revision: 1`。已经发布的计费契约有内容变更（包括恢复旧值）时，必须使用大于上一已发布契约的修订号，不得复用或回退；仅调整 `operator` 的运营费率或升级制品不必修改契约。在仓库根目录运行 `node plugins/build-index.mjs`，提交源文件和按插件 ID 生成的 `plugins/pricing-index.json`；提交前用 `node plugins/build-index.mjs --check` 校验两个索引。可用 `node --test plugins/build-index.test.mjs` 运行独立的契约用例。
- 定价目录交由平台审核和发布后才能用于新报价；服务端使用自己的可信目录和运营配置，客户端的目录仅供参考，不能提供或覆盖费率。导入制品、声明价格或使用同一类别都不会使第三方插件自动获得计费授权。

接入平台时，以设备 Bearer 凭据访问 `GET /platform/v1/conversions/plugin-prices`，一次读取各 ID 的 `unit`、生效 `unit_points` 和 `accepting_orders`，不创建订单。单插件接口 `GET /platform/v1/conversions/plugins/<id>/pricing` 还返回原始 `pricing` 声明；它是发布者规则，不一定等于生效价，旧插件也可能没有该声明。`POST` 同一插件路径前缀下的 `/quotes` 只传 `{"count":2}`（1–10），向用户展示返回的单价、总额和有效期。只有用户确认后才向 `/orders` 发送 `quote_id`、稳定的 `request_id` 和 `consent:true`；`201` 表示已全额结算，`202` 表示待确认。不要发送价格、文件或本机路径。

## 本地构建 Windows x64 制品

在 Windows x64 上使用 64 位 PowerShell 5.1、系统自带的 `tar.exe`、`expand.exe` 和 Windows Installer，建议在短路径、非管理员账户下构建，并预留数 GiB 磁盘空间。脚本只使用 `engine-sources.json` 内锁定的官方档案和 wheel；从缓存读取的文件也必须通过 SHA-256 校验。LibreOffice 使用 MSI 管理提取，不安装到系统；x64 CRT 从同一份 MSI 提取并放在 `libreoffice/program/` 中，另把 PyMuPDF 所需的 `msvcp140.dll` 放到 `pdf2docx/python.exe` 同目录。

图片插件独立构建：ImageMagick 和 LibRaw 使用锁定的官方 Microsoft VC++ x64 再发行包中的 DLL。构建校验安装包和 DLL 的 SHA-256 与 Microsoft 签名，不运行安装包，也不读取系统或文档插件的运行时。

图片 1.2.0 将 RawTherapee 替换为 LibRaw，继续使用 ZIP/Deflate，完整包上限 30 MiB。普通图片转换不变；RAW 显影不再使用旧版的 DCP 相机配置，曝光和色彩可能不同。

文档 1.1.2 采用 TAR.XZ，保留原转换引擎、字体和转换格式；重打包补齐 PyMuPDF 的 AGPL 全文，并剔除转换无需的 lxml ISO Schematron 模块。离线构建时，缓存还需要 `engine-sources.json` 固定版本及摘要的 PyMuPDF 源码包，用于提取许可文本。旧版 ZIP 仍可离线导入。先交付支持对应引擎和归档格式的桌面版，再公布新版插件目录；旧客户端不能安装它不支持的制品。

```powershell
# 从 imagine-releases 仓库根目录运行
Set-Location .\plugins
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build-runtime.ps1
# 使用已有缓存，不下载制品；可用 -Category image 或 document 单独构建
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build-runtime.ps1 `
  -Offline -CachePath ..\..\imagine-tool\.engine-cache
```

`-Offline` 禁止脚本下载制品；图片构建仍要求 Windows 能验证 Microsoft Authenticode 信任链。

默认缓存和输出为 `plugins/.engine-cache/` 和 `plugins/dist/`，均不提交。可用 `-OutputPath` 指定空的本地输出目录。已有同名制品或元数据时不会覆盖。成功后，每类各生成一个完整 `.demon` 和一个 `<id>-<version>.metadata.json`（schema 2 描述符）；脚本不会修改 `plugins/packages/`、`plugins/index.json`，也不会上传任何内容。

## 公开发布前

本地制备不等于有权公开再分发。请按 `THIRD-PARTY.txt` 逐项核实许可：保留上游许可、版权及归属声明；为 PyMuPDF/MuPDF 的 AGPL、LibRaw 或旧版 RawTherapee 等适用组件按许可提供该二进制版本的完整对应源码和必要构建材料（包括适用的捆绑库）；核实 Microsoft CRT、OpenMP 及其他原生依赖的再分发权利。上游项目链接本身不是源码提供或授权的保证。

先确认兼容的 Windows x64 桌面版已公开。用没有预装转换引擎的隔离 Windows 环境验证候选包的解压、本机转换和导入。新版的 ZIP/LibRaw 或 TAR.XZ 支持需与已发布桌面版核对；生产客户端在市场收录前不信任新候选描述符，预发布验收用同版本的隔离测试环境和可信候选目录，不提前改正式索引。公开后再用已发布客户端刷新插件中心，实测在线安装、离线导入和代表性转换。

## GitHub Actions 发布流程

1. **仓库一次性配置。** 工作流合入 `main` 后，在 **Settings → Environments** 创建 `plugin-release-approval`。在 **Required reviewers** 添加能独立核验许可和桌面兼容性的个人协作者（草稿需要仓库写权限）；启用 **Prevent self-review**，禁用管理员跳过保护规则。**Deployment branches and tags** 选 **Selected branches and tags**，只加 `main` 的 **Branch** 规则，不添加 tag。至少一位审核人不是触发者。流程使用内置 `GITHUB_TOKEN`，无需配置长期令牌；仓库策略需允许该令牌读取环境审批、创建 Release 草稿和提交插件目录到 `main`，不要关闭分支保护来重试。
2. **只构建验包。** 到 **Actions → Plugin release → Run workflow**，分支选 `main`，`category` 选 `image` 或 `document`，`mode` 保持 `validate`。Windows x64 runner 检查完整 `.demon`、精确字节数、SHA-256 及目录生成，不上传附件或 Actions artifact，不修改市场。候选版本由 `runtime-versions.json` 指定。也可在本地验证已构建的制品：`node scripts/plugin-release.mjs validate image`（在仓库根目录运行，文档改用 `document`）。
3. **申请公开发布。** 确认有权暂存制品后，在同一入口选 `publish`，填写 `desktop_version`（已公开的稳定版本）和两个公开 HTTPS 证据链接：`license_evidence`（再分发核验、适用组件的完整对应源码及构建材料）、`compatibility_evidence`（桌面兼容性验收）。工作流只上传**未发布草稿**，不创建 Actions artifact。审核人从草稿下载验收，在兼容性记录中写明本次制品的 SHA-256；在 **Run summary** 核对摘要与两项证据，再到同一 run 的 **Review deployments** 批准 `plugin-release-approval`。工作流核实批准来自独立配置审核人，并拒绝该环境的任何拒绝记录；有一项未核实就不批准。
4. **自动上架。** 审批通过才公开 `<id>-v<version>` 的独立 Release，不设为 Latest。`build-index.mjs` 在临时目录验证拟上架的描述符和索引；流程从客户端使用的 URL 匿名下载 `<id>-<version>-windows-x64.demon`，核对精确字节数和 SHA-256，通过后才将描述符与安装索引一次提交到 `main`。不改 `updates.json`、`pricing.json` 或 `pricing-index.json`。随后用户刷新插件中心即可从正式索引安装，无需手动导入。两类插件分别运行；第一类上架后再从新的 `main` 触发第二类。

本地回归（从仓库根目录执行）：`node --test scripts/plugin-release.test.mjs plugins/build-index.test.mjs`。发布状态、审批身份、字节数和 SHA-256 失败路径通过隔离的模拟响应验证，不调用线上发布 API。

**失败处理：** 构建、审批或校验失败不会更新目录。正式发布只接受新发起的运行，不用 **Re-run jobs**，以免复用历史审批。上传中断、草稿校验失败或 `main` 变更导致草稿过期时，先核查日志；确认仍是未公开的废弃草稿后才删除草稿，再从当前 `main` 发起。若 Release 已公开但匿名校验或目录提交失败，不删除或覆盖附件：先排查下载或 `main` 提交权限，使用相同版本和证据重新发起审批，校验通过后只补目录；若制品本身不符，发布更高版本。不要重压缩制品、复用旧摘要，或把二进制、缓存和发布凭据提交进 Git。
