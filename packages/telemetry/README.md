# pi-telemetry

Explicit `TelemetryContext` / `TelemetrySpan` contracts for pi packages. Default is noop.

- `NOOP_TELEMETRY_CONTEXT`
- optional in-memory reference adapter
- no exporter, no global current-span

`pi-ai` and friends take context as an argument when wired. Most local runs leave it noop.
