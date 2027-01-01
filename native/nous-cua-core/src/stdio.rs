use crate::cache::CachedNode;
use crate::protocol::{
    DesktopCuaActionParams, DesktopCuaActionResult, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode, DesktopCuaProvider,
    DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaSessionState, DesktopCuaSnapshotParams,
    DesktopCuaWindowInfo, DesktopCuaWindowsParams, DesktopCuaWindowsResult, HelperError,
    JsonRpcResponse, JSONRPC_INVALID_REQUEST, JSONRPC_PARSE_ERROR,
};
use crate::router::{DesktopCuaDriver, ResolvedPoint, Router, ScreenshotCapture, SnapshotCapture};
use std::io::{self, BufRead, Write};

/// Default hard maximum NDJSON frame size in bytes (16 MiB — matches macOS `NdjsonFrameBuffer`).
pub const DEFAULT_MAX_NDJSON_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Result of reading a single bounded NDJSON line from a `BufRead` stream.
#[derive(Debug, PartialEq, Eq)]
pub enum BoundedLineRead {
    /// Complete valid UTF-8 line (without trailing `\n` or `\r\n`).
    Line(String),
    /// Line exceeded `max_bytes`; remaining bytes up to the next `\n` (or EOF) were drained
    /// without allocating unbounded memory.
    Oversized { limit_bytes: usize },
    /// Line contained invalid UTF-8 bytes.
    InvalidUtf8,
    /// Clean EOF reached with no remaining bytes.
    Eof,
}

/// Reads one newline-delimited line enforcing a strict `max_bytes` upper bound on allocated memory.
///
/// Never allocates more than `max_bytes` bytes even if a peer sends gigabytes without a newline:
/// once the bound is exceeded, the buffer is cleared and remaining bytes until `\n` (or EOF) are
/// discarded directly from the reader's internal buffer.
pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<BoundedLineRead> {
    let limit = max_bytes.max(1);
    let mut buf: Vec<u8> = Vec::new();
    let mut oversized = false;
    let mut saw_any_byte = false;

    loop {
        let available = match reader.fill_buf() {
            Ok(chunk) => chunk,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };

        if available.is_empty() {
            if !saw_any_byte {
                return Ok(BoundedLineRead::Eof);
            }
            break;
        }

        saw_any_byte = true;

        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            if !oversized {
                let slice = &available[..nl_pos];
                if buf.len().saturating_add(slice.len()) > limit {
                    buf.clear();
                    oversized = true;
                } else {
                    buf.extend_from_slice(slice);
                }
            }
            reader.consume(nl_pos + 1);
            break;
        } else {
            let chunk_len = available.len();
            if !oversized {
                if buf.len().saturating_add(chunk_len) > limit {
                    buf.clear();
                    oversized = true;
                } else {
                    buf.extend_from_slice(available);
                }
            }
            reader.consume(chunk_len);
        }
    }

    if oversized {
        return Ok(BoundedLineRead::Oversized { limit_bytes: limit });
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    match String::from_utf8(buf) {
        Ok(line) => Ok(BoundedLineRead::Line(line)),
        Err(_) => Ok(BoundedLineRead::InvalidUtf8),
    }
}

/// Runs the bounded NDJSON JSON-RPC 2.0 loop over arbitrary `BufRead` / `Write` streams.
pub fn run_ndjson_loop_io<D, R, W>(
    router: &mut Router<D>,
    reader: &mut R,
    writer: &mut W,
    helper_name: &str,
    max_line_bytes: usize,
) where
    D: DesktopCuaDriver,
    R: BufRead,
    W: Write,
{
    loop {
        match read_bounded_line(reader, max_line_bytes) {
            Ok(BoundedLineRead::Eof) => break,
            Ok(BoundedLineRead::Oversized { limit_bytes }) => {
                let resp = JsonRpcResponse::err(
                    None,
                    HelperError::rpc(
                        JSONRPC_INVALID_REQUEST,
                        format!(
                            "NDJSON frame exceeds maximum allowed size ({limit_bytes} bytes)."
                        ),
                    )
                    .to_jsonrpc_error(),
                );
                let line = serde_json::to_string(&resp).unwrap_or_else(|_| {
                    r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"NDJSON frame exceeds maximum allowed size"}}"#
                        .to_string()
                });
                if writeln!(writer, "{line}").is_err() || writer.flush().is_err() {
                    break;
                }
            }
            Ok(BoundedLineRead::InvalidUtf8) => {
                let resp = JsonRpcResponse::err(
                    None,
                    HelperError::rpc(JSONRPC_PARSE_ERROR, "Parse error: invalid UTF-8 input")
                        .to_jsonrpc_error(),
                );
                let line = serde_json::to_string(&resp).unwrap_or_else(|_| {
                    r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error: invalid UTF-8 input"}}"#
                        .to_string()
                });
                if writeln!(writer, "{line}").is_err() || writer.flush().is_err() {
                    break;
                }
            }
            Ok(BoundedLineRead::Line(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let response_line = router.handle_line(trimmed);
                if writeln!(writer, "{response_line}").is_err() || writer.flush().is_err() {
                    break;
                }
                if router.should_exit() {
                    break;
                }
            }
            Err(err) => {
                eprintln!("[{helper_name}] stdin read error: {err}");
                break;
            }
        }
    }
}

/// Runs the bounded NDJSON JSON-RPC 2.0 loop on process `stdin` / `stdout`.
pub fn run_ndjson_stdio_loop<D: DesktopCuaDriver>(mut router: Router<D>, helper_name: &str) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = io::BufWriter::new(stdout.lock());
    run_ndjson_loop_io(
        &mut router,
        &mut reader,
        &mut writer,
        helper_name,
        DEFAULT_MAX_NDJSON_LINE_BYTES,
    );
}

