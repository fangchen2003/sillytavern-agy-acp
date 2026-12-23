# 个人 AGY 文本网关

适合把自己已登录的官方 Antigravity CLI 接到多个本地应用。网关不需要安装 SillyTavern，不读取浏览器凭据，不把应用 Key 发给 AGY。保留原有酒馆入口，两个入口不是同一个服务。

**边界**：仅供单人、可信本地应用使用，遵守上游订阅条款。不要公开反代、共享账号或给不可信程序分发 Key。应用之间隔离的是网关管理的对话和统计，不是操作系统账号或 AGY 的全局配置。AGY 是编码代理，不是裸模型。网关请求 `agy acp --sandbox` 并拒绝 ACP 权限申请；这不保证隔离 CLI 本身的所有操作。建议使用专门的非特权系统用户及干净的 CLI 配置，不加载私人插件、MCP 或无关环境变量。不要同时为同一账号运行多个桥接进程，队列只在进程内生效。

## 本机运行

需要 Node.js **22.13+**（使用内置 `node:sqlite`，部分版本会打印实验性警告）和已登录、能执行 `agy models` 的官方 CLI。旧酒馆入口不依赖 SQLite。以下在仓库根目录执行，无需 `npm install`：

```sh
agy --version
agy models
node gateway/keys.js create desktop
node gateway/server.js
```

- 新建时 JSON 中的 `token` 只显示一次，保存到应用的 API Key 栏；`appId` 仅用于管理。每个应用单独签发。标签用英文字母或数字开头，允许空格、点、下划线和连字符，最多 48 字符。
- 列出应用：`node gateway/keys.js list`。撤销：`node gateway/keys.js revoke <appId>`。新请求立即失效，排队任务在执行前复查；不强制打断已发给 AGY 的生成。丢失 Key 请创建新 Key 并撤销旧 Key。
- 服务和管理命令应使用同一用户、同一目录。可把 `AGY_GATEWAY_DATA` 设为专用绝对路径，默认当前目录的 `.agy-gateway/`；Linux/macOS 已有目录须为本人拥有且不对组或其他用户开放。不要把数据目录提交到 Git。SQLite 存储应用 Key 摘要、应用元数据、网关设置与请求用量，不保存会话 ID、正文或回复。CLI 本身的历史、日志及上游数据政策独立于此。

## Web 管理后台

在网关所在机器、同一工作目录和同一 `AGY_GATEWAY_DATA` 下运行：

```sh
node gateway/admin-token.js
# Docker 用户改用下面这条（网关容器须已启动）：
# docker compose -f compose.gateway.yaml exec gateway node gateway/admin-token.js
```

打开 **http://127.0.0.1:8771/admin/**，输入终端生成的管理令牌。首次使用前管理接口默认锁定。管理令牌与应用 Key 不能互用，不要把它放进 URL、脚本参数、聊天记录或应用设置。令牌只在当前页面内存使用，刷新或退出后重新输入。退出只清空当前页面，**再次执行签发命令会立即使原令牌失效**。`node gateway/admin-token.js revoke` 关闭管理访问（容器内同理），不停止生成接口。磁盘上仅保存管理令牌摘要 `admin.sha256`，建议独立保护整个数据目录。

- **概览与模型**：查看队列、正在执行的应用、模型 ID、官方共享额度和重置时间。状态约每 5 秒更新；模型和额度单独加载，仍受 60 秒和 5 分钟缓存限制。CLI 未登录时也能管理本地 Key 和参数。
- **应用与用量**：签发新 Key 后立即复制，关闭后不可找回。停用可恢复，永久撤销不可恢复；两者均保留历史统计，清理该应用空闲会话，不中断已提交给上游的请求。按累计 Token 排序，缓存读取占比不等于付费折扣。
- **日志与会话**：最近 50 条执行记录只含元数据。后台只能关闭空闲剧情会话，不展示原会话 ID、提示词或回复。关闭后，下轮需客户端提供完整历史来重建。
- **设置**：等待位、会话上限、空闲回收、生成超时和排队超时保存至 SQLite，立即应用于后续请求。不会重设已开始的计时器。缩小会话上限可能回收旧的空闲会话。首次保存前使用环境配置；保存后后台值优先于这五项环境默认值。监听端口、CLI 路径及代理不允许网页修改。

网关在远程 Linux 主机时，在自己的电脑执行 `ssh -N -L 127.0.0.1:8771:127.0.0.1:8771 user@server`（替换 SSH 用户和目标），再打开上述本机地址。后台只接受回环主机名和同源写入，不要把它公开到互联网。首次升级前请停服备份整个数据目录；启动时会对现有 SQLite 进行增量迁移，保留旧 Key 与统计。回退旧版时应注意旧版不识别「停用」状态。

## 接入客户端

选择 OpenAI **Chat Completions**，Base URL `http://127.0.0.1:8771/v1`，填入签发的 Key。通过 `GET /v1/models` 获取实际模型 ID。不要在 Base URL 后多加一次 `/v1`。服务器只监听 IPv4 回环；另一台电脑可用自己的 SSH 隧道转发，容器里的 `127.0.0.1` 通常不是宿主机。

以下示例需要 Python `openai` 包。在本地安全设置 `AGY_APP_KEY`、`AGY_MODEL` 后运行：

