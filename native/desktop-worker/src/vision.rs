//! Agent and live views of one warm frame.
//!
//! The agent view fits inside 1280×800. A 16×16 luminance hash skips a repeat.
//! The ruler is drawn only on the agent view.

use image::codecs::jpeg::JpegEncoder;
use image::{imageops::FilterType, ExtendedColorType, ImageEncoder, RgbaImage};
use std::io::Cursor;
use std::time::Instant;

pub const AGENT_MAX_W: u32 = 1280;
pub const AGENT_MAX_H: u32 = 800;
pub const LIVE_MAX_W: u32 = 1920;
pub const LIVE_MAX_H: u32 = 1080;
pub const AGENT_QUALITY: u8 = 70;
pub const LIVE_QUALITY: u8 = 60;
pub const LIVE_QUALITY_FLOOR: u8 = 40;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FramePurpose {
    Live,
    Agent,
}

pub fn fit_within(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
    if width == 0 || height == 0 {
        return (1, 1);
    }
    if width <= max_width && height <= max_height {
        return (width, height);
    }
    let scale = (max_width as f64 / width as f64).min(max_height as f64 / height as f64);
    let fitted_width = ((width as f64) * scale).round().max(1.0) as u32;
    let fitted_height = ((height as f64) * scale).round().max(1.0) as u32;
    (fitted_width.min(max_width), fitted_height.min(max_height))
}

pub fn tile_hash(image: &RgbaImage) -> u64 {
    const TILES: u32 = 16;
    let tile_width = (image.width() / TILES).max(1);
    let tile_height = (image.height() / TILES).max(1);
    let mut hash = 0u64;
    for tile_y in 0..TILES {
        for tile_x in 0..TILES {
            let x0 = tile_x * tile_width;
            let y0 = tile_y * tile_height;
            if x0 >= image.width() || y0 >= image.height() {
                continue;
            }
            let x1 = (x0 + tile_width).min(image.width());
            let y1 = (y0 + tile_height).min(image.height());
            let mut sum = 0u64;
            let mut count = 0u64;
            for y in y0..y1 {
                for x in x0..x1 {
                    let pixel = image.get_pixel(x, y).0;
                    sum += (u64::from(pixel[0]) * 3 + u64::from(pixel[1]) * 6 + u64::from(pixel[2])) / 10;
                    count += 1;
                }
            }
            let average = if count == 0 { 0 } else { sum / count };
            let index = tile_y * TILES + tile_x;
            hash ^= average
                .wrapping_mul(0x9E37_79B1_85EB_CA87)
                .rotate_left(index % 64);
        }
    }
    hash
}

pub fn draw_ruler(image: &mut RgbaImage) {
    let width = image.width();
    let height = image.height();
    for x in (0..width).step_by(100) {
        for y in 0..height {
            image.put_pixel(x, y, image::Rgba([20, 20, 20, 255]));
        }
    }
    for y in (0..height).step_by(100) {
        for x in 0..width {
            image.put_pixel(x, y, image::Rgba([20, 20, 20, 255]));
        }
    }
}

pub fn encode_jpeg(image: &RgbaImage, quality: u8) -> Result<(Vec<u8>, u128), String> {
    let started = Instant::now();
    let mut rgb = Vec::with_capacity((image.width() as usize) * (image.height() as usize) * 3);
    for pixel in image.pixels() {
        rgb.extend_from_slice(&pixel.0[..3]);
    }
    let mut output = Cursor::new(Vec::new());
    let encoder = JpegEncoder::new_with_quality(&mut output, quality);
    encoder
        .write_image(
            &rgb,
            image.width(),
            image.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|err| err.to_string())?;
    let elapsed = started.elapsed().as_millis();
    Ok((output.into_inner(), elapsed))
}

pub struct PreparedView {
    pub image: RgbaImage,
    pub hash: u64,
    pub jpeg: Vec<u8>,
    pub encode_ms: u128,
}

pub fn prepare_view(
    source: &RgbaImage,
    purpose: FramePurpose,
    ruler: bool,
    quality: u8,
) -> Result<PreparedView, String> {
    prepare_view_if_changed(source, purpose, ruler, quality, None)
}

