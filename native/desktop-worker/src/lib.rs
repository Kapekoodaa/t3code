//! Persistent desktop sidecar.
//!
//! One process keeps the capture handle and the input context warm.
//! The server talks to it over a length-prefixed pipe. Frames and actions
//! are encoded here so tests do not need a display.

mod os_backend;
mod pipe;
mod protocol;
mod session;
mod vision;

pub use pipe::{pipe_announce, serve_worker};
pub use protocol::{
    decode_outgoing, encode_request, Action, ActionKind, DisplayInfo, FrameBody, Incoming,
    Outgoing, Request, PROTOCOL_VERSION,
};
pub use session::{
    Capturer, Clock, FakeCapture, FakePointer, ManualClock, Pointer, PointerCall, SystemClock,
    Worker, WorkerError,
};
pub use vision::{fit_within, next_jpeg_quality, prepare_view, tile_hash, FramePurpose};

/// Boot the real capture and input devices, then serve one client at a time.
pub fn boot_and_serve() -> Result<(), String> {
    let worker = os_backend::boot()?;
    serve_worker(std::process::id(), worker).map_err(|err| err.to_string())
}