```python
import os
from openai import OpenAI

client = OpenAI(base_url='http://127.0.0.1:8771/v1', api_key=os.environ['AGY_APP_KEY'],
                max_retries=0, timeout=480)
print([m.id for m in client.models.list()])
stream = client.chat.completions.create(
    model=os.environ['AGY_MODEL'], messages=[{'role': 'user', 'content': '用一句话介绍月食。'}],
    stream=True, stream_options={'include_usage': True})
for chunk in stream:
    if chunk.choices:
        print(chunk.choices[0].delta.content or '', end='', flush=True)
    elif chunk.usage:
        print('\n', chunk.usage)
```

### 会话策略

`POST /v1/chat/completions` 默认每次独立生成。可在请求体加 `agy_session_mode`，或者用固定前缀（这三种前缀也支持 `/models`）。前缀与字段冲突返回 400。响应头 `X-AGY-Session-Mode` 表示选中的模式。

- `/stateless/v1`：新进程、新会话，按序发送本次完整文本，结束关闭。
- `/background/v1`：同样独立，单独标记和统计，供总结、填表等任务使用；不会占用或淘汰剧情缓存。不是并发通道。
- `/story/v1`：必须提供 `agy_session_id`（1–128 个 ASCII 字母、数字或 `.:_-`）。按 **应用 + 模型 + 会话 ID** 隔离。每次仍发送完整历史，包括上轮助手原文。仅当规范化文本历史与上次完整结果的前缀一致且多出新消息，才复用会话、只传新增部分。编辑、重试、历史裁剪、进程重启或缓存失效时自动全量重建。不提供持久记忆，也不保证上游缓存命中。它不同于 8770 的酒馆专用世界书增量策略。

Python SDK 续聊示例（沿用上面的 `client`）：

```python
history = []
for question in ['请记住项目名是青松。', '项目名是什么？']:
    history.append({'role': 'user', 'content': question})
    answer = client.chat.completions.create(
        model=os.environ['AGY_MODEL'], messages=history,
        extra_body={'agy_session_mode': 'story', 'agy_session_id': 'project-A'})
    text = answer.choices[0].message.content
    history.append({'role': 'assistant', 'content': text})
    print(text)
```

### 能力、统计与错误

`GET /health` 仅返回进程存活状态，不检查上游登录或额度。登录页及其静态文件可公开读取。模型与生成接口使用应用 Key，`/admin/api/` 使用独立管理令牌；两者均通过 Authorization 请求头的 Bearer 方式鉴权，不提供跨域访问。

- `GET /v1/models`：CLI 模型列表，缓存 60 秒；读取失败返回 503，不冒用回退列表。
- `GET /v1/usage`：当前应用已进入执行阶段的累计请求、Token 及最近 20 条元数据。包含执行失败，不包含鉴权/校验失败或尚未出队的请求。数值来自 ACP，可能包含代理上下文，缺失字段可能显示为 0，不是计费账单。
- `GET /v1/quota`：所有有效 Key 都能查看该账号共享的官方额度分组、剩余百分比与重置时间，缓存 5 分钟；不是各应用独立配额。
- Chat 接收最多 2 MiB JSON，`model` 必填；`system/developer/user/assistant` 消息支持字符串或 `text` 数组，按序拼成一次文本提示，不等同于原生角色权限。仅单候选。支持 JSON 响应或 SSE，首个正文才开始流，`stream_options.include_usage` 可追加用量帧。中途出错会发 SSE `error`，应用应丢弃不完整结果。
- 不支持 Responses、Embeddings、图像、语音、工具调用或强制 JSON Schema。请关闭工具字段（包括空 `tools`）。`temperature`、`top_p`、`max_tokens`、`stop` 等无法保证执行，不要依赖这些限制。机器消费的输出应自行解析和校验。
- 缺失/已撤销 Key 返回 401；未列出的模型 404；队列满或等待超时 429，附 `Retry-After`；上游失败 502/503，生成超时 504。不要盲目重试已开始的生成。

### 参数

`AGY_ACP_BIN` 可指定 CLI 绝对路径，`AGY_ACP_PROXY` 可选。`AGY_GATEWAY_` 前缀的设置：`PORT=8771`、`QUEUE=8`（等待位，0 禁止排队）、`WAIT_SECONDS=120`、`TIMEOUT_SECONDS=300`、`SESSIONS=4`（所有应用共用的剧情缓存上限）、`IDLE_MINUTES=30`。单次只执行一条生成，断开连接会请求取消。

## 可选：Linux Docker Compose

容器使用非 root 用户，挂入同架构的 Linux CLI 文件，不打包或复制宿主机登录资料。`network_mode: host` 使回环端口在宿主机可用，也允许容器访问宿主机本地服务，仅在可信 Linux 主机使用。持久卷分别保存容器内的 `.gemini` 和网关数据；容器首次使用需要独立登录，不保证宿主机钥匙串可用。

```sh
export AGY_HOST_BIN="$(command -v agy)"
docker compose -f compose.gateway.yaml build
docker compose -f compose.gateway.yaml run --rm gateway agy
# 在容器内按 CLI 提示完成登录并退出，再检查模型：
docker compose -f compose.gateway.yaml run --rm gateway agy models
docker compose -f compose.gateway.yaml run --rm gateway node gateway/keys.js create desktop
docker compose -f compose.gateway.yaml up -d
docker compose -f compose.gateway.yaml ps
```

之后可用 `docker compose -f compose.gateway.yaml exec gateway node gateway/keys.js list` 管理。不要用 `down -v` 除非确实打算删除登录状态与数据库。离线回归测试在仓库根目录运行 `node --test`，不需要 AGY 账号。
