# 变更记录

## 2026-11-03

- 主动开口不再由框架随机决定。模型可以选择随机开口，或设置带具体事项的定时提醒。
- 定时提醒会保存事项内容；只给时间、不写事项时不会生效。
- 框架保留安全边界：间隔 10～720 分钟、距上次说话至少 10 分钟、每天最多 6 次、23 点到 9 点不打扰。超出范围会被夹取，并把最终值告诉模型。

## 2026-10-30

- 修复 Responses API 图片请求：Chat Completions 的 `image_url` 对象会转成 Responses 的 `input_image`，不再导致 HTTP 422。
- Responses 请求只保留原生的 `reasoning` 与 `text.format`，不再混入 `thinking`、`reasoning_effort` 和 `response_format`。
- 空回复与工具上限的催促改为用户消息，避免系统消息出现在用户消息之后导致 HTTP 400。
- 文本待发队列的队头连续失败超过 10 次后，按指数退避暂停自动补发，最长一小时；内容不会丢失。
- 修复 Responses 工具继续请求：保留并回传 `call_id`，不再误用 output item 的 `id`，避免「No tool output found」HTTP 400。
