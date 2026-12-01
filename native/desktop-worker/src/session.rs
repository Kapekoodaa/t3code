//! Session, human-yield latch, and batched actions.
//!
//! Capture and input are traits. Tests use fakes, so they do not need a display.

use crate::protocol::{
    Action, ActionKind, DisplayInfo, FrameBody, Incoming, Outgoing, Request, ERR_BAD_ACTION,
    ERR_BAD_FRAME, ERR_BAD_VERSION, ERR_CAPTURE, ERR_HUMAN_OVERRIDE, ERR_INPUT, ERR_NO_SESSION,
    ERR_OUT_OF_DISPLAY, ERR_UNKNOWN, OP_ACT, OP_CAPTURE, OP_ERROR, OP_HELLO, OP_LIST, OP_OVERRIDE,
    OP_START, OP_STOP, OP_SUBSCRIBE, PROTOCOL_VERSION,
};
use crate::protocol::{decode_request, encode_frame, encode_outgoing};
use crate::vision::{
    next_jpeg_quality, prepare_view_if_changed, FramePurpose, AGENT_QUALITY, LIVE_QUALITY,
};
use image::RgbaImage;
use std::time::{Duration, Instant};
use std::sync::mpsc::{SyncSender, TrySendError};

pub const AGENT_GRACE_MS: u64 = 50;
pub const HUMAN_MOVE_PX: i32 = 4;
pub const MICRO_MIN_MS: u16 = 15;
pub const MICRO_MAX_MS: u16 = 50;
pub const PAINT_SETTLE_MS: u64 = 20;
pub const WAIT_MAX_MS: u16 = 2_000;
pub const MODE_LOCKED: u8 = 0;
pub const MODE_SHARED: u8 = 1;
pub const PURPOSE_LIVE: u8 = 0;
pub const PURPOSE_AGENT: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerError {
    pub code: u16,
    pub message: String,
}

impl WorkerError {
    fn new(code: u16, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    fn no_session() -> Self {
        Self::new(ERR_NO_SESSION, "no desktop session")
    }

    fn out_of_display() -> Self {
        Self::new(ERR_OUT_OF_DISPLAY, "point is outside the locked display")
    }

    fn human() -> Self {
        Self::new(ERR_HUMAN_OVERRIDE, "human has the pointer")
    }

    fn capture(message: impl Into<String>) -> Self {
        Self::new(ERR_CAPTURE, message)
    }

    fn input(message: impl Into<String>) -> Self {
        Self::new(ERR_INPUT, message)
    }

    fn bad_action(message: impl Into<String>) -> Self {
        Self::new(ERR_BAD_ACTION, message)
    }
}

pub trait Clock {
    fn now_ms(&self) -> u64;
    fn sleep_ms(&mut self, ms: u64);
}

pub struct SystemClock {
    started: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self { started: Instant::now() }
    }
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn sleep_ms(&mut self, ms: u64) {
        if ms > 0 {
            std::thread::sleep(Duration::from_millis(ms));
        }
    }
}

