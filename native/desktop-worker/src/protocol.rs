//! Length-prefixed little-endian frames.
//!
//! ```text
//! u32le payload_len | u8 opcode | body
//! ```
//!
//! `payload_len` counts the opcode byte and the body. Every body starts with
//! `u32le request_id`. Unsolicited events use request id 0.
//!
//! Action body, after the session id and count:
//! `u8 kind | i32 x | i32 y | i32 x2 | i32 y2 | i32 scroll_x | i32 scroll_y | u16 delay_ms | u16 text_len | text | u16 key_len | key`

use std::io::{self, Read, Write};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_PAYLOAD: usize = 8_000_000;
pub const MAX_ACTIONS: usize = 64;
pub const MAX_TEXT_BYTES: usize = 4_096;

pub const OP_HELLO: u8 = 1;
pub const OP_LIST: u8 = 2;
pub const OP_START: u8 = 3;
pub const OP_STOP: u8 = 4;
pub const OP_ACT: u8 = 5;
pub const OP_CAPTURE: u8 = 6;
pub const OP_OVERRIDE: u8 = 7;
pub const OP_CURSOR: u8 = 8;
pub const OP_LIVE: u8 = 9;
pub const OP_ERROR: u8 = 10;
pub const OP_SUBSCRIBE: u8 = 11;

pub const KIND_MOVE: u8 = 0;
pub const KIND_CLICK: u8 = 1;
pub const KIND_DOUBLE_CLICK: u8 = 2;
pub const KIND_RIGHT_CLICK: u8 = 3;
pub const KIND_DRAG: u8 = 4;
pub const KIND_SCROLL: u8 = 5;
pub const KIND_TYPE: u8 = 6;
pub const KIND_KEY: u8 = 7;
pub const KIND_WAIT: u8 = 8;

pub const ERR_BAD_VERSION: u16 = 1;
pub const ERR_NO_SESSION: u16 = 2;
pub const ERR_OUT_OF_DISPLAY: u16 = 3;
pub const ERR_HUMAN_OVERRIDE: u16 = 4;
pub const ERR_CAPTURE: u16 = 5;
pub const ERR_INPUT: u16 = 6;
pub const ERR_BAD_FRAME: u16 = 7;
pub const ERR_UNKNOWN: u16 = 8;
pub const ERR_TOO_MANY: u16 = 9;
pub const ERR_BAD_ACTION: u16 = 10;

#[derive(Debug)]
pub struct ProtoError(pub String);

impl ProtoError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
    Move,
    Click,
    DoubleClick,
    RightClick,
    Drag,
    Scroll,
    Type,
    KeyPress,
    Wait,
}

impl ActionKind {
    fn from_byte(value: u8) -> Result<Self, ProtoError> {
        Ok(match value {
            KIND_MOVE => Self::Move,
            KIND_CLICK => Self::Click,
            KIND_DOUBLE_CLICK => Self::DoubleClick,
            KIND_RIGHT_CLICK => Self::RightClick,
            KIND_DRAG => Self::Drag,
            KIND_SCROLL => Self::Scroll,
            KIND_TYPE => Self::Type,
            KIND_KEY => Self::KeyPress,
            KIND_WAIT => Self::Wait,
            _ => return Err(ProtoError::new("unknown action kind")),
        })
    }

    fn to_byte(self) -> u8 {
        match self {
            Self::Move => KIND_MOVE,
            Self::Click => KIND_CLICK,
            Self::DoubleClick => KIND_DOUBLE_CLICK,
            Self::RightClick => KIND_RIGHT_CLICK,
            Self::Drag => KIND_DRAG,
            Self::Scroll => KIND_SCROLL,
            Self::Type => KIND_TYPE,
            Self::KeyPress => KIND_KEY,
            Self::Wait => KIND_WAIT,
        }
    }

