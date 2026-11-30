fn main() {
    if let Err(err) = t3_desktop_worker::boot_and_serve() {
        eprintln!("desktop-worker: {err}");
        std::process::exit(1);
    }
}
