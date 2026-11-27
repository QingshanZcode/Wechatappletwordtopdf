青 Word 转 PDF：ONLYOFFICE Docs 独立云托管服务

服务名称建议：onlyoffice-docs

部署方式：
1. 在 CloudBase Run 新建服务。
2. 选择“上传代码包”并上传本目录压缩包。
3. 构建端口填写 80。
4. 开启公网访问。
5. 建议资源至少 4GB 内存、40GB 磁盘。

服务环境变量：
JWT_ENABLED=true
JWT_SECRET=请替换为至少32位随机密钥

部署成功后，用服务公网 HTTPS 域名设置：
ONLYOFFICE_DOCS_URL=https://onlyoffice-docs的公网域名

注意：
- 该包只包含 Dockerfile，云端构建时会拉取官方 ONLYOFFICE 镜像。
- 不要把真实 JWT_SECRET 写入压缩包。
- ONLYOFFICE_DOCS_URL 指向本服务；ONLYOFFICE_SOURCE_BASE_URL 仍指向 word-converter 服务。
- 如果 CloudBase 无法从 Docker Hub 构建，请先将 onlyoffice/documentserver 镜像同步到腾讯云容器镜像服务，再使用“拉取镜像”部署。