    pub fn needs_point(self) -> bool {
        matches!(
            self,
            Self::Move | Self::Click | Self::DoubleClick | Self::RightClick | Self::Drag | Self::Scroll
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Action {
    pub kind: ActionKind,
    pub x: i32,
    pub y: i32,
    pub x2: i32,
    pub y2: i32,
    pub scroll_x: i32,
    pub scroll_y: i32,
    pub delay_ms: u16,
    pub text: String,
    pub key: String,
}

impl Action {
    pub fn new(kind: ActionKind) -> Self {
        Self {
            kind,
            x: 0,
            y: 0,
            x2: 0,
            y2: 0,
            scroll_x: 0,
            scroll_y: 0,
            delay_ms: 0,
            text: String::new(),
            key: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayInfo {
    pub id: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_x100: u16,
    pub primary: bool,
    pub name: String,
}

impl DisplayInfo {
    pub fn contains_local(&self, x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && (x as u32) < self.width && (y as u32) < self.height
    }

    pub fn to_absolute(&self, x: i32, y: i32) -> (i32, i32) {
        (self.x.saturating_add(x), self.y.saturating_add(y))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrameBody {
    pub session_id: u32,
    pub display_id: u32,
    pub width: u32,
    pub height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub human_override: bool,
    pub skipped: bool,
    pub tile_hash: u64,
    pub jpeg: Vec<u8>,
    pub window_title: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    Hello {
        version: u32,
    },
    ListDisplays,
    StartSession {
        display_id: u32,
        mode: u8,
        live_fps: u16,
        ruler: bool,
    },
    StopSession {
        session_id: u32,
    },
    ActBatch {
        session_id: u32,
        actions: Vec<Action>,
    },
    Capture {
        session_id: u32,
        purpose: u8,
    },
    SetHumanOverride {
        session_id: u32,
        enabled: bool,
    },
    SubscribeLive {
        session_id: u32,
        enabled: bool,
        fps: u16,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Incoming {
    pub request_id: u32,
    pub request: Request,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outgoing {
    Hello {
        version: u32,
        capture_ready: bool,
        input_ready: bool,
    },
    Displays {
        displays: Vec<DisplayInfo>,
    },
    Started {
        session_id: u32,
        display: DisplayInfo,
    },
    Stopped,
    Frame(FrameBody),
    Override {
        human_override: bool,
    },
    Subscribed {
        enabled: bool,
    },
    Cursor {
        session_id: u32,
        x: i32,
        y: i32,
        human_override: bool,
        reason: u8,
    },
    Error {
        code: u16,
        message: String,
    },
}

struct Reader<'a> {
    buf: &'a [u8],
    index: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, index: 0 }
    }

    fn rest(&self) -> usize {
        self.buf.len().saturating_sub(self.index)
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], ProtoError> {
        if self.rest() < len {
            return Err(ProtoError::new("truncated frame"));
        }
        let start = self.index;
        self.index += len;
        Ok(&self.buf[start..self.index])
    }

    fn u8(&mut self) -> Result<u8, ProtoError> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, ProtoError> {
        let bytes: [u8; 2] = self.take(2)?.try_into().unwrap();
        Ok(u16::from_le_bytes(bytes))
    }

    fn u32(&mut self) -> Result<u32, ProtoError> {
        let bytes: [u8; 4] = self.take(4)?.try_into().unwrap();
        Ok(u32::from_le_bytes(bytes))
    }

    fn i32(&mut self) -> Result<i32, ProtoError> {
        let bytes: [u8; 4] = self.take(4)?.try_into().unwrap();
        Ok(i32::from_le_bytes(bytes))
    }

    fn u64(&mut self) -> Result<u64, ProtoError> {
        let bytes: [u8; 8] = self.take(8)?.try_into().unwrap();
        Ok(u64::from_le_bytes(bytes))
    }

    fn string(&mut self) -> Result<String, ProtoError> {
        let len = self.u16()? as usize;
        if len > MAX_TEXT_BYTES {
            return Err(ProtoError::new("text too long"));
        }
        let bytes = self.take(len)?;
        String::from_utf8(bytes.to_vec()).map_err(|_| ProtoError::new("text is not utf-8"))
    }
}

struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn u8(&mut self, value: u8) {
        self.buf.push(value);
    }

    fn u16(&mut self, value: u16) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn u32(&mut self, value: u32) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn i32(&mut self, value: i32) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn u64(&mut self, value: u64) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn string(&mut self, value: &str) -> Result<(), ProtoError> {
        let bytes = value.as_bytes();
        if bytes.len() > MAX_TEXT_BYTES {
            return Err(ProtoError::new("text too long"));
        }
        self.u16(bytes.len() as u16);
        self.buf.extend_from_slice(bytes);
        Ok(())
    }
}

pub fn encode_frame(opcode: u8, body: &[u8]) -> Result<Vec<u8>, ProtoError> {
    let len = 1 + body.len();
    if len > MAX_PAYLOAD {
        return Err(ProtoError::new("frame too large"));
    }
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&(len as u32).to_le_bytes());
    out.push(opcode);
    out.extend_from_slice(body);
    Ok(out)
}

pub fn read_frame(reader: &mut impl Read) -> io::Result<(u8, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf)?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_PAYLOAD {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad frame length"));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    let opcode = payload[0];
    Ok((opcode, payload[1..].to_vec()))
}

pub fn write_frame(writer: &mut impl Write, opcode: u8, body: &[u8]) -> io::Result<()> {
    let frame = encode_frame(opcode, body).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.0))?;
    writer.write_all(&frame)
}

fn encode_action(writer: &mut Writer, action: &Action) -> Result<(), ProtoError> {
    writer.u8(action.kind.to_byte());
    writer.i32(action.x);
    writer.i32(action.y);
    writer.i32(action.x2);
    writer.i32(action.y2);
    writer.i32(action.scroll_x);
    writer.i32(action.scroll_y);
    writer.u16(action.delay_ms);
    writer.string(&action.text)?;
    writer.string(&action.key)?;
    Ok(())
}

fn decode_action(reader: &mut Reader) -> Result<Action, ProtoError> {
    let kind = ActionKind::from_byte(reader.u8()?)?;
    Ok(Action {
        kind,
        x: reader.i32()?,
        y: reader.i32()?,
        x2: reader.i32()?,
        y2: reader.i32()?,
        scroll_x: reader.i32()?,
        scroll_y: reader.i32()?,
        delay_ms: reader.u16()?,
        text: reader.string()?,
        key: reader.string()?,
    })
}

fn encode_display(writer: &mut Writer, display: &DisplayInfo) -> Result<(), ProtoError> {
    writer.u32(display.id);
    writer.i32(display.x);
    writer.i32(display.y);
    writer.u32(display.width);
    writer.u32(display.height);
    writer.u16(display.scale_x100);
    writer.u8(u8::from(display.primary));
    writer.string(&display.name)?;
    Ok(())
}

fn decode_display(reader: &mut Reader) -> Result<DisplayInfo, ProtoError> {
    Ok(DisplayInfo {
        id: reader.u32()?,
        x: reader.i32()?,
        y: reader.i32()?,
        width: reader.u32()?,
        height: reader.u32()?,
        scale_x100: reader.u16()?,
        primary: reader.u8()? != 0,
        name: reader.string()?,
    })
}

fn encode_frame_body(writer: &mut Writer, frame: &FrameBody) -> Result<(), ProtoError> {
    if frame.jpeg.len() > MAX_PAYLOAD / 2 {
        return Err(ProtoError::new("jpeg too large"));
    }
    writer.u32(frame.session_id);
    writer.u32(frame.display_id);
    writer.u32(frame.width);
    writer.u32(frame.height);
    writer.u32(frame.display_width);
    writer.u32(frame.display_height);
    writer.i32(frame.cursor_x);
    writer.i32(frame.cursor_y);
    writer.u8(u8::from(frame.human_override));
    writer.u8(u8::from(frame.skipped));
    writer.u64(frame.tile_hash);
    writer.u32(frame.jpeg.len() as u32);
    writer.buf.extend_from_slice(&frame.jpeg);
    writer.string(&frame.window_title)?;
    Ok(())
}

fn decode_frame_body(reader: &mut Reader) -> Result<FrameBody, ProtoError> {
    let session_id = reader.u32()?;
    let display_id = reader.u32()?;
    let width = reader.u32()?;
    let height = reader.u32()?;
    let display_width = reader.u32()?;
    let display_height = reader.u32()?;
    let cursor_x = reader.i32()?;
    let cursor_y = reader.i32()?;
    let human_override = reader.u8()? != 0;
    let skipped = reader.u8()? != 0;
    let tile_hash = reader.u64()?;
    let image_len = reader.u32()? as usize;
    if image_len > MAX_PAYLOAD / 2 {
        return Err(ProtoError::new("jpeg too large"));
    }
    let jpeg = reader.take(image_len)?.to_vec();
    let window_title = reader.string()?;
    Ok(FrameBody {
        session_id,
        display_id,
        width,
        height,
        display_width,
        display_height,
        cursor_x,
        cursor_y,
        human_override,
        skipped,
        tile_hash,
        jpeg,
        window_title,
    })
}

pub fn encode_request(request_id: u32, request: &Request) -> Result<(u8, Vec<u8>), ProtoError> {
    let mut writer = Writer::new();
    writer.u32(request_id);
    let opcode = match request {
        Request::Hello { version } => {
            writer.u32(*version);
            OP_HELLO
        }
        Request::ListDisplays => OP_LIST,
        Request::StartSession {
            display_id,
            mode,
            live_fps,
            ruler,
        } => {
            writer.u32(*display_id);
            writer.u8(*mode);
            writer.u16(*live_fps);
            writer.u8(u8::from(*ruler));
            OP_START
        }
        Request::StopSession { session_id } => {
            writer.u32(*session_id);
            OP_STOP
        }
        Request::ActBatch { session_id, actions } => {
            if actions.len() > MAX_ACTIONS {
                return Err(ProtoError::new("too many actions"));
            }
            writer.u32(*session_id);
            writer.u16(actions.len() as u16);
            for action in actions {
                encode_action(&mut writer, action)?;
            }
            OP_ACT
        }
        Request::Capture { session_id, purpose } => {
            writer.u32(*session_id);
            writer.u8(*purpose);
            OP_CAPTURE
        }
        Request::SetHumanOverride { session_id, enabled } => {
            writer.u32(*session_id);
            writer.u8(u8::from(*enabled));
            OP_OVERRIDE
        }
        Request::SubscribeLive {
            session_id,
            enabled,
            fps,
        } => {
            writer.u32(*session_id);
            writer.u8(u8::from(*enabled));
            writer.u16(*fps);
            OP_SUBSCRIBE
        }
    };
    Ok((opcode, writer.buf))
}

pub fn decode_request(opcode: u8, body: &[u8]) -> Result<Incoming, ProtoError> {
    let mut reader = Reader::new(body);
    let request_id = reader.u32()?;
    let request = match opcode {
        OP_HELLO => Request::Hello {
            version: reader.u32()?,
        },
        OP_LIST => Request::ListDisplays,
        OP_START => Request::StartSession {
            display_id: reader.u32()?,
            mode: reader.u8()?,
            live_fps: reader.u16()?,
            ruler: reader.u8()? != 0,
        },
        OP_STOP => Request::StopSession {
            session_id: reader.u32()?,
        },
        OP_ACT => {
            let session_id = reader.u32()?;
            let count = reader.u16()? as usize;
            if count > MAX_ACTIONS {
                return Err(ProtoError::new("too many actions"));
            }
            let mut actions = Vec::with_capacity(count);
            for _ in 0..count {
                actions.push(decode_action(&mut reader)?);
            }
            Request::ActBatch { session_id, actions }
        }
        OP_CAPTURE => Request::Capture {
            session_id: reader.u32()?,
            purpose: reader.u8()?,
        },
        OP_OVERRIDE => Request::SetHumanOverride {
            session_id: reader.u32()?,
            enabled: reader.u8()? != 0,
        },
        OP_SUBSCRIBE => Request::SubscribeLive {
            session_id: reader.u32()?,
            enabled: reader.u8()? != 0,
            fps: reader.u16()?,
        },
        _ => return Err(ProtoError::new("unknown opcode")),
    };
    if reader.rest() != 0 {
        return Err(ProtoError::new("trailing bytes"));
    }
    Ok(Incoming { request_id, request })
}

pub fn encode_outgoing(request_id: u32, opcode: u8, message: &Outgoing) -> Result<(u8, Vec<u8>), ProtoError> {
    let mut writer = Writer::new();
    writer.u32(request_id);
    let opcode = match message {
        Outgoing::Hello {
            version,
            capture_ready,
            input_ready,
        } => {
            writer.u32(*version);
            writer.u8(u8::from(*capture_ready));
            writer.u8(u8::from(*input_ready));
            OP_HELLO
        }
        Outgoing::Displays { displays } => {
            writer.u16(displays.len() as u16);
            for display in displays {
                encode_display(&mut writer, display)?;
            }
            OP_LIST
        }
        Outgoing::Started { session_id, display } => {
            writer.u32(*session_id);
            encode_display(&mut writer, display)?;
            OP_START
        }
        Outgoing::Stopped => OP_STOP,
        Outgoing::Frame(frame) => {
            encode_frame_body(&mut writer, frame)?;
            opcode
        }
        Outgoing::Override { human_override } => {
            writer.u8(u8::from(*human_override));
            OP_OVERRIDE
        }
        Outgoing::Subscribed { enabled } => {
            writer.u8(u8::from(*enabled));
            OP_SUBSCRIBE
        }
        Outgoing::Cursor {
            session_id,
            x,
            y,
            human_override,
            reason,
        } => {
            writer.u32(*session_id);
            writer.i32(*x);
            writer.i32(*y);
            writer.u8(u8::from(*human_override));
            writer.u8(*reason);
            OP_CURSOR
        }
        Outgoing::Error { code, message } => {
            writer.u16(*code);
            writer.string(message)?;
            OP_ERROR
        }
    };
    Ok((opcode, writer.buf))
}

pub fn decode_outgoing(opcode: u8, body: &[u8]) -> Result<(u32, Outgoing), ProtoError> {
    let mut reader = Reader::new(body);
    let request_id = reader.u32()?;
    let message = match opcode {
        OP_HELLO => Outgoing::Hello {
            version: reader.u32()?,
            capture_ready: reader.u8()? != 0,
            input_ready: reader.u8()? != 0,
        },
        OP_LIST => {
            let count = reader.u16()? as usize;
            let mut displays = Vec::with_capacity(count);
            for _ in 0..count {
                displays.push(decode_display(&mut reader)?);
            }
            Outgoing::Displays { displays }
        }
        OP_START => Outgoing::Started {
            session_id: reader.u32()?,
            display: decode_display(&mut reader)?,
        },
        OP_STOP => Outgoing::Stopped,
        OP_ACT | OP_CAPTURE | OP_LIVE => Outgoing::Frame(decode_frame_body(&mut reader)?),
        OP_OVERRIDE => Outgoing::Override {
            human_override: reader.u8()? != 0,
        },
        OP_SUBSCRIBE => Outgoing::Subscribed {
            enabled: reader.u8()? != 0,
        },
        OP_CURSOR => Outgoing::Cursor {
            session_id: reader.u32()?,
            x: reader.i32()?,
            y: reader.i32()?,
            human_override: reader.u8()? != 0,
            reason: reader.u8()?,
        },
        OP_ERROR => Outgoing::Error {
            code: reader.u16()?,
            message: reader.string()?,
        },
        _ => return Err(ProtoError::new("unknown opcode")),
    };
    if reader.rest() != 0 {
        return Err(ProtoError::new("trailing bytes"));
    }
    Ok((request_id, message))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip_request(request: Request) {
        let (opcode, body) = encode_request(7, &request).unwrap();
        let incoming = decode_request(opcode, &body).unwrap();
        assert_eq!(incoming.request_id, 7);
        assert_eq!(incoming.request, request);
        let frame = encode_frame(opcode, &body).unwrap();
        let (read_opcode, read_body) = read_frame(&mut frame.as_slice()).unwrap();
        assert_eq!(read_opcode, opcode);
        assert_eq!(read_body, body);
    }

    #[test]
    fn action_batch_roundtrip_keeps_text_and_points() {
        let mut drag = Action::new(ActionKind::Drag);
        drag.x = 10;
        drag.y = -4;
        drag.x2 = 40;
        drag.y2 = 90;
        drag.delay_ms = 20;
        let mut typed = Action::new(ActionKind::Type);
        typed.text = "café — ok".to_string();
        typed.delay_ms = 15;
        let mut key = Action::new(ActionKind::KeyPress);
        key.key = "Control+c".to_string();
        roundtrip_request(Request::ActBatch {
            session_id: 3,
            actions: vec![drag, typed, key],
        });
    }

    #[test]
    fn hello_list_and_start_roundtrip() {
        roundtrip_request(Request::Hello {
            version: PROTOCOL_VERSION,
        });
        roundtrip_request(Request::ListDisplays);
        roundtrip_request(Request::StartSession {
            display_id: 2,
            mode: 0,
            live_fps: 60,
            ruler: true,
        });
    }

    #[test]
    fn frame_roundtrip_keeps_jpeg_and_skip_flag() {
        let frame = FrameBody {
            session_id: 4,
            display_id: 2,
            width: 8,
            height: 4,
            display_width: 100,
            display_height: 80,
            cursor_x: 3,
            cursor_y: 1,
            human_override: false,
            skipped: false,
            tile_hash: 0xabc,
            jpeg: vec![0xff, 0xd8, 0xff, 0xd9],
            window_title: "Editor".to_string(),
        };
        let (opcode, body) = encode_outgoing(9, OP_CAPTURE, &Outgoing::Frame(frame.clone())).unwrap();
        let (request_id, message) = decode_outgoing(opcode, &body).unwrap();
        assert_eq!(request_id, 9);
        assert_eq!(message, Outgoing::Frame(frame));
    }

    #[test]
    fn rejects_a_truncated_action() {
        let err = decode_request(OP_ACT, &[1, 0, 0, 0, 1, 0, 0, 0, 1, 0]).unwrap_err();
        assert!(err.0.contains("truncated") || err.0.contains("too many") || err.0.contains("utf-8") || err.0.contains("unknown"));
    }
}
