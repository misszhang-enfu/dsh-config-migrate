---
name: dsh-config-migrate
description: 把 DeepSeek Harness（DSH）外网机器的技能配置离线迁移到内网或裸 DSH 机器。用户要求“导出/打包我的 DSH 技能或配置”“把外网 DSH 配置搬到离线内网”“生成离线迁移包”“在另一台机器导入/校验迁移包”“列出迁移包里的技能和离线风险”时使用。第一版迁移 ~/.agents/skills 技能目录，包格式为 profile 与插件分节预留扩展。
---

# DSH 配置离线迁移

本 skill 的脚本全部零依赖（只用 Node 内置模块），导出端与导入端各运行一次即可，不需要联网。
下文中 `<skill>` 指本 skill 所在目录（即 `.../skills/dsh-config-migrate`）。

## 工作流

### 1. 导出（在已配置好的外网机器）

```sh
node <skill>/scripts/export.mjs --out <bundle.tar.gz>
```

- 默认扫描用户级技能根 `~/.agents/skills`（识别 `DSH_AGENTS_HOME`）。项目级或其他根用 `--root <dir>`；自定义根导出的包导入时必须指定 `--to`。
- **默认排除疑似密钥文件**（`.env*`、`*.key`/`*.pem`、含非空 secret/token/api_key 等字段的配置文件）。只有在用户明确同意时才加 `--include-secrets`。
- 可选 `--report <report.json>`、`--dsh-version <ver>`。
- 把输出里的包路径、SHA-256、技能/文件数量，以及 **offline warnings** 如实告诉用户。

### 2. 查看包内容（任一机器）

```sh
node <skill>/scripts/import.mjs --bundle <bundle.tar.gz> --list
```

### 3. 内网引导（仅当内网 DSH 没有本 skill 时）

把 `dsh-config-migrate` 整个文件夹复制到内网的 `~/.agents/skills/`（或 `DSH_AGENTS_HOME/skills/`），重启或重载 DSH。之后用户对 agent 说“导入我给的迁移包”，本 skill 才会被加载并执行导入。

### 4. 导入（内网机器）

先校验并预演，再落盘：

```sh
node <skill>/scripts/import.mjs --bundle <bundle.tar.gz> --dry-run
node <skill>/scripts/import.mjs --bundle <bundle.tar.gz> --report <import-report.json>
```

- 默认冲突**跳过**并把冲突项列进报告；用户同意覆盖时才加 `--force`，旧技能会先备份到 `<target>/.migrate-backup-<时间>/`。
- 目标根默认 `~/.agents/skills`；自定义目标用 `--to <dir>`；只导入部分技能用 `--only <id,id>`。
- 校验失败（哈希/文件缺失/非法路径）时整包拒绝，不要绕过或手改 manifest。

### 5. 汇报

向用户汇总：新增、覆盖、跳过冲突、失败、被排除的密钥文件，以及离线风险技能。离线风险来自 frontmatter 的 `requires`/`install`、localhost 本地服务和脚本中的外部 URL 启发式，**只是提示**：这些技能依赖外网服务、本机服务或外部命令，内网未必可用。不要承诺迁移后与内网原环境完全一致。

## 约束

- 脚本零依赖；Node >= 18（DSH 自身要求 Node 22+）。
- 不修改源技能目录；导入先解到临时目录并校验全部 SHA-256，再逐个原子落盘。
- v1 只覆盖技能分节；`profile`/插件/模型配置/密钥不在范围内。用户要求这些时说明当前边界，并参考 `references/bundle-format.md` 规划扩展。
- 包内未知分节会被导入器告警并跳过，向用户说明即可，不要删改包内容。

## 参考

格式、清单字段、安全规则与后续分节扩展约定见 `references/bundle-format.md`。
