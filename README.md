# 青Word转PDF

微信小程序 Word 转 PDF 工具，支持从聊天记录选择 DOC/DOCX 文件、预览与分享结果、转换记录管理，以及 Word 正文的简单文字编辑。

转换服务通过 ONLYOFFICE Docs 处理文档，并可在部分失败场景使用 LibreOffice 作为备用引擎。转换结果可能存在字体替换或分页差异，请预览核对。

## 界面预览

以下为小程序实际运行截图，点击图片可查看原图。

<table>
  <tr>
    <th width="50%">首页 · 选择文档与转换引擎</th>
    <th width="50%">转换中 · 任务进度</th>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/home.jpg"><img src="docs/screenshots/home.jpg" alt="青Word转PDF首页，展示转换方式、引擎选择和文档入口" width="300"></a></td>
    <td align="center"><a href="docs/screenshots/converting.png"><img src="docs/screenshots/converting.png" alt="Word转PDF任务进行中，展示文件信息、进度条和转换步骤" width="300"></a></td>
  </tr>
  <tr>
    <th>转换完成 · 预览与分享</th>
    <th>转换记录 · 空状态</th>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/conversion-success.png"><img src="docs/screenshots/conversion-success.png" alt="转换完成页面，展示PDF预览、发送到聊天和下载入口" width="300"></a></td>
    <td align="center"><a href="docs/screenshots/history.png"><img src="docs/screenshots/history.png" alt="转换记录页面，展示暂无记录时的界面和转换入口" width="300"></a></td>
  </tr>
</table>

## 目录

- `miniprogram/`：微信小程序前端。
- `cloudfunctions/`：转换、记录与清理云函数。
- `converter-service/`：Node.js 转换服务及文档处理工具。
- `deployment/`：云端数据库、存储配置和 ONLYOFFICE 服务构建目录。
- `tests/`：服务、云函数、小程序与文档布局测试。

## 本地检查

需要 Node.js 20 或更新版本。转换服务和各云函数分别有独立依赖，可在对应目录运行 `npm ci`。然后在项目根目录运行：

```sh
npm run check
npm test
```

完整测试还需要 Python、LibreOffice、UNO、Poppler 以及符合测试要求的字体。排版测试的环境和限制见 `tests/fixtures/README.md`。

## 配置与部署

1. 在微信开发者工具中导入项目，将 `project.config.json` 中的 `touristappid` 改为自己的小程序 AppID。
2. 在 `miniprogram/config.js` 中填写自己的 CloudBase 环境 ID，部署 `api`、`convert` 和 `cleanExpired` 云函数，并按需设置数据库、存储权限和定时清理。
3. 部署 ONLYOFFICE Docs 与 `converter-service`，为转换服务设置 `DEFAULT_ENGINE=x2t`、`ENABLED_ENGINES=x2t,libreoffice`、`ONLYOFFICE_DOCS_URL`、`ONLYOFFICE_SOURCE_BASE_URL`、`ONLYOFFICE_JWT_SECRET` 和 `CONVERTER_TOKEN`。ONLYOFFICE 的 `JWT_SECRET` 与转换服务的 `ONLYOFFICE_JWT_SECRET` 应一致。
4. 在相关云函数中配置转换服务地址和令牌，保留密钥在环境变量或密钥管理中，不要提交到仓库。服务需要相互访问并按实际环境配置公网 HTTPS。

ONLYOFFICE 源文件临时访问凭据保存在转换服务进程内，多实例部署前需要解决请求路由或共享状态问题。

## 字体和许可

本仓库不包含原部署包中的专有字体或大型部署 ZIP。转换服务 Dockerfile 安装了开源替代字体，也保留 `converter-service/fonts/` 作为可选字体目录。自行添加字体前应确认许可，包括云端使用和分发权限。ONLYOFFICE Docs 的许可义务见 `converter-service/x2t/LICENSE-NOTICE.md`；其他第三方软件遵循各自许可。本仓库未声明项目代码的开源许可证。
