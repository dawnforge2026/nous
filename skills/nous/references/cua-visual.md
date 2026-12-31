# Optional "System 1" Visual Grounding Fallback (`nous_cua_ground_visual` / `nous cua ground-visual`)

Use System 1 visual grounding **only** as an optional fallback when normal accessibility-tree CUA (`browser`, `computer`, or `mobile`) encounters an unstructured surface (`<canvas>`, WebGL, games, remote desktops, or custom-drawn controls exposing `<4` interactive A11y nodes).

## Architecture & Guardrails
- **Zero Cost / Zero Latency on Normal Workflows**: Disabled by default (`enabled: false`). When enabled, calls passing `a11yNodeCount >= 4` without `force: true` fail fast with `VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT` (`estimatedMicroUsd: 0`).
- **Stage 0 — Zero-Cost Cross-Platform Local OCR**: When `preferLocalOcr` is enabled (default `true`):
  - On **macOS**, compiles the static Apple Vision OCR helper once via `swiftc -O` into a deterministic hash-keyed cached binary under `os.tmpdir()` (falling back to `swift` if `swiftc` is absent) for sub-second zero-cost runs (`estimatedMicroUsd: 0`), falling back to Tesseract if Vision is unavailable or returns no text.
  - On **Linux / Windows**, invokes `tesseract <image> stdout --psm 6 [-l chi_sim+eng|eng] tsv` directly (auto-probing installed languages once per process and grouping contiguous line tokens including CJK phrases + word boxes) to short-circuit the VLM at zero cost.
- **Stage 1 + Stage 2 — 2-Stage Crop-Zoom VLM**: When local OCR does not match (e.g. unlabeled icons), compacts the image (`<= 512 KiB`) and queries any user-configured OpenAI-compatible 7B grounding VLM (such as local vLLM/Ollama `Holo1.5-7B`, `UI-TARS-1.5-7B`, or `Qwen-VL`), then crops a bounded `~35%` ROI around the Stage 1 coordinate, re-queries the VLM for fine offset refinement, and projects back to full-frame `pointNorm` and `pointLogical`.
- **Security & Secret Isolation**:
  - Reads screenshot bytes strictly from Hub `ArtifactStore` by `artifactId` (never arbitrary local filesystem paths).
  - API keys are referenced only by environment variable name (`apiKeyEnvVar`) and stay strictly Hub-side; never logged or returned in events/errors.
  - Cloud metadata endpoints (`169.254.169.254`, `100.100.100.200`, `metadata.google.internal`, etc.) and embedded URL credentials are blocked; loopback (`127.0.0.1` / `localhost` / `[::1]`) is allowed by default for local Ollama/vLLM and can be disabled with `allowLoopback: false`.
  - Every result is tagged `untrustedVisualHint: true` — visual grounding is `[L0]` read-only and **never** grants L2 approval.

## Hub Environment Configuration
```bash
NOUS_VISUAL_GROUNDING_ENABLED=true
NOUS_VISUAL_GROUNDING_BASE_URL=http://127.0.0.1:11434/v1
NOUS_VISUAL_GROUNDING_MODEL=UI-TARS-1.5-7B
NOUS_VISUAL_GROUNDING_API_KEY_ENV=VISUAL_GROUNDING_API_KEY   # optional; env var name only
NOUS_VISUAL_GROUNDING_PREFER_LOCAL_OCR=true
NOUS_VISUAL_GROUNDING_TWO_STAGE_ZOOM=true
NOUS_VISUAL_GROUNDING_TIMEOUT_MS=15000
NOUS_VISUAL_GROUNDING_MAX_MICRO_USD=5000                     # $0.005 hard per-call cap
```

## CLI Usage (`--json`)
```bash
# Inspect sanitized Hub visual grounding status (zero secrets)
nous cua ground-visual-config --json

# Locate an element inside an existing screenshot artifact (e.g. from nous mobile/computer/browser screenshot)
nous cua ground-visual \
  --artifact art_0123456789abcdef \
  --query "Red Submit button" \
  --logical-size 402x874 \
  --a11y-node-count 1 \
  --json

# Override A11y gate or disable Stage 2 zoom / local OCR
nous cua ground-visual \
  --artifact art_0123456789abcdef \
  --query "Settings gear icon" \
  --force \
  --crop-hint 0.7,0.0,0.3,0.2 \
  --no-local-ocr \
  --json
```

## Hub MCP Tool (`nous_cua_ground_visual`) & REST API
- **MCP Tool**: `nous_cua_ground_visual` (`level: "L0"`, `group: "browser"` — enabled in default `all` and `ops-cua` presets, excluded from pure-coder/readonly bots to keep KV prefix caches compact)
- **REST Endpoints**:
  - `POST /api/v1/cua/ground-visual` — accepts `VisualGroundingRequest` JSON and returns `VisualGroundingResult` (`pointNorm`, `pointLogical`, `boundingBoxNorm`, `confidence`, `backend`, `durationMs`, `estimatedMicroUsd`, `untrustedVisualHint: true`).
  - `GET /api/v1/cua/ground-visual/config` — returns sanitized Hub configuration metadata including read-only `localOcrCapabilities` (`{ darwinVision, tesseract, tesseractLangs }`, zero secrets or host paths).

## Passing Grounded Coordinates to CUA Actions
- **Mobile CUA**: pass `pointNorm` with `pointSpace: "screen_norm"` to `nous_mobile_act(action="tap", point={ x: pointNorm.x, y: pointNorm.y, space: "screen_norm" })` (or `pointLogical` when targeting logical points).
- **Desktop CUA**: pass `pointNorm` with `pointSpace: "window_norm"` to `nous_computer_click`.
- **Browser CUA**: pass `pointLogical` (matching viewport dimensions) to `nous_browser_act`.
