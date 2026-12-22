# dsh-config-migrate

离线迁移 DeepSeek Harness（DSH）技能配置的 skill：在已配置好的外网机器导出，在内网/裸 DSH 机器导入。不联网、零 npm 依赖。

## 功能

- 导出 `~/.agents/skills`（或指定技能根）下全部技能为单个 `.tar.gz` 迁移包。
- 包内带 `manifest.json`、逐文件 SHA-256、技能版本与离线风险标记。
- 导入前可 `--list` 查看、`--dry-run` 校验，校验失败整包拒绝。
- 冲突默认跳过；`--force` 才覆盖，且旧技能先备份。
- 默认排除疑似密钥文件（`.env*`、`*.key`、`*.pem`、含非空 secret/token 字段的配置）。
- 标注离线风险技能：依赖外网 API、本机服务（如 `127.0.0.1:53699`）或外部命令。

## 环境要求

- Node.js >= 18（DSH 本身要求 Node.js 22+）
- 无需 `npm install`

## 安装

```sh
git clone https://github.com/misszhang-enfu/dsh-config-migrate.git ~/.agents/skills/dsh-config-migrate
```

Windows（PowerShell）：

```powershell
git clone https://github.com/misszhang-enfu/dsh-config-migrate.git "$env:USERPROFILE\.agents\skills\dsh-config-migrate"
```

如果设置了 `DSH_AGENTS_HOME`，放到 `$DSH_AGENTS_HOME/skills/dsh-config-migrate`。安装后重启或重载 DSH，技能即会被加载。

也可以不解 git，直接把仓库压缩包解压到上述目录，保证 `SKILL.md` 在 `dsh-config-migrate/` 根下即可。

## 使用

### 在 agent 对话中使用

- 外网机器：“把我的 DSH 技能导出成离线迁移包”
- 内网机器：“列出迁移包里的技能”“导入我给的迁移包”

agent 会加载本 skill 并执行下面脚本。

### 直接运行脚本

下文中 `<skill>` 指本仓库/技能目录。

**1. 导出（外网机器）**

```sh
node <skill>/scripts/export.mjs --out dsh-skills.tar.gz --report export-report.json
```

默认扫描 `~/.agents/skills`。其他根用 `--root <dir>`；自定义根导出的包导入时必须给 `--to`。

**2. 查看包内容**

```sh
node <skill>/scripts/import.mjs --bundle dsh-skills.tar.gz --list
```

**3. 导入（内网机器）**

```sh
node <skill>/scripts/import.mjs --bundle dsh-skills.tar.gz --dry-run
node <skill>/scripts/import.mjs --bundle dsh-skills.tar.gz --report import-report.json
```

- 默认目标 `~/.agents/skills`；自定义目标用 `--to <dir>`。
- 冲突默认跳过；覆盖加 `--force`（先备份到 `<target>/.migrate-backup-<时间>/`）。
- 只导入部分技能用 `--only <id,id>`。
- 密钥文件需要显式 `--include-secrets` 才会导出。

## 内网引导

内网 DSH 是裸工具、没有任何技能时，先把本 `dsh-config-migrate` 文件夹（或仓库 clone）放到内网 `~/.agents/skills/`，重启 DSH，再让 agent 导入迁移包；也可以直接运行上面的 import 脚本，不依赖 agent。

## 范围与边界

当前版本（v1）只迁移 **skills 分节**。包格式预留了 `profile`（配置）、`plugins`（插件依赖）、`providers`（模型配置）等分节，后续可扩展。详见 [references/bundle-format.md](references/bundle-format.md)。

离线风险提示是启发式结果，不代表技能一定不可用；导入后请按提示检查依赖的外网服务、本机服务和命令。

## 目录结构

```
SKILL.md                  # 技能说明与 agent 工作流
scripts/
  export.mjs              # 导出
  import.mjs              # 导入/校验/列表
  lib.mjs                 # tar.gz、哈希、发现、离线分析
references/
  bundle-format.md        # 包格式与扩展约定
```

## License

MIT
