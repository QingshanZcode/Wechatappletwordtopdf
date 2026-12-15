<h1 align="center">青Word转PDF</h1>

<p align="center">一款微信小程序：从聊天中选择 Word 文档，按需修改正文，转成 PDF 后直接预览或发回聊天。</p>

<p align="center">
  <a href="#转换流程">转换流程</a> ·
  <a href="#文字编辑与转换记录">文字编辑与转换记录</a> ·
  <a href="#实现与测试">实现与测试</a> ·
  <a href="#配置与部署">配置与部署</a>
</p>

## 转换流程

以一份实验报告为例，下面是小程序的实际运行画面。点击截图可查看原图。

<table>
  <tr>
    <th width="27%">01 选文档</th>
    <th width="36%">02 查看进度</th>
    <th width="37%">03 预览与分享</th>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/home.jpg"><img src="docs/screenshots/home.jpg" width="176" alt="首页：选择标准 PDF 和 LibreOffice，从微信聊天选取 Word 文档"></a></td>
    <td align="center"><a href="docs/screenshots/converting.png"><img src="docs/screenshots/converting.png" width="249" alt="实验报告已上传，正在提交转换任务，阶段进度为 10%"></a></td>
    <td align="center"><a href="docs/screenshots/conversion-success.png"><img src="docs/screenshots/conversion-success.png" width="250" alt="实验报告转换完成，显示文件大小、用时、版式提醒和预览分享入口"></a></td>
  </tr>
  <tr>
    <td valign="top">从聊天选取 <strong>DOC / DOCX</strong>，单文件最大 10 MB。可切换标准版和图片版 PDF。</td>
    <td valign="top">文件名和大小始终可见。图中<strong>上传已完成</strong>，当前正在提交任务，底部步骤条标出所处阶段。</td>
    <td valign="top">本次生成的 PDF 为 <strong>338.7 KB</strong>，用时 <strong>17.8 秒</strong>。部分版式检查未完成，页面提示先预览再转发。</td>
  </tr>
  <tr>
    <td align="center"><a href="miniprogram/utils/options.js">转换选项</a></td>
    <td align="center"><a href="miniprogram/pages/index/index.js">进度与任务恢复</a></td>
    <td align="center"><a href="miniprogram/utils/quality.js">版式提示逻辑</a></td>
  </tr>
</table>

### 进度条里的 51% 是怎么算的？

<p align="center">
  <a href="docs/screenshots/progress.jpg"><img src="docs/screenshots/progress.jpg" width="460" alt="转换进度条特写：正在转换为 PDF，显示 51%"></a>
</p>

上传时，进度来自微信的上传回调。转换时，引擎不返回已处理的页数，小程序根据云端阶段和耗时估算进度：从 **35%** 起，每秒增加 2 个百分点，8 秒后显示 **51%**。进度到 **85%** 就会停下来，等云端开始保存文件再继续。

## 文字编辑与转换记录

<table>
  <tr>
    <th width="50%">转换前 · 修改 Word 正文</th>
    <th width="50%">转换后 · 管理最近 7 天的 PDF</th>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/editor.png"><img src="docs/screenshots/editor.png" width="242" alt="Word 文字编辑页：共 126 个段落，底部提供查找和替换输入框"></a></td>
    <td align="center"><a href="docs/screenshots/history.png"><img src="docs/screenshots/history.png" width="242" alt="转换记录为空时，页面提供「去转换一个」按钮返回首页"></a></td>
  </tr>
  <tr>
    <td valign="top"><strong>批量改字。</strong>图中的文档有 126 个段落，<a href="miniprogram/pages/edit/edit.js">编辑页</a>每次最多渲染 40 段。替换前先确认匹配数量，保存时只提交改动的段落，可导出 DOCX 或直接转 PDF。</td>
    <td valign="top"><strong>找回文件。</strong>图中还没有记录，可直接返回首页选文档。有记录时，点文件名即可预览，左滑可转发、复制临时链接或删除。<a href="miniprogram/pages/history/history.js">记录页</a>会区分横向滑动和纵向滚动，避免误触。</td>
  </tr>
</table>

## 实现与测试

项目由[微信原生小程序](miniprogram/)、[云开发函数](cloudfunctions/)和 [Node.js 转换服务](converter-service/)组成。前端负责选文件和展示状态，云函数管理任务与文件，转换服务负责处理文档。

| 实际场景 | 实现方式 | 相关测试 |
| --- | --- | --- |
| 提交后网络中断 | 本地保存请求 ID，重新打开时向[云端查询任务](cloudfunctions/api/index.js)，找回已有结果，避免重复提交。 | [状态查询与恢复](tests/conversion-status.test.js) |
| 转换引擎不可用 | 自动模式优先使用 ONLYOFFICE Docs；部分失败可由 [LibreOffice 接手](converter-service/server.js)，结果页会提示核对版式。 | [引擎切换与提示](tests/quality.test.js) |
| Word 中有表格或只读内容 | [正文处理模块](converter-service/docx-text.py)跳过表格段落，拒绝修改只读内容。跨格式段落修改后沿用首个文字块的格式。 | [段落提取与写回](tests/docx-text.test.js) |

标准 PDF 可保留可搜索的文字；图片版将每页转成图片，文字不能直接选中或搜索。两种模式都可能因字体替换产生分页差异，正式发送前请预览核对。

## 本地检查

需要 Node.js 20 或更新版本。转换服务和各云函数分别有独立依赖，可在对应目录运行 `npm ci`。然后在项目根目录运行：

```sh
npm run check
npm test
```

完整测试还需要 Python、LibreOffice、UNO、Poppler 以及符合测试要求的字体。详见[排版测试的环境和限制](tests/fixtures/README.md)。

## 配置与部署

1. 在微信开发者工具中导入项目，将 [project.config.json](project.config.json) 中的 `touristappid` 改为自己的小程序 AppID。
2. 在 [miniprogram/config.js](miniprogram/config.js) 中填写自己的 CloudBase 环境 ID，部署 `api`、`convert` 和 `cleanExpired` 云函数，并按需设置[数据库、存储权限](deployment/)和[定时清理](cloudfunctions/cleanExpired/)。
3. 部署 ONLYOFFICE Docs 与 `converter-service`，为转换服务设置 `DEFAULT_ENGINE=x2t`、`ENABLED_ENGINES=x2t,libreoffice`、`ONLYOFFICE_DOCS_URL`、`ONLYOFFICE_SOURCE_BASE_URL`、`ONLYOFFICE_JWT_SECRET` 和 `CONVERTER_TOKEN`。ONLYOFFICE 的 `JWT_SECRET` 与转换服务的 `ONLYOFFICE_JWT_SECRET` 应一致。
4. 在相关云函数中配置转换服务地址和令牌，保留密钥在环境变量或密钥管理中，不要提交到仓库。服务需要相互访问并按实际环境配置公网 HTTPS。

ONLYOFFICE 源文件临时访问凭据保存在转换服务进程内，多实例部署前需要解决请求路由或共享状态问题。

## 字体和许可

本仓库不包含原部署包中的专有字体或大型部署 ZIP。转换服务 Dockerfile 安装了开源替代字体，也保留 `converter-service/fonts/` 作为可选字体目录。自行添加字体前应确认许可，包括云端使用和分发权限。ONLYOFFICE Docs 的许可义务见 `converter-service/x2t/LICENSE-NOTICE.md`；其他第三方软件遵循各自许可。本仓库未声明项目代码的开源许可证。
