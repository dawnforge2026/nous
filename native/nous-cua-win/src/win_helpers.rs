use crate::protocol::{DesktopCuaActionName, DesktopCuaErrorCode, HelperError};
use std::sync::mpsc;
use std::time::Duration;

/// Bounded wait for a single COM MTA worker RPC reply so wedged UIA/WGC calls never deadlock
/// the helper process indefinitely.
pub const MTA_WORKER_TIMEOUT: Duration = Duration::from_secs(12);

/// Bounded wait during `WinDesktopCuaDriver::shutdown()` before detaching a wedged MTA thread.
pub const MTA_SHUTDOWN_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Normalizes Windows scroll `amount` identically to Linux (`nous-cua-linux`):
/// small values (`< 60`) represent wheel notches, while pixel-like values (`>= 60`, e.g. `300`)
/// are scaled by `/ 100`, both clamped to `[1, 30]` notches before multiplying by `WHEEL_DELTA` (120).
pub fn normalize_scroll_notches(amount: u32) -> i32 {
    let notches = if amount >= 60 {
        (amount / 100).clamp(1, 30)
    } else {
        amount.clamp(1, 30)
    };
    notches as i32
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TextInputFallbackStep {
    SelectAll,
    Backspace,
    TypeUnicode(String),
}

/// Plans the SendInput sequence for foreground `type_text` / `set_value` fallback when UIA
/// `ValuePattern::SetValue` is unavailable:
/// - `set_value` sends `Ctrl+A` first so existing text is replaced instead of appended, and sends
///   `Backspace` when clearing to an empty string.
/// - `type_text` injects Unicode keystrokes directly without selecting existing text.
pub fn plan_text_input_fallback(
    action: DesktopCuaActionName,
    text: &str,
) -> Vec<TextInputFallbackStep> {
    let mut steps = Vec::new();
    if action == DesktopCuaActionName::SetValue {
        steps.push(TextInputFallbackStep::SelectAll);
        if text.is_empty() {
            steps.push(TextInputFallbackStep::Backspace);
        } else {
            steps.push(TextInputFallbackStep::TypeUnicode(text.to_string()));
        }
    } else if !text.is_empty() {
        steps.push(TextInputFallbackStep::TypeUnicode(text.to_string()));
    }
    steps
}

/// Receives a reply from the COM MTA worker with a strict timeout.
/// Returns `(result, channel_failed)` where `channel_failed == true` indicates the worker
/// timed out or disconnected (and should be detached/restarted), as opposed to a normal
/// application-level `Err(HelperError)` returned by a healthy worker.
pub fn recv_mta_reply_checked<T>(
    rx: &mpsc::Receiver<Result<T, HelperError>>,
    timeout: Duration,
    operation: &str,
    window_id: Option<&str>,
) -> (Result<T, HelperError>, bool) {
    match rx.recv_timeout(timeout) {
        Ok(res) => (res, false),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!(
                    "COM MTA worker timed out after {}ms during {operation}.",
                    timeout.as_millis()
                ),
            );
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            (Err(err), true)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!("COM MTA worker terminated unexpectedly during {operation}."),
            );
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            (Err(err), true)
        }
    }
}

/// Convenience wrapper returning only the bounded `Result<T, HelperError>`.
pub fn recv_mta_reply<T>(
    rx: &mpsc::Receiver<Result<T, HelperError>>,
    timeout: Duration,
    operation: &str,
    window_id: Option<&str>,
) -> Result<T, HelperError> {
    recv_mta_reply_checked(rx, timeout, operation, window_id).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_scroll_notches_identically_to_linux() {
        assert_eq!(normalize_scroll_notches(300), 3);
        assert_eq!(normalize_scroll_notches(3), 3);
        assert_eq!(normalize_scroll_notches(0), 1);
        assert_eq!(normalize_scroll_notches(1), 1);
        assert_eq!(normalize_scroll_notches(59), 30);
        assert_eq!(normalize_scroll_notches(60), 1);
        assert_eq!(normalize_scroll_notches(120), 1);
        assert_eq!(normalize_scroll_notches(500), 5);
        assert_eq!(normalize_scroll_notches(20_000), 30);
    }

    #[test]
    fn plans_set_value_ctrl_a_and_backspace_fallback_steps() {
        assert_eq!(
            plan_text_input_fallback(DesktopCuaActionName::SetValue, "replacement"),
            vec![
                TextInputFallbackStep::SelectAll,
                TextInputFallbackStep::TypeUnicode("replacement".to_string()),
            ]
        );
        assert_eq!(
            plan_text_input_fallback(DesktopCuaActionName::SetValue, ""),
            vec![
                TextInputFallbackStep::SelectAll,
                TextInputFallbackStep::Backspace,
            ]
        );
        assert_eq!(
            plan_text_input_fallback(DesktopCuaActionName::TypeText, "append"),
            vec![TextInputFallbackStep::TypeUnicode("append".to_string())]
        );
        assert_eq!(
            plan_text_input_fallback(DesktopCuaActionName::TypeText, ""),
            Vec::<TextInputFallbackStep>::new()
        );
    }

    #[test]
    fn bounded_mta_reply_returns_timeout_and_disconnect_errors_cleanly() {
        // 1. Healthy success reply.
        let (tx, rx) = mpsc::channel::<Result<u32, HelperError>>();
        tx.send(Ok(42)).unwrap();
        let (res, failed) = recv_mta_reply_checked(&rx, Duration::from_millis(50), "snapshot", None);
        assert!(!failed);
        assert_eq!(res.unwrap(), 42);

        // 2. Healthy worker returning an application error must NOT mark channel_failed.
        let (tx, rx) = mpsc::channel::<Result<u32, HelperError>>();
        tx.send(Err(HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            "missing",
        )))
        .unwrap();
        let (res, failed) =
            recv_mta_reply_checked(&rx, Duration::from_millis(50), "snapshot", Some("win_1"));
        assert!(!failed);
        assert_eq!(
            res.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::WindowNotFound)
        );

        // 3. Hung worker triggers bounded timeout without deadlocking.
        let (_held_tx, rx) = mpsc::channel::<Result<u32, HelperError>>();
        let (res, failed) = recv_mta_reply_checked(
            &rx,
            Duration::from_millis(25),
            "capture_screenshot",
            Some("win_hung"),
        );
        assert!(failed);
        let err = res.unwrap_err();
        assert_eq!(err.error_code, Some(DesktopCuaErrorCode::HelperUnavailable));
        assert!(err.message.contains("timed out"));
        assert_eq!(err.window_id.as_deref(), Some("win_hung"));

        // 4. Dropped sender returns disconnected error cleanly.
        let (tx, rx) = mpsc::channel::<Result<u32, HelperError>>();
        drop(tx);
        let err = recv_mta_reply(&rx, Duration::from_millis(50), "execute_action", None).unwrap_err();
        assert_eq!(err.error_code, Some(DesktopCuaErrorCode::HelperUnavailable));
        assert!(err.message.contains("terminated unexpectedly"));
    }
}