pub struct ManualClock {
    pub now: u64,
    pub slept: Vec<u64>,
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn sleep_ms(&mut self, ms: u64) {
        self.slept.push(ms);
        self.now = self.now.saturating_add(ms);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ButtonDir {
    Click,
    Press,
    Release,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PointerCall {
    Move(i32, i32),
    Button(MouseButton, ButtonDir),
    Scroll(i32, i32),
    Text(String),
    Key(String),
}

pub trait Capturer {
    fn list(&mut self) -> Result<Vec<DisplayInfo>, String>;
    fn watch(&mut self, display_id: u32) -> Result<(), String>;
    fn grab(&mut self, display_id: u32) -> Result<RgbaImage, String>;
    fn foreground_title(&mut self) -> Option<String>;
}

pub trait Pointer {
    fn move_abs(&mut self, x: i32, y: i32) -> Result<(), String>;
    fn button(&mut self, button: MouseButton, dir: ButtonDir) -> Result<(), String>;
    fn scroll(&mut self, dx: i32, dy: i32) -> Result<(), String>;
    fn type_text(&mut self, text: &str) -> Result<(), String>;
    fn key_chord(&mut self, key: &str) -> Result<(), String>;
    fn cursor(&mut self) -> Result<(i32, i32), String>;
    fn escape_down(&mut self) -> bool;
}

pub struct FakeCapture {
    pub displays: Vec<DisplayInfo>,
    pub image: RgbaImage,
    pub grabs: u32,
    pub title: Option<String>,
    pub watched: Option<u32>,
}

impl Capturer for FakeCapture {
    fn list(&mut self) -> Result<Vec<DisplayInfo>, String> {
        Ok(self.displays.clone())
    }

    fn watch(&mut self, display_id: u32) -> Result<(), String> {
        self.watched = Some(display_id);
        Ok(())
    }

    fn grab(&mut self, display_id: u32) -> Result<RgbaImage, String> {
        if !self.displays.iter().any(|display| display.id == display_id) {
            return Err("display missing".into());
        }
        self.grabs += 1;
        Ok(self.image.clone())
    }

    fn foreground_title(&mut self) -> Option<String> {
        self.title.clone()
    }
}

pub struct FakePointer {
    pub cursor: (i32, i32),
    pub escape: bool,
    pub calls: Vec<PointerCall>,
}

impl Pointer for FakePointer {
    fn move_abs(&mut self, x: i32, y: i32) -> Result<(), String> {
        self.calls.push(PointerCall::Move(x, y));
        self.cursor = (x, y);
        Ok(())
    }

    fn button(&mut self, button: MouseButton, dir: ButtonDir) -> Result<(), String> {
        self.calls.push(PointerCall::Button(button, dir));
        Ok(())
    }

    fn scroll(&mut self, dx: i32, dy: i32) -> Result<(), String> {
        self.calls.push(PointerCall::Scroll(dx, dy));
        Ok(())
    }

    fn type_text(&mut self, text: &str) -> Result<(), String> {
        self.calls.push(PointerCall::Text(text.to_string()));
        Ok(())
    }

    fn key_chord(&mut self, key: &str) -> Result<(), String> {
        self.calls.push(PointerCall::Key(key.to_string()));
        Ok(())
    }

    fn cursor(&mut self) -> Result<(i32, i32), String> {
        Ok(self.cursor)
    }

    fn escape_down(&mut self) -> bool {
        self.escape
    }
}

struct Session {
    id: u32,
    display: DisplayInfo,
    human_override: bool,
    last_agent: Option<(i32, i32)>,
    last_seen: Option<(i32, i32)>,
    grace_until: u64,
    last_hash_live: Option<u64>,
    last_hash_agent: Option<u64>,
    live_enabled: bool,
    live_fps: u16,
    last_live_ms: u64,
    ruler: bool,
    live_quality: u8,
    window_title: String,
}

pub struct Worker<C, P, K> {
    pub capture: C,
    pub pointer: P,
    pub clock: K,
    displays: Vec<DisplayInfo>,
    session: Option<Session>,
    next_session_id: u32,
    capture_ready: bool,
    input_ready: bool,
    pending: Vec<Outgoing>,
    event_sender: Option<SyncSender<Vec<u8>>>,
}

impl<C: Capturer, P: Pointer, K: Clock> Worker<C, P, K> {
    pub fn new(mut capture: C, pointer: P, clock: K) -> Self {
        let displays = capture.list().unwrap_or_default();
        let capture_ready = !displays.is_empty();
        Self {
            capture,
            pointer,
            clock,
            displays,
            session: None,
            next_session_id: 1,
            capture_ready,
            input_ready: true,
            pending: Vec::new(),
            event_sender: None,
        }
    }

    pub fn set_event_sender(&mut self, sender: Option<SyncSender<Vec<u8>>>) {
        self.event_sender = sender;
    }

    fn publish_cursor(&mut self, event: Outgoing) -> Result<(), WorkerError> {
        if let Some(sender) = &self.event_sender {
            match sender.try_send(pack(0, OP_ERROR, &event)) {
                Ok(()) | Err(TrySendError::Full(_)) => Ok(()),
                Err(TrySendError::Disconnected(_)) => Err(WorkerError::input("desktop viewer disconnected")),
            }
        } else {
            self.pending.push(event);
            Ok(())
        }
    }

    pub fn handle_frame(&mut self, opcode: u8, body: &[u8]) -> Vec<Vec<u8>> {
        let incoming = match decode_request(opcode, body) {
            Ok(incoming) => incoming,
            Err(err) => return vec![pack(0, OP_ERROR, &Outgoing::Error { code: ERR_BAD_FRAME, message: err.0 })],
        };
        let request_id = incoming.request_id;
        let (opcode, message, events) = self.dispatch(incoming);
        let mut frames = vec![pack(request_id, opcode, &message)];
        for event in events {
            frames.push(pack(0, OP_ERROR, &event));
        }
        frames
    }

    pub fn pump_live(&mut self) -> Option<Outgoing> {
        self.observe();
        let (enabled, fps, last_ms) = {
            let session = self.session.as_ref()?;
            (session.live_enabled, session.live_fps, session.last_live_ms)
        };
        if !enabled || fps == 0 {
            return None;
        }
        let interval = 1000 / u64::from(fps.max(1));
        let now = self.clock.now_ms();
        if last_ms != 0 && now.saturating_sub(last_ms) < interval {
            return None;
        }
        if let Some(session) = self.session.as_mut() {
            session.last_live_ms = now;
        }
        let frame = self.capture_body(PURPOSE_LIVE).ok()?;
        if frame.skipped {
            return None;
        }
        Some(Outgoing::Frame(frame))
    }

    fn dispatch(&mut self, incoming: Incoming) -> (u8, Outgoing, Vec<Outgoing>) {
        self.observe();
        let request_opcode = opcode_of(&incoming.request);
        let message = match self.dispatch_inner(incoming) {
            Ok(message) => message,
            Err(err) => Outgoing::Error { code: err.code, message: err.message },
        };
        let opcode = if matches!(message, Outgoing::Error { .. }) {
            OP_ERROR
        } else {
            request_opcode
        };
        let events = std::mem::take(&mut self.pending);
        (opcode, message, events)
    }

    fn dispatch_inner(&mut self, incoming: Incoming) -> Result<Outgoing, WorkerError> {
        match incoming.request {
            Request::Hello { version } => self.hello(version),
            Request::ListDisplays => Ok(Outgoing::Displays { displays: self.displays.clone() }),
            Request::StartSession { display_id, mode, live_fps, ruler } => self.start(display_id, mode, live_fps, ruler),
            Request::StopSession { session_id } => self.stop(session_id),
            Request::ActBatch { session_id, actions } => self.act(session_id, &actions).map(Outgoing::Frame),
            Request::Capture { session_id, purpose } => {
                self.require(session_id)?;
                self.capture_body(purpose).map(Outgoing::Frame)
            }
            Request::SetHumanOverride { session_id, enabled } => self.set_override(session_id, enabled),
            Request::SubscribeLive { session_id, enabled, fps } => self.subscribe(session_id, enabled, fps),
        }
    }

    fn hello(&mut self, version: u32) -> Result<Outgoing, WorkerError> {
        if version != PROTOCOL_VERSION {
            return Err(WorkerError::new(ERR_BAD_VERSION, "protocol version mismatch"));
        }
        match self.capture.list() {
            Ok(displays) => {
                self.capture_ready = !displays.is_empty();
                self.displays = displays;
            }
            Err(_) => self.capture_ready = false,
        }
        Ok(Outgoing::Hello {
            version: PROTOCOL_VERSION,
            capture_ready: self.capture_ready,
            input_ready: self.input_ready,
        })
    }

    fn start(&mut self, display_id: u32, mode: u8, live_fps: u16, ruler: bool) -> Result<Outgoing, WorkerError> {
        if mode != MODE_LOCKED && mode != MODE_SHARED {
            return Err(WorkerError::new(ERR_UNKNOWN, "unknown session mode"));
        }
        let display = self
            .displays
            .iter()
            .find(|display| display.id == display_id)
            .cloned()
            .ok_or_else(|| WorkerError::new(ERR_UNKNOWN, "display not found"))?;
        self.capture.watch(display.id).map_err(WorkerError::capture)?;
        let cursor = self.pointer.cursor().unwrap_or((display.x, display.y));
        let fps = if live_fps == 0 { 0 } else { live_fps.clamp(30, 60) };
        let session_id = self.next_session_id;
        self.next_session_id = self.next_session_id.saturating_add(1);
        self.session = Some(Session {
            id: session_id,
            display: display.clone(),
            human_override: false,
            last_agent: None,
            last_seen: Some(cursor),
            grace_until: 0,
            last_hash_live: None,
            last_hash_agent: None,
            live_enabled: fps > 0,
            live_fps: fps,
            last_live_ms: 0,
            ruler,
            live_quality: LIVE_QUALITY,
            window_title: String::new(),
        });
        Ok(Outgoing::Started { session_id, display })
    }

    fn stop(&mut self, session_id: u32) -> Result<Outgoing, WorkerError> {
        self.require(session_id)?;
        self.session = None;
        Ok(Outgoing::Stopped)
    }

    fn subscribe(&mut self, session_id: u32, enabled: bool, fps: u16) -> Result<Outgoing, WorkerError> {
        self.require(session_id)?;
        let fps = if !enabled || fps == 0 { 0 } else { fps.clamp(30, 60) };
        let session = self.session.as_mut().ok_or_else(WorkerError::no_session)?;
        session.live_enabled = fps > 0;
        session.live_fps = fps;
        session.last_live_ms = 0;
        session.last_hash_live = None;
        Ok(Outgoing::Subscribed { enabled: session.live_enabled })
    }

    fn set_override(&mut self, session_id: u32, enabled: bool) -> Result<Outgoing, WorkerError> {
        self.require(session_id)?;
        let cursor = self.pointer.cursor().ok();
        let session = self.session.as_mut().ok_or_else(WorkerError::no_session)?;
        session.human_override = enabled;
        if !enabled {
            session.last_agent = None;
            session.grace_until = 0;
            if let Some(cursor) = cursor {
                session.last_seen = Some(cursor);
            }
        }
        Ok(Outgoing::Override { human_override: enabled })
    }

    fn act(&mut self, session_id: u32, actions: &[Action]) -> Result<FrameBody, WorkerError> {
        self.require(session_id)?;
        if actions.len() > crate::protocol::MAX_ACTIONS {
            return Err(WorkerError::new(crate::protocol::ERR_TOO_MANY, "too many actions"));
        }
        if self.overridden() {
            return Err(WorkerError::human());
        }
        for (index, action) in actions.iter().enumerate() {
            if self.overridden() {
                return Err(WorkerError::human());
            }
            match action.kind {
                ActionKind::Wait => self.clock.sleep_ms(u64::from(action.delay_ms.min(WAIT_MAX_MS))),
                _ => {
                    if index > 0 {
                        self.clock.sleep_ms(micro_delay(action.delay_ms));
                    }
                    self.perform(action)?;
                }
            }
            self.observe();
            if self.overridden() {
                return Err(WorkerError::human());
            }
        }
        self.clock.sleep_ms(PAINT_SETTLE_MS);
        self.capture_body(PURPOSE_AGENT)
    }

    fn perform(&mut self, action: &Action) -> Result<(), WorkerError> {
        let display = self.session.as_ref().ok_or_else(WorkerError::no_session)?.display.clone();
        match action.kind {
            ActionKind::Move | ActionKind::Click | ActionKind::DoubleClick | ActionKind::RightClick => {
                self.ensure_local(&display, action.x, action.y)?;
                let (x, y) = display.to_absolute(action.x, action.y);
                self.move_to(&display, x, y)?;
                match action.kind {
                    ActionKind::Click => self.pointer.button(MouseButton::Left, ButtonDir::Click).map_err(WorkerError::input)?,
                    ActionKind::DoubleClick => {
                        self.pointer.button(MouseButton::Left, ButtonDir::Click).map_err(WorkerError::input)?;
                        self.pointer.button(MouseButton::Left, ButtonDir::Click).map_err(WorkerError::input)?;
                    }
                    ActionKind::RightClick => {
                        self.pointer.button(MouseButton::Right, ButtonDir::Click).map_err(WorkerError::input)?
                    }
                    _ => {}
                }
            }
            ActionKind::Drag => {
                self.ensure_local(&display, action.x, action.y)?;
                self.ensure_local(&display, action.x2, action.y2)?;
                let (x, y) = display.to_absolute(action.x, action.y);
                let (x2, y2) = display.to_absolute(action.x2, action.y2);
                self.move_to(&display, x, y)?;
                self.pointer.button(MouseButton::Left, ButtonDir::Press).map_err(WorkerError::input)?;
                let movement = self.move_to(&display, x2, y2);
                let release = self.pointer.button(MouseButton::Left, ButtonDir::Release).map_err(WorkerError::input);
                movement?;
                release?;
            }
            ActionKind::Scroll => {
                self.ensure_local(&display, action.x, action.y)?;
                let (x, y) = display.to_absolute(action.x, action.y);
                self.move_to(&display, x, y)?;
                self.pointer.scroll(action.scroll_x, action.scroll_y).map_err(WorkerError::input)?;
            }
            ActionKind::Type => {
                self.ensure_cursor_inside(&display)?;
                if action.text.is_empty() {
                    return Err(WorkerError::bad_action("type action needs text"));
                }
                self.pointer.type_text(&action.text).map_err(WorkerError::input)?;
            }
            ActionKind::KeyPress => {
                self.ensure_cursor_inside(&display)?;
                if action.key.is_empty() {
                    return Err(WorkerError::bad_action("key action needs a key"));
                }
                self.pointer.key_chord(&action.key).map_err(WorkerError::input)?;
            }
            ActionKind::Wait => {}
        }
        Ok(())
    }

    fn capture_body(&mut self, purpose: u8) -> Result<FrameBody, WorkerError> {
        let (session_id, display, ruler, quality, human) = {
            let session = self.session.as_ref().ok_or_else(WorkerError::no_session)?;
            let quality = if purpose == PURPOSE_AGENT { AGENT_QUALITY } else { session.live_quality };
            (session.id, session.display.clone(), session.ruler, quality, session.human_override)
        };
        let title = self.capture.foreground_title().unwrap_or_default();
        let image = self.capture.grab(display.id).map_err(WorkerError::capture)?;
        let purpose_enum = if purpose == PURPOSE_AGENT { FramePurpose::Agent } else { FramePurpose::Live };
        let previous = self.session.as_ref().and_then(|session|
            if purpose == PURPOSE_AGENT { session.last_hash_agent } else { session.last_hash_live });
        let prepared = prepare_view_if_changed(&image, purpose_enum, ruler, quality, previous).map_err(WorkerError::capture)?;
        let next_quality = next_jpeg_quality(quality, prepared.encode_ms, purpose_enum);
        let hash = prepared.hash;
        let width = prepared.image.width();
        let height = prepared.image.height();
        let jpeg = prepared.jpeg;
        let skipped = {
            let session = self.session.as_mut().ok_or_else(WorkerError::no_session)?;
            let previous = if purpose == PURPOSE_AGENT { session.last_hash_agent } else { session.last_hash_live };
            if purpose == PURPOSE_AGENT {
                session.last_hash_agent = Some(hash);
            } else {
                session.last_hash_live = Some(hash);
                if !jpeg.is_empty() { session.live_quality = next_quality; }
            }
            session.window_title = title.clone();
            previous == Some(hash)
        };
        let (cursor_x, cursor_y) = self.local_cursor(&display);
        Ok(FrameBody {
            session_id,
            display_id: display.id,
            width,
            height,
            display_width: display.width,
            display_height: display.height,
            cursor_x,
            cursor_y,
            human_override: human || self.overridden(),
            skipped,
            tile_hash: hash,
            jpeg: if skipped { Vec::new() } else { jpeg },
            window_title: title,
        })
    }

    fn observe(&mut self) {
        let escape = self.pointer.escape_down();
        let cursor = self.pointer.cursor().ok();
        let now = self.clock.now_ms();
        let Some(session) = self.session.as_mut() else {
            return;
        };
        if session.human_override {
            return;
        }
        let mut reason = None;
        if escape {
            session.human_override = true;
            reason = Some(1u8);
        } else if let Some((x, y)) = cursor {
            let far_from = |origin: (i32, i32)| (x - origin.0).abs() > HUMAN_MOVE_PX || (y - origin.1).abs() > HUMAN_MOVE_PX;
            if let Some(agent) = session.last_agent {
                if far_from(agent) && now > session.grace_until {
                    session.human_override = true;
                    reason = Some(0u8);
                } else if !far_from(agent) {
                    session.last_seen = Some((x, y));
                }
            } else if let Some(seen) = session.last_seen {
                if far_from(seen) {
                    session.human_override = true;
                    reason = Some(0u8);
                } else {
                    session.last_seen = Some((x, y));
                }
            } else {
                session.last_seen = Some((x, y));
            }
        }
        let Some(reason) = reason else {
            return;
        };
        let (abs_x, abs_y) = cursor.unwrap_or((0, 0));
        let (x, y) = local_point(&session.display, abs_x, abs_y);
        let event = Outgoing::Cursor {
            session_id: session.id,
            x,
            y,
            human_override: true,
            reason,
        };
        let _ = self.publish_cursor(event);
    }

    fn move_to(&mut self, display: &DisplayInfo, x: i32, y: i32) -> Result<(), WorkerError> {
        let (start_x, start_y) = self.pointer.cursor().map_err(WorkerError::input)?;
        let start_x = start_x.clamp(display.x, display.x + display.width as i32 - 1);
        let start_y = start_y.clamp(display.y, display.y + display.height as i32 - 1);
        let distance = f64::from(x - start_x).hypot(f64::from(y - start_y));
        let steps = ((distance / 12.0).ceil() as u32).clamp(1, 12);
        let mut previous = self.pointer.cursor().map_err(WorkerError::input)?;
        for step in 1..=steps {
            if step > 1 { self.clock.sleep_ms(8); }
            self.observe();
            let actual = self.pointer.cursor().map_err(WorkerError::input)?;
            if step > 1 && ((actual.0 - previous.0).abs() > HUMAN_MOVE_PX || (actual.1 - previous.1).abs() > HUMAN_MOVE_PX) {
                if let Some(session) = self.session.as_mut() {
                    session.human_override = true;
                    let (x, y) = local_point(&session.display, actual.0, actual.1);
                    let event = Outgoing::Cursor { session_id: session.id, x, y, human_override: true, reason: 0 };
                    self.publish_cursor(event)?;
                }
            }
            if self.overridden() { return Err(WorkerError::human()); }
            let progress = f64::from(step) / f64::from(steps);
            let next_x = start_x + (f64::from(x - start_x) * progress).round() as i32;
            let next_y = start_y + (f64::from(y - start_y) * progress).round() as i32;
            self.pointer.move_abs(next_x, next_y).map_err(WorkerError::input)?;
            previous = (next_x, next_y);
            self.note_agent(next_x, next_y)?;
        }
        Ok(())
    }

    fn note_agent(&mut self, x: i32, y: i32) -> Result<(), WorkerError> {
        let now = self.clock.now_ms();
        if let Some(session) = self.session.as_mut() {
            session.last_agent = Some((x, y));
            session.last_seen = Some((x, y));
            session.grace_until = now.saturating_add(AGENT_GRACE_MS);
        }
        if let Some(session) = &self.session {
            let (x, y) = local_point(&session.display, x, y);
            self.publish_cursor(Outgoing::Cursor { session_id: session.id, x, y, human_override: false, reason: 0 })?;
        }
        Ok(())
    }

    fn ensure_local(&self, display: &DisplayInfo, x: i32, y: i32) -> Result<(), WorkerError> {
        if display.contains_local(x, y) {
            Ok(())
        } else {
            Err(WorkerError::out_of_display())
        }
    }

    fn ensure_cursor_inside(&mut self, display: &DisplayInfo) -> Result<(), WorkerError> {
        let (x, y) = self.pointer.cursor().map_err(WorkerError::input)?;
        if x < display.x || y < display.y {
            return Err(WorkerError::out_of_display());
        }
        let local_x = x - display.x;
        let local_y = y - display.y;
        if display.contains_local(local_x, local_y) {
            Ok(())
        } else {
            Err(WorkerError::out_of_display())
        }
    }

    fn local_cursor(&mut self, display: &DisplayInfo) -> (i32, i32) {
        self.pointer
            .cursor()
            .map(|(x, y)| local_point(display, x, y))
            .unwrap_or((0, 0))
    }

    fn require(&self, session_id: u32) -> Result<(), WorkerError> {
        match &self.session {
            Some(session) if session.id == session_id => Ok(()),
            _ => Err(WorkerError::no_session()),
        }
    }

    fn overridden(&self) -> bool {
        self.session.as_ref().is_some_and(|session| session.human_override)
    }
}

impl<C: Capturer, P: Pointer> Worker<C, P, ManualClock> {
    pub fn set_now(&mut self, now: u64) {
        self.clock.now = now;
    }
}

fn local_point(display: &DisplayInfo, x: i32, y: i32) -> (i32, i32) {
    (x.saturating_sub(display.x), y.saturating_sub(display.y))
}

fn micro_delay(delay_ms: u16) -> u64 {
    let value = if delay_ms == 0 { MICRO_MIN_MS } else { delay_ms };
    u64::from(value.clamp(MICRO_MIN_MS, MICRO_MAX_MS))
}

fn opcode_of(request: &Request) -> u8 {
    match request {
        Request::Hello { .. } => OP_HELLO,
        Request::ListDisplays => OP_LIST,
        Request::StartSession { .. } => OP_START,
        Request::StopSession { .. } => OP_STOP,
        Request::ActBatch { .. } => OP_ACT,
        Request::Capture { .. } => OP_CAPTURE,
        Request::SetHumanOverride { .. } => OP_OVERRIDE,
        Request::SubscribeLive { .. } => OP_SUBSCRIBE,
    }
}

fn pack(request_id: u32, opcode: u8, message: &Outgoing) -> Vec<u8> {
    match encode_outgoing(request_id, opcode, message).and_then(|(opcode, body)| encode_frame(opcode, &body)) {
        Ok(frame) => frame,
        Err(err) => {
            let mut writer_body = Vec::new();
            writer_body.extend_from_slice(&request_id.to_le_bytes());
            writer_body.extend_from_slice(&ERR_BAD_FRAME.to_le_bytes());
            let text = err.0.into_bytes();
            let len = text.len().min(200) as u16;
            writer_body.extend_from_slice(&len.to_le_bytes());
            writer_body.extend_from_slice(&text[..len as usize]);
            let mut frame = Vec::new();
            let payload_len = (1 + writer_body.len()) as u32;
            frame.extend_from_slice(&payload_len.to_le_bytes());
            frame.push(OP_ERROR);
            frame.extend_from_slice(&writer_body);
            frame
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        decode_outgoing, encode_request, read_frame, Action, ActionKind, Request,
    };
    use crate::vision::{prepare_view, FramePurpose, AGENT_QUALITY};
    use image::{Rgba, RgbaImage};

    fn display() -> DisplayInfo {
        DisplayInfo {
            id: 1,
            x: 100,
            y: 200,
            width: 640,
            height: 480,
            scale_x100: 100,
            primary: true,
            name: "Test".into(),
        }
    }

    fn image() -> RgbaImage {
        RgbaImage::from_fn(80, 40, |x, y| Rgba([(x % 200) as u8, (y % 200) as u8, 40, 255]))
    }

    fn worker() -> Worker<FakeCapture, FakePointer, ManualClock> {
        let capture = FakeCapture {
            displays: vec![display()],
            image: image(),
            grabs: 0,
            title: Some("Editor".into()),
            watched: None,
        };
        let pointer = FakePointer {
            cursor: (100, 200),
            escape: false,
            calls: Vec::new(),
        };
        Worker::new(capture, pointer, ManualClock { now: 1_000, slept: Vec::new() })
    }

    fn exchange(worker: &mut Worker<FakeCapture, FakePointer, ManualClock>, request: Request) -> (Outgoing, Vec<Outgoing>) {
        let (opcode, body) = encode_request(11, &request).unwrap();
        let frames = worker.handle_frame(opcode, &body);
        let mut decoded = frames
            .iter()
            .map(|frame| {
                let (opcode, payload) = read_frame(&mut frame.as_slice()).unwrap();
                decode_outgoing(opcode, &payload).unwrap().1
            })
            .collect::<Vec<_>>();
        let first = decoded.remove(0);
        (first, decoded)
    }

    fn start(worker: &mut Worker<FakeCapture, FakePointer, ManualClock>) -> u32 {
        let (message, _) = exchange(
            worker,
            Request::StartSession { display_id: 1, mode: MODE_LOCKED, live_fps: 0, ruler: true },
        );
        match message {
            Outgoing::Started { session_id, .. } => session_id,
            other => panic!("start failed: {other:?}"),
        }
    }

    fn click(x: i32, y: i32) -> Action {
        let mut action = Action::new(ActionKind::Click);
        action.x = x;
        action.y = y;
        action
    }

    #[test]
    fn long_moves_travel_through_intermediate_points_and_publish_cursor_updates() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let mut movement = Action::new(ActionKind::Move);
        movement.x = 500;
        movement.y = 300;
        let (reply, events) = exchange(&mut worker, Request::ActBatch { session_id, actions: vec![movement] });
        assert!(matches!(reply, Outgoing::Frame(_)));
        let moves = worker.pointer.calls.iter().filter_map(|call| match call {
            PointerCall::Move(x, y) => Some((*x, *y)), _ => None,
        }).collect::<Vec<_>>();
        assert!(moves.len() > 2, "movement must not teleport to its destination");
        assert_eq!(moves.last(), Some(&(600, 500)));
        assert!(moves.windows(2).all(|pair| pair[0].0 < pair[1].0 && pair[0].1 <= pair[1].1));
        assert_eq!(events.len(), moves.len());
        assert!(events.iter().all(|event| matches!(event, Outgoing::Cursor { human_override: false, .. })));
        assert!(worker.clock.now <= 1_000 + 100 + PAINT_SETTLE_MS);
    }

    #[test]
    fn batch_click_is_absolute_and_returns_cursor_with_paint_settle() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let (message, events) = exchange(
            &mut worker,
            Request::ActBatch { session_id, actions: vec![click(3, 4)] },
        );
        assert!(matches!(events.as_slice(), [Outgoing::Cursor { x: 3, y: 4, human_override: false, .. }]));
        match message {
            Outgoing::Frame(frame) => {
                assert_eq!((frame.cursor_x, frame.cursor_y), (3, 4));
                assert!(!frame.skipped);
                assert!(frame.jpeg.starts_with(&[0xff, 0xd8]));
                assert_eq!(frame.window_title, "Editor");
                assert!(!frame.human_override);
            }
            other => panic!("expected frame, got {other:?}"),
        }
        assert_eq!(
            worker.pointer.calls,
            vec![
                PointerCall::Move(103, 204),
                PointerCall::Button(MouseButton::Left, ButtonDir::Click),
            ]
        );
        assert_eq!(worker.clock.slept, vec![PAINT_SETTLE_MS]);
        assert_eq!(worker.capture.watched, Some(1));
    }

    #[test]
    fn two_clicks_wait_between_15_and_50_ms() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let _ = exchange(
            &mut worker,
            Request::ActBatch { session_id, actions: vec![click(1, 1), click(2, 2)] },
        );
        assert_eq!(worker.clock.slept, vec![u64::from(MICRO_MIN_MS), PAINT_SETTLE_MS]);
    }

    #[test]
    fn click_outside_the_display_does_not_move_the_pointer() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let (message, _) = exchange(
            &mut worker,
            Request::ActBatch { session_id, actions: vec![click(640, 0)] },
        );
        assert!(matches!(message, Outgoing::Error { code: ERR_OUT_OF_DISPLAY, .. }));
        assert!(worker.pointer.calls.is_empty());
        assert!(worker.clock.slept.is_empty());
    }

