# 第三方说明

本仓库对智序 CRM 原创内容采用 [免费自用及同许可公开条款](LICENSE)。以下组件及其上游依赖保留各自的版权和许可。原项目限制仅适用于权利人有权许可的内容。

- Web 服务和桌面客户端使用 Next.js、React、Electron、Drizzle、node-postgres、ImapFlow、PostalMime、Nodemailer 等。精确版本、来源和部分许可标识见 [package-lock.json](package-lock.json)。完整条款以各组件随附的 LICENSE、COPYING 和 NOTICE 文件为准。
- Rust 数据引擎依赖见 [Cargo.lock](native/zhixu-data/Cargo.lock) 和 [第三方声明](native/zhixu-data/THIRD-PARTY-NOTICES.txt)。更换目标平台或构建选项时可能需要补充声明。
- 分发二进制时还需核对实际随包的 Electron、Chromium、Node.js、PostgreSQL、图像处理库、系统运行时、字体与其他组件的授权、署名及相应源码提供义务。可使用 scripts/local-package-notices.mjs 辅助检查。此源码仓库未附上述运行时或安装包。

外部邮箱、对象存储、模型和开票服务由使用者自行选择、授权及配置。其名称和标识归相关权利人所有。
