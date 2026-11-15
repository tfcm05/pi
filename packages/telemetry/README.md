# pi-telemetry

给 pi 各包用的显式 `TelemetryContext` / `TelemetrySpan` 契约，默认是 noop。

- `NOOP_TELEMETRY_CONTEXT`
- 可选的内存态参考适配器
- 不带 exporter，也没有全局 current-span

`pi-ai` 等在接线时以参数方式接收 context。本地运行多半保持 noop。