    #[test]
    fn drag_type_key_and_scroll_roundtrip_through_the_batch() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let mut drag = Action::new(ActionKind::Drag);
        drag.x = 1;
        drag.y = 2;
        drag.x2 = 30;
        drag.y2 = 40;
        let mut typed = Action::new(ActionKind::Type);
        typed.text = "hi".into();
        let mut key = Action::new(ActionKind::KeyPress);
        key.key = "Control+c".into();
        let mut scroll = Action::new(ActionKind::Scroll);
        scroll.x = 8;
        scroll.y = 9;
        scroll.scroll_x = 0;
        scroll.scroll_y = -2;
        let (message, _) = exchange(
            &mut worker,
            Request::ActBatch { session_id, actions: vec![drag, typed, key, scroll] },
        );
        assert!(matches!(message, Outgoing::Frame(_)));
        assert_eq!(
            worker.pointer.calls.iter().filter(|call| !matches!(call, PointerCall::Move(..))).cloned().collect::<Vec<_>>(),
            vec![
                PointerCall::Button(MouseButton::Left, ButtonDir::Press),
                PointerCall::Button(MouseButton::Left, ButtonDir::Release),
                PointerCall::Text("hi".into()),
                PointerCall::Key("Control+c".into()),
                PointerCall::Scroll(0, -2),
            ]
        );
        assert!(worker.pointer.calls.contains(&PointerCall::Move(130, 240)));
        assert_eq!(worker.pointer.cursor, (108, 209));
    }

    #[test]
    fn unchanged_capture_is_skipped_and_a_changed_tile_is_not() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let (first, _) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        let (second, _) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        let Outgoing::Frame(first) = first else { panic!("first") };
        let Outgoing::Frame(second) = second else { panic!("second") };
        assert!(!first.skipped && !first.jpeg.is_empty());
        assert!(second.skipped && second.jpeg.is_empty());
        assert_eq!(first.tile_hash, second.tile_hash);
        worker.capture.image.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        let (third, _) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        let Outgoing::Frame(third) = third else { panic!("third") };
        assert!(!third.skipped);
        assert_ne!(third.tile_hash, first.tile_hash);
    }

    #[test]
    fn agent_ruler_changes_the_hash_versus_the_plain_view() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let (message, _) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        let Outgoing::Frame(frame) = message else { panic!("frame") };
        let plain = prepare_view(&image(), FramePurpose::Agent, false, AGENT_QUALITY).unwrap();
        let ruled = prepare_view(&image(), FramePurpose::Agent, true, AGENT_QUALITY).unwrap();
        assert_eq!(frame.tile_hash, plain.hash);
        assert_ne!(frame.jpeg, plain.jpeg);
        assert_eq!(ruled.image.get_pixel(0, 0).0, [20, 20, 20, 255]);
        assert_eq!(frame.width, plain.image.width());
    }

    #[test]
    fn escape_and_a_physical_move_pause_input_until_cleared() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        worker.pointer.escape = true;
        let (message, events) = exchange(&mut worker, Request::ActBatch { session_id, actions: vec![click(1, 1)] });
        assert!(matches!(message, Outgoing::Error { code: ERR_HUMAN_OVERRIDE, .. }));
        assert!(matches!(events.as_slice(), [Outgoing::Cursor { reason: 1, human_override: true, .. }]));
        assert!(worker.pointer.calls.is_empty());
        worker.pointer.escape = false;
        let (cleared, _) = exchange(&mut worker, Request::SetHumanOverride { session_id, enabled: false });
        assert!(matches!(cleared, Outgoing::Override { human_override: false }));
        worker.pointer.cursor = (400, 400);
        let (capture, events) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_LIVE });
        assert!(matches!(capture, Outgoing::Frame(FrameBody { human_override: true, .. })));
        assert!(matches!(events.as_slice(), [Outgoing::Cursor { reason: 0, .. }]));
        let (blocked, _) = exchange(&mut worker, Request::ActBatch { session_id, actions: vec![click(1, 1)] });
        assert!(matches!(blocked, Outgoing::Error { code: ERR_HUMAN_OVERRIDE, .. }));
    }

    #[test]
    fn agent_move_inside_the_grace_window_does_not_trip_the_latch() {
        let mut worker = worker();
        let session_id = start(&mut worker);
        let _ = exchange(&mut worker, Request::ActBatch { session_id, actions: vec![click(10, 10)] });
        worker.pointer.cursor = (100, 200);
        worker.pointer.calls.clear();
        let (during, events) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        assert!(events.is_empty());
        assert!(matches!(during, Outgoing::Frame(FrameBody { human_override: false, .. })));
        worker.set_now(1_000 + PAINT_SETTLE_MS + AGENT_GRACE_MS + 1);
        let (_, events) = exchange(&mut worker, Request::Capture { session_id, purpose: PURPOSE_AGENT });
        assert!(matches!(events.as_slice(), [Outgoing::Cursor { reason: 0, .. }]));
    }

    #[test]
    fn live_pump_skips_an_unchanged_frame_and_honors_fps() {
        let mut worker = worker();
        let (started, _) = exchange(
            &mut worker,
            Request::StartSession { display_id: 1, mode: MODE_SHARED, live_fps: 30, ruler: false },
        );
        let Outgoing::Started { session_id, .. } = started else { panic!("start") };
        let first = worker.pump_live();
        assert!(matches!(first, Some(Outgoing::Frame(_))));
        assert!(worker.pump_live().is_none());
        worker.set_now(worker.clock.now + 40);
        assert!(worker.pump_live().is_none());
        worker.capture.image.put_pixel(5, 5, Rgba([1, 2, 3, 255]));
        worker.set_now(worker.clock.now + 40);
        assert!(matches!(worker.pump_live(), Some(Outgoing::Frame(_))));
        let _ = session_id;
    }

    #[test]
    fn bad_version_and_missing_session_are_typed_errors() {
        let mut worker = worker();
        let (hello, _) = exchange(&mut worker, Request::Hello { version: 99 });
        assert!(matches!(hello, Outgoing::Error { code: ERR_BAD_VERSION, .. }));
        let (missing, _) = exchange(&mut worker, Request::Capture { session_id: 4, purpose: PURPOSE_AGENT });
        assert!(matches!(missing, Outgoing::Error { code: ERR_NO_SESSION, .. }));
    }
}
