<div align="center">

# ClawBot 角色扮演后端框架

ClawBot WeChat roleplay backend for character cards, long-term memory, tool calling, and time and weather perception.

基于 ClawBot 微信接口的可扩展角色扮演后端，支持角色卡、长期记忆、工具调用、时间与天气感知。

角色卡 · 长期记忆 · 工具调用 · 时间与天气感知 · 主动开口

<br>

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node.js-20%2B-339933.svg)](package.json)
[![Documentation](https://img.shields.io/badge/docs-wiki-6f42c1.svg)](https://github.com/JHPatchouli/clawbot-roleplay/wiki)

<br>

[命令说明](https://github.com/JHPatchouli/clawbot-roleplay/wiki/命令说明) ·
[使用示例](https://github.com/JHPatchouli/clawbot-roleplay/wiki/使用示例) ·
[二次开发](https://github.com/JHPatchouli/clawbot-roleplay/wiki/二次开发) ·
[快速开始](docs/部署.md)

</div>

---

> **维护状态：已停止维护。** 由于 ClawBot（微信）接口的诸多限制，本项目不适合继续作为框架迭代新功能的载体。本仓库已归档，不再更新功能、处理 Issue 或 PR；现有代码与文档保留，可自行阅读、fork 与二次开发。

这是一个用于学习和二次开发的角色扮演后端。实现过程中借鉴了 AstrBot 等成熟框架在机器人扩展、上下文组织和插件化方面的做法，并把这些思路收敛到 ClawBot 通道与长记忆场景中。

项目不包含管理前端。模型、角色、记忆、感知和调度都通过聊天命令配置，配置保存为 JSON。这样运行依赖少，也便于直接阅读和修改源码。

角色保持独立的人设、会话和记忆；模型可以调用工具，系统则在每轮对话中提供时间和天气。感知、工具与命令分别注册，新增一种能力不需要改写消息通道或模型调用流程。

## 差异

角色关系不从每轮对话重新开始。长期记忆保留经历、约定和变化，并区分当前会话与全局范围；角色也可以按现实时间主动开口。时间和天气作为现实上下文注入，位置由使用者明确配置，不从服务器 IP 推断。

当前交互仍以文字为主，语音识别处于实验阶段。后续方向是完成语音输入到语音回复，并把图片、视频、语音和链接纳入同一轮对话。

## 方向

| 阶段 | 内容 | 状态 |
|---|---|---|
| 当前 | 文字对话、长期记忆、工具调用、时间与多地点天气 | 可用 |
| 实验 | 语音输入转文字，默认识别后回传，不进入对话 | 实验性 |
| 下一步 | 文字回复转为语音并发送 | 开发中 |
| 后续 | 图片、视频、语音和链接在同一轮中理解与回复 | 开发中 |

<table>
<tr>
<td width="50%">

### 角色与记忆

角色卡、世界书、称呼、会话历史和长期记忆分开存储。记忆同时支持关键词与向量检索，并可以保持在当前会话或提升为全局记忆。

</td>
<td width="50%">

### 扩展点

感知源、模型工具和聊天命令都有独立的注册入口。每轮变化的信息附加在用户输入之后，不进入系统提示词，从而保留前缀缓存。

</td>
</tr>
<tr>
<td width="50%">

### 对话运行

回复可以分段发送。文本发送失败会保留并提示；文件和图片每次入站只补发一项，超过 6 小时或连续失败 3 次后放弃。主动消息只有发送成功才计入每日次数。

</td>
<td width="50%">

### 现实上下文

每轮注入当前时间和多地点天气。天气位置必须明确配置，不使用服务器 IP 推断；地点备注会随天气信息一起提供给角色。

</td>
</tr>
</table>

## 技术栈与实现

| 层次 | 实现 |
|---|---|
| 运行时 | Node.js 20+，原生 ES Modules，不依赖 Web 框架 |
| 通道 | ClawBot / iLink 长轮询；媒体分块、加密传输和分段发送 |
| 模型 | OpenAI 兼容 HTTP 接口；服务商、模型和密钥可切换 |
| 存储 | `data/` 中的 JSON 集合，配置、会话、记忆与向量分开保存 |
| 检索 | 关键词检索与进程内余弦向量检索融合 |
| 上下文 | 稳定人设放在系统提示词；每轮变化的信息追加到用户输入后 |
| 扩展 | 命令、感知源和模型工具分别注册，由 `src/app.js` 组装 |
| 语音 | `silk-wasm` 解码 SILK，再调用外部语音识别接口 |
| 部署 | Docker，基于 `node:20-bookworm-slim`；`tini` 管理进程 |

## 能力状态

| 模块 | 内容 | 状态 |
|---|---|---|
| 角色 | 多租户会话、角色卡、世界书、称呼 | 可用 |
| 记忆 | 长期记忆、关键词与向量检索 | 可用 |
| 模型 | 服务商切换、工具调用、任务委托 | 可用 |
| 感知 | 当前时间、多地点天气、昨天与未来几天 | 可用 |
| 调度 | 主动开口、分段回复、失败补发与限次重试 | 可用 |
| 语音识别 | 语音转文字（微信自带转写优先，缺失时走 ASR） | 可用 |
| 语音合成 | 文字转语音（已实现，**出站受通道限制，见下节**） | 实验性 |
| 感知扩展 | 视频理解、链接理解 | 开发中 |

## 已知限制：语音消息只能收，不能发

> 2026-11-20 实测一天的结论，写在这里是为了让别人不要再走一遍。

| 方向 | 结果 |
|---|---|
| 用户发语音 → 机器人 | ✅ 正常（能拿媒体引用、能解密；多数情况平台还自带转写文字） |
| 机器人发语音 → 用户 | ❌ **接口返回成功，微信端永远不显示** |

`sendmessage` 返回 `ret=0` 并带 `message_id`，日志显示"已发送"，但客户端什么都不出现。
**成功码 ≠ 送达**，只看返回值会以为发出去了。

### 依据

上游 SDK（`weixin-clawbot`）首页特性卡片自己写的是：

```md
features:
  - title: 全媒体支持
    details: 支持文本、图片、语音（仅接收）、文件、视频类型消息
```

同仓库的 `sending-messages.md` 却给了发送语音的示例，**两处文档自相矛盾**，实际行为与首页那句「仅接收」一致。
旁证：该仓库示例程序只有 `/file` `/image` `/video` 命令，没有 `/voice`；
单测里 FILE/IMAGE/VIDEO 都有用例，VOICE 缺席；`encode_type` 全仓库只出现 1 次（仅接口声明，无读写）。

### 已排除的变量

| 变量 | 试过的值 | 结果 |
|---|---|---|
| 音频格式 | WAV / SILK / MP3 | 都不显示 |
| 码率 | 14.4 kbps（微信原生）/ 31 kbps（TTS 合成） | 都不显示 |
| `encode_type` | 1 / 4 / 0 | 都不显示 |
| `sample_rate` | 16000 / 24000 | 都不显示 |
| `voice_item` 字段 | 只有 `media` / 完整元数据 / 加 `text` | 只有 media → `prepare failed`；完整元数据 → `ret=0` 不显示；加 text → `prepare failed` |
| `message_state` | 0 / 1 / 2 | 只有 2 被接受 |
| `media_type`（上传） | 4 / 5 / 6 | 只有 4 可上传 |
| `channel_version` | 2.0.0 / 2.0.3 / 2.4.6 | 无差异 |
| 上传地址 | 服务端给的 `upload_full_url` / 按 `upload_param` 自拼 | 都能上传成功 |
| 发送方实现 | 本项目实现 / **上游 SDK 本体** | 都不显示 |
| 未公开端点 | 枚举 46 个路径 | 仅 5 个存在，其余 41 个全 404 |

最关键的一条：**把用户自己那条语音的原始字节（微信原生 SILK、14.4kbps）原样重新上传发回去，微信端依然不显示。**
连微信自己产出的字节都过不去，所以不是编码问题。

### 本项目的应对

1. **语音回复默认带文字保底**（`tts.alsoSendText`，默认 `true`）：先说文字，再尽力发语音，内容一定送到。
2. **合成能力保留**：`/tts say <文字>` 可验证合成链路与成本（每万字符 3 元高峰 / 1.5 元空闲，汉字算 2 字符）。
3. **识别保留**：接收侧正常可用（每音频小时 0.78 元高峰 / 0.39 元空闲）；微信多数自带转写，此时不调 ASR，
   所以这项实际是兜底，正常月份调用量接近 0。
4. `sendVoice` 保留 `SILK + 完整元数据`（唯一 `ret=0` 的组合），避免因失败重试白耗发送限流额度。

## 开始

```bash
npm install
npm start
node src/cli/selftest.js
```

首次启动进入通道登录流程。登录页在本地生成二维码，不直接加载微信返回的内容；二维码刷新后页面自动更新。凭据保存在 `data/`，重启后继续使用。部署步骤见 [docs/部署.md](docs/部署.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [命令说明](https://github.com/JHPatchouli/clawbot-roleplay/wiki/命令说明) | 全部命令、参数和功能状态 |
| [使用示例](https://github.com/JHPatchouli/clawbot-roleplay/wiki/使用示例) | 从接入模型到天气与语音的配置顺序 |
| [部署](docs/部署.md) | 本地运行、Docker Compose 与 VPS 部署 |
| [二次开发](https://github.com/JHPatchouli/clawbot-roleplay/wiki/二次开发) | 新增命令、感知、工具和测试的入口 |
| [导入格式](https://github.com/JHPatchouli/clawbot-roleplay/wiki/导入格式) | 角色卡、世界书、记忆、会话和配置 JSON |

---

<div align="center">

# ClawBot Roleplay Backend Framework

> **Maintenance status: discontinued.** Due to the many limitations of the ClawBot (WeChat) interface, this project is no longer a suitable base for iterating new framework features. This repository is archived; issues and pull requests are no longer handled. The existing code and documentation remain available for reading, forking, and further development.

An extensible roleplay backend for the ClawBot WeChat interface.

Character cards · Long-term memory · Tools · Time and weather · Proactive messages

<br>

[Commands](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Commands) ·
[Examples](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Examples) ·
[Development](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Development) ·
[Quick start](docs/Deployment.md)

This is a roleplay backend intended for learning and further development. Its design draws on mature frameworks such as AstrBot, particularly their approaches to bot extensibility, context organization, and modular features, and adapts those ideas to the ClawBot channel and long-term memory.

The project has no administration frontend. Models, characters, memories, perception, and scheduling are configured through chat commands, with settings stored as JSON. This keeps the runtime small and makes the source code straightforward to read and modify.

</div>

---

Characters keep separate personas, sessions, and memories. The model can call tools, while the system supplies time and weather on each turn. Perception, tools, and commands are registered separately, so adding a capability does not require rewriting the channel or the model loop.

## What is different

A character relationship continues across turns. Long-term memory keeps experiences, agreements, and changes, with separate session and global scope, and a character can start a message based on real-world time. Time and weather enter each turn as real context. Locations are configured explicitly and are not inferred from the server IP.

The current interaction is still text-first, with experimental speech recognition. The direction is speech input followed by spoken replies, then images, video, audio, and links handled in the same turn.

## Direction

| Stage | Scope | Status |
|---|---|---|
| Now | Text chat, long-term memory, tools, time, and multi-location weather | Stable |
| Experimental | Speech input to text; transcripts are returned for verification and do not enter chat | Experimental |
| Next | Convert text replies to speech and send them | In development |
| Later | Understand and answer with images, video, audio, and links in one turn | In development |

<table>
<tr>
<td width="50%">

### Character and memory

Character cards, lore, forms of address, history, and long-term memories are stored separately. Retrieval combines keywords and vectors, with either session or global scope.

</td>
<td width="50%">

### Extension points

Perception sources, model tools, and chat commands each have a registration point. Turn-specific information is appended to the user input instead of the system prompt, preserving prefix caching.

</td>
</tr>
<tr>
<td width="50%">

### Conversation runtime

Replies can be segmented. Failed text stays queued and a visible notice is sent; files and images retry one item per inbound message, then stop after 6 hours or 3 consecutive failures. A proactive message counts toward the daily limit only after successful delivery.

</td>
<td width="50%">

### Real-world context

Each turn includes the current time and weather for configured places. Locations are explicit rather than inferred from the server IP, and each place label is shown with its weather.

</td>
</tr>
</table>

## Stack and implementation

| Layer | Implementation |
|---|---|
| Runtime | Node.js 20+ with native ES Modules and no web framework |
| Channel | ClawBot / iLink long polling, with chunked encrypted media and segmented replies |
| Models | OpenAI-compatible HTTP APIs; providers, models, and keys are switchable |
| Storage | JSON collections in `data/` for configuration, sessions, memories, and vectors |
| Retrieval | Keyword search fused with in-process cosine vector search |
| Context | Stable persona text stays in the system prompt; turn-specific data follows the user input |
| Extensions | Commands, perception sources, and model tools register separately and are composed by `src/app.js` |
| Speech | SILK decoding through `silk-wasm`, followed by an external recognition API |
| Deployment | Docker image based on `node:20-bookworm-slim`, with `tini` as the process supervisor |

## Status

| Module | Includes | Status |
|---|---|---|
| Character | Multi-user sessions, cards, lore, forms of address | Stable |
| Memory | Long-term memory, keyword and vector retrieval | Stable |
| Model | Provider switching, tool calls, task delegation | Stable |
| Perception | Current time, multi-location weather, previous day and forecast | Stable |
| Runtime | Proactive messages, segmented replies, bounded retries | Stable |
| Speech | Speech to text | Experimental; verification output only by default |
| Planned perception | Text to speech, video understanding, link understanding | In development |

## Start

```bash
npm install
npm start
node src/cli/selftest.js
```

The first launch starts the channel login flow. The login page renders its QR code locally instead of loading the content returned by WeChat, and refreshes when the code changes. Credentials remain in `data/` and are reused after a restart. See [docs/Deployment.md](docs/Deployment.md).

## Documentation

| Document | Contents |
|---|---|
| [Commands](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Commands) | All commands, arguments, and feature status |
| [Examples](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Examples) | Setup flow from model access through weather and speech |
| [Import formats](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Import-Formats) | JSON for cards, lore, memories, sessions, and configuration |
| [Deployment](docs/Deployment.md) | Local setup, Docker Compose, and VPS deployment |
| [Development](https://github.com/JHPatchouli/clawbot-roleplay/wiki/Development) | Extension points for commands, perception, tools, and tests |

## 许可 / License

[AGPL-3.0](LICENSE)。可以学习、修改和使用；修改后再分发或通过网络提供服务时，必须以同样协议公开对应源码。

You may study, modify, and use this project. Distributing a modified version or serving it over a network requires releasing the corresponding source under the same license.
