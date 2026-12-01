//! Real capture and input. Kept warm for the life of the process.
//!
//! xcap's recorder stays open. enigo stays open. Tests never construct this.

use crate::protocol::DisplayInfo;
use crate::session::{ButtonDir, MouseButton, Pointer, SystemClock, Worker};
use crate::session::Capturer;
use image::RgbaImage;
#[cfg(not(windows))]
use std::sync::mpsc::Receiver;

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
mod device {
    use super::*;
    use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
    use xcap::{Monitor, VideoRecorder};
    use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
    #[cfg(not(windows))]
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::Duration;

    struct LatestCapture {
        image: Arc<Mutex<Option<RgbaImage>>>,
        stopped: Arc<AtomicBool>,
    }

    impl Drop for LatestCapture {
        fn drop(&mut self) { self.stopped.store(true, Ordering::Relaxed); }
    }

    pub struct OsCapture {
        monitors: Vec<Monitor>,
        recorder: Option<VideoRecorder>,
        latest: Option<LatestCapture>,
        active_id: Option<u32>,
    }

    impl OsCapture {
        pub fn warm() -> Result<Self, String> {
            let monitors = Monitor::all().map_err(|err| err.to_string())?;
            if monitors.is_empty() {
                return Err("no display".into());
            }
            let mut capture = Self {
                monitors,
                recorder: None,
                latest: None,
                active_id: None,
            };
            let primary = capture.primary_id()?;
            capture.watch(primary)?;
            Ok(capture)
        }

        fn primary_id(&self) -> Result<u32, String> {
            for monitor in &self.monitors {
                if monitor.is_primary().unwrap_or(false) {
                    return monitor.id().map_err(|err| err.to_string());
                }
            }
            self.monitors[0].id().map_err(|err| err.to_string())
        }
    }

    impl Capturer for OsCapture {
        fn list(&mut self) -> Result<Vec<DisplayInfo>, String> {
            self.monitors = Monitor::all().map_err(|err| err.to_string())?;
            let mut displays = Vec::with_capacity(self.monitors.len());
            for monitor in &self.monitors {
                let name = monitor
                    .friendly_name()
                    .or_else(|_| monitor.name())
                    .unwrap_or_else(|_| "Display".to_string());
                let scale = monitor.scale_factor().unwrap_or(1.0);
                displays.push(DisplayInfo {
                    id: monitor.id().map_err(|err| err.to_string())?,
                    x: monitor.x().map_err(|err| err.to_string())?,
                    y: monitor.y().map_err(|err| err.to_string())?,
                    width: monitor.width().map_err(|err| err.to_string())?,
                    height: monitor.height().map_err(|err| err.to_string())?,
                    scale_x100: (scale * 100.0).round().clamp(0.0, 65535.0) as u16,
                    primary: monitor.is_primary().unwrap_or(false),
                    name,
                });
            }
            Ok(displays)
        }

