//! One warm process, one local socket.
//!
//! Windows: a named pipe `\\.\pipe\t3-desktop-<pid>`.
//! Unix: `/tmp/t3-desktop-<pid>.sock`.
//! The process prints `pipe:<connect path>` and then serves.

use crate::protocol::{encode_outgoing, read_frame, OP_LIVE};
use crate::session::{Capturer, Clock, Pointer, Worker};
use interprocess::local_socket::prelude::*;
use interprocess::local_socket::{GenericNamespaced, ListenerOptions};
use interprocess::TryClone;
use std::io::{self, BufReader, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

pub fn pipe_announce(pid: u32) -> String {
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\t3-desktop-{pid}")
    }
    #[cfg(not(windows))]
    {
        format!("/tmp/t3-desktop-{pid}.sock")
    }
}

pub fn pipe_socket_name(pid: u32) -> String {
    #[cfg(windows)]
    {
        format!("t3-desktop-{pid}")
    }
    #[cfg(not(windows))]
    {
        pipe_announce(pid)
    }
}

pub fn serve_worker<C, P, K>(pid: u32, mut worker: Worker<C, P, K>) -> io::Result<()>
where
    C: Capturer,
    P: Pointer,
    K: Clock,
{
    let name = pipe_socket_name(pid)
        .to_ns_name::<GenericNamespaced>()
        .map_err(|err| io::Error::other(err.to_string()))?;
    let listener = ListenerOptions::new().name(name).create_sync()?;
    println!("pipe:{}", pipe_announce(pid));
    io::stdout().flush()?;
    loop {
        let stream = listener.accept()?;
        if let Err(err) = serve_connection(stream, &mut worker) {
            eprintln!("desktop-worker connection: {err}");
        }
    }
}

fn serve_connection<C, P, K>(stream: interprocess::local_socket::Stream, worker: &mut Worker<C, P, K>) -> io::Result<()>
where
    C: Capturer,
    P: Pointer,
    K: Clock,
{
    let mut writer = stream.try_clone()?;
    let (write_tx, write_rx) = mpsc::sync_channel::<Vec<u8>>(2);
    thread::spawn(move || -> io::Result<()> {
        for bytes in write_rx {
            writer.write_all(&bytes)?;
            writer.flush()?;
        }
        Ok(())
    });
    worker.set_event_sender(Some(write_tx.clone()));
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        loop {
            let frame = read_frame(&mut reader);
            let disconnected = frame.is_err();
            if tx.send(frame).is_err() || disconnected {
                break;
            }
        }
    });
    let result = (|| { loop {
        match rx.recv_timeout(Duration::from_millis(8)) {
            Ok(Ok((opcode, body))) => {
                for frame in worker.handle_frame(opcode, &body) {
                    write_tx.send(frame).map_err(|_| io::Error::other("desktop writer disconnected"))?;
                }
            }
            Ok(Err(err)) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Ok(Err(err)) => return Err(err),
            Err(RecvTimeoutError::Timeout) => {
                if let Some(live) = worker.pump_live() {
                    let (opcode, body) = encode_outgoing(0, OP_LIVE, &live)
                        .map_err(|err| io::Error::other(err.0))?;
                    let bytes = crate::protocol::encode_frame(opcode, &body).map_err(|err| io::Error::other(err.0))?;
                    write_tx.send(bytes).map_err(|_| io::Error::other("desktop writer disconnected"))?;
                }
            }
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    } })();
    worker.set_event_sender(None);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{decode_outgoing, encode_request, read_frame, write_frame, Request, PROTOCOL_VERSION};
    use crate::session::{FakeCapture, FakePointer, ManualClock, Worker};
    use crate::protocol::DisplayInfo;
    use image::{Rgba, RgbaImage};
    use interprocess::local_socket::Stream;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NAMES: AtomicU32 = AtomicU32::new(1);

    #[test]
    fn announce_path_is_a_named_pipe_on_windows() {
        let path = pipe_announce(42);
        #[cfg(windows)]
        assert_eq!(path, r"\\.\pipe\t3-desktop-42");
        #[cfg(not(windows))]
        assert_eq!(path, "/tmp/t3-desktop-42.sock");
    }

    #[test]
    fn a_real_pipe_roundtrips_hello() {
        let name = format!("t3-desktop-test-{}-{}", std::process::id(), NAMES.fetch_add(1, Ordering::Relaxed));
        let server_name = name.clone();
        let server = thread::spawn(move || {
            let bound = server_name.to_ns_name::<GenericNamespaced>().unwrap();
            let listener = ListenerOptions::new().name(bound).create_sync().unwrap();
            let mut stream = listener.accept().unwrap();
            let (opcode, body) = read_frame(&mut stream).unwrap();
            let mut worker = sample_worker();
            for frame in worker.handle_frame(opcode, &body) {
                stream.write_all(&frame).unwrap();
            }
            stream.flush().unwrap();
        });

        let mut client = connect_retry(&name);
        let (opcode, body) = encode_request(3, &Request::Hello { version: PROTOCOL_VERSION }).unwrap();
        write_frame(&mut client, opcode, &body).unwrap();
        client.flush().unwrap();
        let (opcode, payload) = read_frame(&mut client).unwrap();
        let (request_id, message) = decode_outgoing(opcode, &payload).unwrap();
        assert_eq!(request_id, 3);
        assert!(matches!(
            message,
            crate::protocol::Outgoing::Hello { version: PROTOCOL_VERSION, capture_ready: true, input_ready: true }
        ));
        server.join().unwrap();
    }

    fn connect_retry(name: &str) -> Stream {
        let mut last = None;
        for _ in 0..50 {
            let bound = name.to_ns_name::<GenericNamespaced>().unwrap();
            match Stream::connect(bound) {
                Ok(stream) => return stream,
                Err(err) => {
                    last = Some(err);
                    thread::sleep(Duration::from_millis(20));
                }
            }
        }
        panic!("pipe connect failed: {last:?}");
    }

    fn sample_worker() -> Worker<FakeCapture, FakePointer, ManualClock> {
        let capture = FakeCapture {
            displays: vec![DisplayInfo {
                id: 1,
                x: 0,
                y: 0,
                width: 10,
                height: 10,
                scale_x100: 100,
                primary: true,
                name: "Pipe".into(),
            }],
            image: RgbaImage::from_pixel(2, 2, Rgba([1, 2, 3, 255])),
            grabs: 0,
            title: None,
            watched: None,
        };
        Worker::new(
            capture,
            FakePointer { cursor: (0, 0), escape: false, calls: Vec::new() },
            ManualClock { now: 0, slept: Vec::new() },
        )
    }
}