pub fn prepare_view_if_changed(
    source: &RgbaImage, purpose: FramePurpose, ruler: bool, quality: u8, previous: Option<u64>,
) -> Result<PreparedView, String> {
    let (max_width, max_height) = match purpose {
        FramePurpose::Agent => (AGENT_MAX_W, AGENT_MAX_H),
        FramePurpose::Live => (LIVE_MAX_W, LIVE_MAX_H),
    };
    let (width, height) = fit_within(source.width(), source.height(), max_width, max_height);
    let mut image = if width == source.width() && height == source.height() {
        source.clone()
    } else {
        image::imageops::resize(source, width, height, FilterType::Triangle)
    };
    // Hash the scene before the ruler. The ruler is an annotation and must not hide a change.
    let hash = tile_hash(&image);
    if previous == Some(hash) {
        return Ok(PreparedView { image, hash, jpeg: Vec::new(), encode_ms: 0 });
    }
    if ruler && purpose == FramePurpose::Agent {
        draw_ruler(&mut image);
    }
    let (jpeg, encode_ms) = encode_jpeg(&image, quality)?;
    Ok(PreparedView {
        image,
        hash,
        jpeg,
        encode_ms,
    })
}

pub fn next_jpeg_quality(current: u8, encode_ms: u128, purpose: FramePurpose) -> u8 {
    if purpose != FramePurpose::Live {
        return AGENT_QUALITY;
    }
    if encode_ms > 20 {
        return LIVE_QUALITY_FLOOR;
    }
    if encode_ms < 8 {
        return LIVE_QUALITY;
    }
    current.clamp(LIVE_QUALITY_FLOOR, LIVE_QUALITY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn pattern(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| Rgba([(x % 251) as u8, (y % 251) as u8, ((x + y) % 251) as u8, 255]))
    }

    #[test]
    fn fit_keeps_aspect_inside_the_agent_box() {
        assert_eq!(fit_within(3000, 2000, AGENT_MAX_W, AGENT_MAX_H), (1200, 800));
        assert_eq!(fit_within(2560, 1440, AGENT_MAX_W, AGENT_MAX_H), (1280, 720));
        assert_eq!(fit_within(800, 600, AGENT_MAX_W, AGENT_MAX_H), (800, 600));
    }

    #[test]
    fn tile_hash_ignores_nothing_and_sees_one_tile_change() {
        let image = pattern(32, 32);
        assert_eq!(tile_hash(&image), tile_hash(&image));
        let mut changed = image.clone();
        changed.put_pixel(0, 0, Rgba([255, 255, 255, 255]));
        assert_ne!(tile_hash(&image), tile_hash(&changed));
    }

    #[test]
    fn agent_view_is_jpeg_inside_1280_by_800_and_ruler_changes_the_hash() {
        let source = pattern(3000, 2000);
        let plain = prepare_view(&source, FramePurpose::Agent, false, AGENT_QUALITY).unwrap();
        let ruled = prepare_view(&source, FramePurpose::Agent, true, AGENT_QUALITY).unwrap();
        assert_eq!(plain.image.width(), 1200);
        assert_eq!(plain.image.height(), 800);
        assert!(plain.jpeg.starts_with(&[0xff, 0xd8]));
        assert!(plain.jpeg.len() > 100);
        assert!(plain.jpeg.len() < 400_000);
        assert_eq!(plain.hash, ruled.hash);
        assert_ne!(plain.jpeg, ruled.jpeg);
        assert_eq!(ruled.image.get_pixel(0, 0).0, [20, 20, 20, 255]);
    }

    #[test]
    fn unchanged_views_skip_jpeg_encoding() {
        let source = pattern(64, 64);
        let first = prepare_view(&source, FramePurpose::Live, false, LIVE_QUALITY).unwrap();
        let same = prepare_view_if_changed(&source, FramePurpose::Live, false, LIVE_QUALITY, Some(first.hash)).unwrap();
        assert_eq!(same.hash, first.hash);
        assert!(same.jpeg.is_empty());
        assert_eq!(same.encode_ms, 0);
        let changed = RgbaImage::from_pixel(64, 64, Rgba([255, 255, 255, 255]));
        let next = prepare_view_if_changed(&changed, FramePurpose::Live, false, LIVE_QUALITY, Some(first.hash)).unwrap();
        assert_ne!(next.hash, first.hash);
        assert!(next.jpeg.starts_with(&[0xff, 0xd8]));
    }

    #[test]
    fn slow_live_encode_drops_quality_and_a_fast_one_restores_it() {
        assert_eq!(next_jpeg_quality(LIVE_QUALITY, 25, FramePurpose::Live), LIVE_QUALITY_FLOOR);
        assert_eq!(next_jpeg_quality(LIVE_QUALITY_FLOOR, 4, FramePurpose::Live), LIVE_QUALITY);
        assert_eq!(next_jpeg_quality(40, 25, FramePurpose::Agent), AGENT_QUALITY);
    }
}