        fn watch(&mut self, display_id: u32) -> Result<(), String> {
            if self.active_id == Some(display_id) && self.latest.is_some() {
                return Ok(());
            }
            if let Some(recorder) = self.recorder.take() {
                let _ = recorder.stop();
            }
            self.latest = None;
            let monitor = self
                .monitors
                .iter()
                .find(|monitor| monitor.id().ok() == Some(display_id))
                .cloned()
                .ok_or_else(|| format!("display {display_id} missing"))?;
            #[cfg(windows)]
            {
                // GDI also captures monitors on secondary GPUs, where DXGI duplication can fail.
                let latest = LatestCapture {
                    image: Arc::new(Mutex::new(Some(monitor.capture_image().map_err(|err| err.to_string())?))),
                    stopped: Arc::new(AtomicBool::new(false)),
                };
                let image = latest.image.clone();
                let stopped = latest.stopped.clone();
                std::thread::spawn(move || {
                    let Some(monitor) = Monitor::all().ok().and_then(|monitors| monitors.into_iter().find(|monitor| monitor.id().ok() == Some(display_id))) else { return; };
                    while !stopped.load(Ordering::Relaxed) {
                        if let Ok(next) = monitor.capture_image() {
                            let Ok(mut slot) = image.lock() else { break; };
                            *slot = Some(next);
                        }
                        std::thread::sleep(Duration::from_millis(16));
                    }
                });
                self.latest = Some(latest);
                self.active_id = Some(display_id);
                return Ok(());
            }
            #[cfg(not(windows))]
            {
            // Take the initial image before recording: a blocked frame callback can hold the GPU device lock.
            let initial = monitor.capture_image().ok();
            let (recorder, frames) = open_recorder(&monitor)?;
            let latest = LatestCapture {
                image: Arc::new(Mutex::new(initial)),
                stopped: Arc::new(AtomicBool::new(false)),
            };
            let image = latest.image.clone();
            let stopped = latest.stopped.clone();
            // xcap's rendezvous channel must drain continuously, not only when a screenshot is requested.
            std::thread::spawn(move || {
                while !stopped.load(Ordering::Relaxed) {
                    match frames.recv_timeout(Duration::from_millis(100)) {
                        Ok(frame) => {
                            if let Some(next) = RgbaImage::from_raw(frame.width, frame.height, frame.raw) {
                                let Ok(mut slot) = image.lock() else { break; };
                                *slot = Some(next);
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => continue,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            });
            recorder.start().map_err(|err| err.to_string())?;
            self.recorder = Some(recorder);
            self.latest = Some(latest);
            self.active_id = Some(display_id);
            Ok(())
            }
        }

        fn grab(&mut self, display_id: u32) -> Result<RgbaImage, String> {
            if self.active_id != Some(display_id) {
                self.watch(display_id)?;
            }
            let latest = self.latest.as_ref().ok_or_else(|| "capture is not running".to_string())?;
            latest.image.lock().map_err(|_| "capture frame lock poisoned".to_string())?
                .clone().ok_or_else(|| "capture produced no frame".to_string())
        }

        fn foreground_title(&mut self) -> Option<String> {
            super::foreground_window_title()
        }
    }

    #[cfg(not(windows))]
    fn open_recorder(monitor: &Monitor) -> Result<(VideoRecorder, Receiver<xcap::Frame>), String> {
        #[cfg(any(windows, target_os = "macos"))]
        {
            let options = xcap::VideoRecorderOptions::default().fps(60);
            return monitor.video_recorder_with_options(options).map_err(|err| err.to_string());
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            monitor.video_recorder().map_err(|err| err.to_string())
        }
    }

    pub struct OsPointer {
        enigo: Enigo,
    }

    impl OsPointer {
        pub fn warm() -> Result<Self, String> {
            let enigo = Enigo::new(&Settings::default()).map_err(|err| err.to_string())?;
            Ok(Self { enigo })
        }
    }

    impl Pointer for OsPointer {
        fn move_abs(&mut self, x: i32, y: i32) -> Result<(), String> {
            self.enigo.move_mouse(x, y, Coordinate::Abs).map_err(|err| err.to_string())
        }

        fn button(&mut self, button: MouseButton, dir: ButtonDir) -> Result<(), String> {
            let button = match button {
                MouseButton::Left => Button::Left,
                MouseButton::Right => Button::Right,
            };
            let direction = match dir {
                ButtonDir::Click => Direction::Click,
                ButtonDir::Press => Direction::Press,
                ButtonDir::Release => Direction::Release,
            };
            self.enigo.button(button, direction).map_err(|err| err.to_string())
        }

        fn scroll(&mut self, dx: i32, dy: i32) -> Result<(), String> {
            if dx != 0 {
                self.enigo.scroll(dx, Axis::Horizontal).map_err(|err| err.to_string())?;
            }
            if dy != 0 {
                self.enigo.scroll(dy, Axis::Vertical).map_err(|err| err.to_string())?;
            }
            Ok(())
        }

        fn type_text(&mut self, text: &str) -> Result<(), String> {
            self.enigo.text(text).map_err(|err| err.to_string())
        }

        fn key_chord(&mut self, chord: &str) -> Result<(), String> {
            let parts = chord
                .split('+')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>();
            if parts.is_empty() {
                return Err("empty key".into());
            }
            let keys = parts.iter().map(|part| parse_key(part)).collect::<Result<Vec<_>, _>>()?;
            let (last, modifiers) = keys.split_last().ok_or_else(|| "empty key".to_string())?;
            for modifier in modifiers {
                self.enigo.key(*modifier, Direction::Press).map_err(|err| err.to_string())?;
            }
            self.enigo.key(*last, Direction::Click).map_err(|err| err.to_string())?;
            for modifier in modifiers.iter().rev() {
                self.enigo.key(*modifier, Direction::Release).map_err(|err| err.to_string())?;
            }
            Ok(())
        }

        fn cursor(&mut self) -> Result<(i32, i32), String> {
            super::physical_cursor().or_else(|_| self.enigo.location().map_err(|err| err.to_string()))
        }

        fn escape_down(&mut self) -> bool {
            super::escape_is_down()
        }
    }

    fn parse_key(token: &str) -> Result<Key, String> {
        let lower = token.to_ascii_lowercase();
        let key = match lower.as_str() {
            "enter" | "return" => Key::Return,
            "esc" | "escape" => Key::Escape,
            "tab" => Key::Tab,
            "space" => Key::Space,
            "backspace" => Key::Backspace,
            "delete" => Key::Delete,
            "up" => Key::UpArrow,
            "down" => Key::DownArrow,
            "left" => Key::LeftArrow,
            "right" => Key::RightArrow,
            "control" | "ctrl" => Key::Control,
            "shift" => Key::Shift,
            "alt" | "option" => Key::Alt,
            "meta" | "win" | "super" | "command" => Key::Meta,
            "home" => Key::Home,
            "end" => Key::End,
            "pageup" => Key::PageUp,
            "pagedown" => Key::PageDown,
            "f1" => Key::F1,
            "f2" => Key::F2,
            "f3" => Key::F3,
            "f4" => Key::F4,
            "f5" => Key::F5,
            "f6" => Key::F6,
            "f7" => Key::F7,
            "f8" => Key::F8,
            "f9" => Key::F9,
            "f10" => Key::F10,
            "f11" => Key::F11,
            "f12" => Key::F12,
            _ => {
                let mut chars = token.chars();
                match (chars.next(), chars.next()) {
                    (Some(ch), None) => Key::Unicode(ch),
                    _ => return Err(format!("unknown key {token}")),
                }
            }
        };
        Ok(key)
    }

    pub fn boot() -> Result<Worker<OsCapture, OsPointer, SystemClock>, String> {
        let capture = OsCapture::warm()?;
        let pointer = OsPointer::warm()?;
        Ok(Worker::new(capture, pointer, SystemClock::new()))
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod device {
    use super::*;

    pub fn boot() -> Result<Worker<crate::session::FakeCapture, crate::session::FakePointer, SystemClock>, String> {
        Err("desktop capture is not built for this target".into())
    }
}

pub use device::boot;

#[cfg(windows)]
fn physical_cursor() -> Result<(i32, i32), String> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.map_err(|err| err.to_string())?;
    Ok((point.x, point.y))
}

#[cfg(not(windows))]
fn physical_cursor() -> Result<(i32, i32), String> {
    Err("no raw cursor".into())
}

#[cfg(windows)]
fn escape_is_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
    unsafe { (GetAsyncKeyState(i32::from(VK_ESCAPE.0)) as u16) & 0x8000 != 0 }
}

#[cfg(not(windows))]
fn escape_is_down() -> bool {
    false
}

#[cfg(windows)]
fn foreground_window_title() -> Option<String> {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW};
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return None;
        }
        let mut buffer = [0u16; 256];
        let count = GetWindowTextW(hwnd, &mut buffer);
        if count <= 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..count as usize]))
    }
}

#[cfg(not(windows))]
fn foreground_window_title() -> Option<String> {
    None
}