/// Fallback driver used when a platform helper binary is compiled on a non-target OS
/// (e.g. `nous-cua-win` tested on Linux CI).
pub struct UnsupportedPlatformDriver {
    pub helper_name: &'static str,
    pub helper_version: &'static str,
    pub unavailable_message: &'static str,
}

impl UnsupportedPlatformDriver {
    pub const fn new(
        helper_name: &'static str,
        helper_version: &'static str,
        unavailable_message: &'static str,
    ) -> Self {
        Self {
            helper_name,
            helper_version,
            unavailable_message,
        }
    }

    fn err(&self) -> HelperError {
        HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            self.unavailable_message,
        )
    }
}

impl DesktopCuaDriver for UnsupportedPlatformDriver {
    type NodeHandle = ();

    fn capabilities(
        &mut self,
        _params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        Ok(DesktopCuaCapabilities {
            available: false,
            provider: DesktopCuaProvider::None,
            background_input: false,
            helper_version: Some(self.helper_version.to_string()),
            responsible_process: Some(self.helper_name.to_string()),
            session_state: Some(DesktopCuaSessionState::Unknown),
            permissions: None,
            unavailable_reason: Some(DesktopCuaErrorCode::HelperUnavailable),
        })
    }

    fn list_apps(
        &mut self,
        _params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError> {
        Err(self.err())
    }

    fn list_windows(
        &mut self,
        _params: &DesktopCuaWindowsParams,
    ) -> Result<DesktopCuaWindowsResult, HelperError> {
        Err(self.err())
    }

    fn get_window(&mut self, _window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError> {
        Err(self.err())
    }

    fn capture_snapshot(
        &mut self,
        _window: &DesktopCuaWindowInfo,
        _params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture<Self::NodeHandle>, HelperError> {
        Err(self.err())
    }

    fn capture_screenshot(
        &mut self,
        _window: Option<&DesktopCuaWindowInfo>,
        _params: &DesktopCuaScreenshotParams,
        _cached_password_rects: &[DesktopCuaRect],
        _cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError> {
        Err(self.err())
    }

    fn execute_action(
        &mut self,
        _window: Option<&DesktopCuaWindowInfo>,
        _params: &DesktopCuaActionParams,
        _target: Option<&CachedNode<Self::NodeHandle>>,
        _resolved_point: Option<ResolvedPoint>,
        _resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        Err(self.err())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::HELPER_VERSION;
    use serde_json::Value;
    use std::io::Cursor;

    #[test]
    fn read_bounded_line_accepts_valid_lines_crlf_and_trailing_eof() {
        let mut cursor = Cursor::new(b"hello\nworld\r\nfinal".as_slice());
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Line("hello".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Line("world".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Line("final".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Eof
        );
    }

    #[test]
    fn read_bounded_line_rejects_oversized_frame_and_recovers_on_next_line() {
        let mut input = vec![b'x'; 200];
        input.push(b'\n');
        input.extend_from_slice(b"{\"ok\":true}\n");
        let mut cursor = Cursor::new(input);

        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLineRead::Oversized { limit_bytes: 64 }
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLineRead::Line("{\"ok\":true}".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLineRead::Eof
        );
    }

    #[test]
    fn read_bounded_line_rejects_oversized_trailing_frame_without_newline() {
        let input = vec![b'a'; 128];
        let mut cursor = Cursor::new(input);
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Oversized { limit_bytes: 32 }
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 32).unwrap(),
            BoundedLineRead::Eof
        );
    }

    #[test]
    fn ndjson_loop_returns_jsonrpc_error_for_oversized_and_invalid_utf8_and_continues() {
        let driver = UnsupportedPlatformDriver::new(
            "nous-cua-test",
            HELPER_VERSION,
            "unsupported in test",
        );
        let mut router = Router::new(driver);

        let mut raw = Vec::new();
        // 1. Blank line (ignored)
        raw.extend_from_slice(b"   \n");
        // 2. Oversized line (> 128 bytes)
        raw.extend_from_slice(&vec![b'Z'; 300]);
        raw.push(b'\n');
        // 3. Invalid UTF-8 line
        raw.extend_from_slice(&[0xff, 0xfe, b'\n']);
        // 4. Valid ping
        raw.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}\n");
        // 5. Valid shutdown
        raw.extend_from_slice(
            b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"shutdown\",\"params\":{}}\n",
        );
        // 6. Extra line after shutdown (must not be processed)
        raw.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\",\"params\":{}}\n");

        let mut reader = Cursor::new(raw);
        let mut out = Vec::new();
        run_ndjson_loop_io(&mut router, &mut reader, &mut out, "nous-cua-test", 128);

        let output = String::from_utf8(out).unwrap();
        let lines: Vec<Value> = output
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();

        assert_eq!(lines.len(), 4);
        // Oversized -> -32600
        assert_eq!(lines[0]["error"]["code"], JSONRPC_INVALID_REQUEST);
        assert!(lines[0]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("128 bytes"));
        // Invalid UTF-8 -> -32700
        assert_eq!(lines[1]["error"]["code"], JSONRPC_PARSE_ERROR);
        // Ping succeeded
        assert_eq!(lines[2]["id"], 1);
        assert_eq!(lines[2]["result"]["ok"], true);
        // Shutdown succeeded and exited loop before id=3
        assert_eq!(lines[3]["id"], 2);
        assert_eq!(lines[3]["result"]["ok"], true);
        assert!(router.should_exit());
    }
}
