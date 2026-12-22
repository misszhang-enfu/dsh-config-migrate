# 迁移包格式与扩展约定

## 1. 容器

产物是一个 gzip 压缩的 tar 文件（`.tar.gz`），内部只有两类路径：

```
manifest.json                     # 清单：格式版本、分节、每个文件的哈希
skills/<id>/...                   # 目录型技能
skills/<文件名>.md                # 平铺技能
```

- tar 采用 ustar；路径超过 100 字节或含非 ASCII 时写 PAX `path` 扩展头。导入器同时兼容 GNU `L` 长文件名与 prefix 字段。
- 不打包符号链接（导出时跳过并在 `skippedFiles` 记录）。
- `.git`、`.DS_Store`、`Thumbs.db`、`__pycache__`、`*.pyc`、`*.pyo` 默认跳过并记录。

## 2. manifest.json

```json
{
  "format": "dsh-config-migrate",
  "formatVersion": 1,
  "createdAt": "2026-12-22T02:11:19.489Z",
  "source": {
    "dshVersion": "0.2.0-rc.2",
    "nodeVersion": "v24.19.0",
    "platform": "win32",
    "arch": "x64"
  },
  "counts": { "skills": 82, "files": 394, "bytes": 51003687 },
  "sections": [
    {
      "type": "skills",
      "target": "user",
      "entries": [
        { "path": "skills/<id>/SKILL.md", "size": 123, "sha256": "<hex>", "skill": "<id>" }
      ],
      "skills": [
        {
          "id": "<id>",
          "kind": "dir",
          "name": "skill-name",
          "version": "1.0.0",
          "files": 3,
          "bytes": 4567,
          "offline": { "risk": "ok", "reasons": [] },
          "excluded": [{ "path": "config.json", "reason": "non-empty secret field" }]
        }
      ],
      "ignored": [{ "id": "not-a-skill", "reason": "directory without SKILL.md" }],
      "skippedFiles": [{ "skill": "<id>", "rel": ".env", "reason": "credential filename" }],
      "errors": []
    }
  ]
}
```

字段说明：

- `format` / `formatVersion`：读取器只接受 `dsh-config-migrate` 且版本 `<= MAX_SUPPORTED_FORMAT_VERSION`（当前 1），更高版本直接拒绝。
- `entries[].sha256`：文件内容的 SHA-256，导入前逐个校验，任何不匹配整包拒绝。
- `skills[].kind`：`dir`（目录型）或 `flat`（单个 `.md`）。
- `skills[].offline.reasons[]`：`requires-bin`、`requires-env`、`install-hint`、`compatibility`、`local-service`、`external-service` 等启发式结果，仅作提示。
- `sections[].target`：`user`（`~/.agents/skills`）或 `custom`（导入必须给 `--to`）。

## 3. 安全规则

- 导入时所有 tar 条目路径必须通过相对路径校验：拒绝绝对路径、盘符、`..`、空段、NUL。
- 只信任 `manifest.json` 声明的 `skills/` 条目；未知 tar 文件不会落盘。
- 解压到 `<target>/.migrate-staging-*`，逐文件写完后 `rename` 到最终位置；失败清理 staging。
- 冲突默认跳过；`--force` 时先 `rename` 旧技能到 `<target>/.migrate-backup-<时间>/` 再落盘。
- 疑似密钥检测基于文件名、配置类扩展名（`.json/.yaml/.yml/.toml/.ini/.conf/.cfg/.properties`）与非空敏感字段的启发式；不扫描 Markdown 正文，`_meta.json` 不视为密钥。可能漏检或误报，导入/导出报告会列出被排除项。

## 4. 后续分节扩展约定

新增迁移内容时在 `sections` 里增加新的 `type`，不要改变 v1 `skills` 分节的字段含义：

- `profile`：`profiles/<name>/package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`（不含密钥）。
- `plugins`：第三方插件及 `node_modules`；需记录平台/架构与 Node 版本，跨平台时拒绝并提示。
- `providers` / `credentials`：模型提供方配置与密钥分开；密钥不默认打包，或单独加密并在导入时提示重填。

读取器遇到未知 `type` 时应告警并跳过，绝不能因为未知分节失败；新字段保持向后兼容。`formatVersion` 只在破坏性变更时递增。
