# @brglng/pi-session-sync

[English](README.md)

`@brglng/pi-session-sync` 是面向 [omp coding agent](https://github.com/can1357/oh-my-pi) 的手动双向同步扩展，移植自 [Pi coding agent](https://github.com/earendil-works/pi-mono) 版本。它在 omp 实际使用的本机会话、任务和会话附件目录与一个可移植目标目录之间同步文件。

## 安装

本移植面向 omp 19.9.1，从本地 checkout 安装：

```bash
cd /path/to/pi-session-sync-omp
npm install --omit=dev
omp plugin link /path/to/pi-session-sync-omp
```

`omp plugin link` 会在 `~/.omp/plugins/node_modules` 下建立符号链接，并写入 `omp-plugins.lock.json`。运行时唯一依赖是 `yaml`，必须存在于 checkout 的 `node_modules` 中。

安装后可验证扩展能否加载：

```bash
omp plugin doctor --load-extensions
```

## 配置

创建全局配置文件：

`~/.omp/agent/extensions/pi-session-sync/config.json`

```json
{
  "targetDir": "~/sync/pi-session-sync"
}
```

需要注意：

- 只支持扩展全局配置，不支持项目级扩展配置。
- `targetDir` 必填，必须是已存在的真实目录，且不能是符号链接。扩展会管理其中的 `sessions` 和 `missions` 子目录。
- `homeLabel` 默认是 `HOME`；`rootLabel` 默认是 `ROOT`；`extraPrefixes` 默认是 `{}`。
- portable name 在 HOME、ROOT 和全部 `extraPrefixes` 中按绝对路径段边界选择最长匹配 prefix；显式 extra prefix 与内置 prefix 相同时优先使用显式配置。
- 本机 session 根目录取自 omp 当前有效的 `SessionManager`（默认 `~/.omp/agent/sessions`）。`--session-dir` 和 `PI_CODING_AGENT_SESSION_DIR` 为 flat 根目录；omp 的 `config.yml` 没有 `sessionDir` 配置项。
- 旧 Pi 的 `settings.json` 及项目 `.pi/settings.json` 中的 `sessionDir` 会被忽略。

## 运行

启动 omp 后执行：

```text
/session-sync
```

同步是手动操作，不提供后台自动监听。

在 omp 的交互终端中，同步 widget 显示在编辑器上方并按终端高度限制最大物理行数，避免向下挤压编辑器；空间允许时实时展示最新 10 条 info 日志并优先展示全部 error（warning 不在 widget 中展示以保持界面简洁）。运行 `/session-sync log` 可打开浮层查看最近一次同步的所有 warning 和 error，包括 widget 中截断或隐藏的内容。用 ↑/↓（或 j/k）、Page Up/Page Down、Home/End 滚动，Esc 或 q 关闭。下一次被接受的同步会清除上一轮日志。非交互宿主仍接收实时通知。

## 同步内容

- Session 文件：`.json`、`.jsonl` 和 `.md`。
- Session 附件：session 的 `local/` 和 `blobs/` 目录下的全部文件（`local/<n>.log` 工具完整输出 spill、`blobs/<id>` 压缩改动快照）。这些文件按原始字节双向同步，不解析也不改写路径。
- Mission 文件：`.json`、`.jsonl` 和 `.md`，保留 missions 根目录下的相对目录结构。
- sessions 或 missions 根目录内的绝对路径，会在 target 中转换为 `pi-session-sync://` URI，反向同步时再恢复为本机路径。Pi 对话和工具内容子树（例如 `message` 内容、工具参数和结果）视为普通内容，不进行路径或 URI 检查。
- `cwd` 使用无根名 URI，例如 `pi-session-sync://HOME%2Fproject`。同步树外的通用绝对路径只要可由配置 prefix 编码，也使用无根名 URI。
- Session 和 mission 引用使用对应的 `sessions` 或 `missions` 命名空间；`parentSession` 使用 sessions 文件 URI。JSON、JSONL 和 Markdown frontmatter 执行相同转换。
- 当前配置支持的已有 URI 先解码为当前机器的绝对路径，再按当前最长 prefix 重新编码；canonical hash 和 session portable name 同样使用当前规则，不保留原 label，也不会推断其它机器的 HOME 并擅自迁移路径。
- 通用字段中受支持的 rootless URI 与等价绝对路径使用相同编码：missions 根内和已映射 sessions 根内的引用使用对应命名空间；缺少当前 session 映射时，使用当前最长 prefix 的 rootless URI，不虚构 session 名称。`cwd` 和 `parentSession` 保持各自的专用语义。
- 被引用路径无需存在，包括 `parentSession`；不检查其本机存在性或文件类型，仍校验 URI 结构、路径范围和安全路径段。
- 非隐藏空子目录会同步，目录删除也会传播。没有可同步 session 文件的 session 根目录本身不参与同步。
- 删除文件和目录会记录 tombstone，在避免无变化内容立即复活的同时传播删除。

## State 文件

目标根目录下会有 `pi-session-sync-state.json`。

State 保存文件基线、哈希、mtime、tombstone、空目录基线和各机器快照等同步信息；**不会**保存本地目录到 portable name 的映射、通用 mapping evidence、`cwd` evidence 或 mission session mapping。这些映射完全根据当前机器的配置和当前扫描证据重新决定。

因此，不保证不同机器之间的 mapping continuity。扩展不会比较或校验不同机器的命名配置是否产生相同的本地映射。这是扩展明确接受的固有限制。

## 重要限制

- 同步不是跨进程完整事务。最终提交阶段如果中途失败，已经写入的本机、target 或 state 结果不会自动回滚。
- omp 没有围绕所有直接 session metadata 写入提供可取消的公开 hook，宿主仍可能生成 synthetic record。
- 本机会话桶目录名遵循 omp 的 cwd 编码（HOME 下 `-<relative>`，临时根目录下 `-tmp-<relative>`，其他 `--<absolute>--`）。POSIX 上这些本地名称可能包含 `*`、`?` 或结尾点，目标 portable name 仍会安全编码。
- 只有 session 的 `local/` 和 `blobs/` 目录下文件按不透明附件同步；其他不支持类型的 session 文件仍会被忽略并产生 warning。
- `/session-sync log` 浮层使用 omp 的 `{ overlay: true }`，不再支持旧 Pi 的浮层定位参数。
- 本机源根目录缺失或不可读时，本次只冻结该目录树，另一棵源树仍可能继续同步。
- Windows 目前不是本项目积极支持的平台。
- 扩展不会自动迁移旧 target 布局或旧 state 格式。

## 安全行为

扩展会在写入前检查实际源／目标根目录与文件类型、结构化内容、portable URI 语法、路径范围和符号链接边界。活动会话刷新仍须满足有效 session header 和可解码 string `cwd` 等 omp 公开 `switchSession` API 的安全条件。解析、校验、preflight 或 staging 失败时，会在目标写入前停止同步。
