//! Audio tags for SonaFlow: one process, JSON out, no library linked into the app.
//!
//! Commands:
//!   read <file>...              metadata for each file, as a JSON array
//!   cover-get <file> <out>      write the embedded picture to <out>
//!   cover-set <file> <cover>    embed <cover> as the front cover
//!   tags-set <file> [--title T] [--artist A] [--album B] [--year Y] [--cover C]
//!
//! Exit code is 0 when the command applied to every file, 1 otherwise; errors go
//! to stderr, so a caller can tell "no cover" (exit 0, empty) from a real fault.

use std::path::Path;

/// Custom tag carrying "provider:source_id" (TXXX/comment, ignored by players).
const SOURCE_KEY: &str = "sf_SOURCE";

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::{ItemKey, TagExt};
use lofty::probe::Probe;
use lofty::id3::v2::{ExtendedTextFrame, Frame, Id3v2Tag};
use lofty::mp4::{Atom, AtomData, AtomIdent, Ilst};
use lofty::ogg::VorbisComments;
use lofty::tag::{Tag, TagType};
use lofty::TextEncoding;

/// MP4 keeps a custom key in a freeform atom, which the portable Tag does not
/// carry either way — so read it from the file's own tag.
fn mp4_source(path: &str) -> Option<String> {
    use lofty::config::ParseOptions;
    use lofty::mp4::Mp4File;
    let mut file = std::fs::File::open(path).ok()?;
    let mp4 = Mp4File::read_from(&mut file, ParseOptions::new()).ok()?;
    let ident = AtomIdent::Freeform {
        mean: std::borrow::Cow::Borrowed("com.apple.iTunes"),
        name: std::borrow::Cow::Borrowed(SOURCE_KEY),
    };
    mp4.ilst().and_then(|ilst| {
        ilst.get(&ident).and_then(|atom| match atom.data().next() {
            Some(AtomData::UTF8(v)) | Some(AtomData::UTF16(v)) => Some(v.clone()),
            _ => None,
        })
    })
}

fn read_one(path: &str) -> serde_json::Value {
    let file = match lofty::read_from_path(Path::new(path)) {
        Ok(f) => f,
        Err(e) => return serde_json::json!({"path": path, "ok": false, "error": e.to_string()}),
    };
    let props = file.properties();
    let tag = file.primary_tag().or_else(|| file.first_tag());
    let text = |key: ItemKey| tag.and_then(|t| t.get_string(&key)).map(str::to_string);

    let cover = tag.and_then(|t| {
        t.pictures()
            .iter()
            .find(|p| p.pic_type() == PictureType::CoverFront)
            .or_else(|| t.pictures().first())
    });

    serde_json::json!({
        "path": path,
        "ok": true,
        "duration": props.duration().as_secs(),
        "bitrate": props.audio_bitrate(),
        "sample_rate": props.sample_rate(),
        "channels": props.channels(),
        "title": text(ItemKey::TrackTitle),
        "artist": text(ItemKey::TrackArtist),
        "album": text(ItemKey::AlbumTitle),
        "year": text(ItemKey::Year).or_else(|| text(ItemKey::RecordingDate)),
        "track": text(ItemKey::TrackNumber),
        "disc": text(ItemKey::DiscNumber),
        "genre": text(ItemKey::Genre),
        "source": text(ItemKey::Unknown(SOURCE_KEY.to_string())).or_else(|| mp4_source(path)),
        "cover_mime": cover.map(|p| p.mime_type().map(|m| m.to_string()).unwrap_or_default()),
        "cover_bytes": cover.map(|p| p.data().len()).unwrap_or(0),
        // The app keys artwork by this digest; hashing here saves shipping the
        // picture itself back over the pipe on every scanned file.
        "cover_sha256": cover.map(|p| sha256_hex(p.data())),
    })
}

/// The tag a format actually stores, creating one when the file has none yet.
fn tag_for_write(path: &Path) -> Result<(lofty::file::TaggedFile, TagType), String> {
    let tagged = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;
    let tag_type = tagged
        .primary_tag()
        .map(|t| t.tag_type())
        .unwrap_or_else(|| tagged.file_type().primary_tag_type());
    Ok((tagged, tag_type))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn mime_of(bytes: &[u8]) -> MimeType {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        MimeType::Png
    } else {
        MimeType::Jpeg
    }
}

fn write_tag(path: &Path, source: Option<String>, edit: impl FnOnce(&mut Tag)) -> Result<(), String> {
    let (mut tagged, tag_type) = tag_for_write(path)?;
    if tagged.tag(tag_type).is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged.tag_mut(tag_type).ok_or("no writable tag")?;
    edit(tag);

    // A custom key survives only in a format's own tag: the portable Tag has
    // nowhere to put it and drops it on the way out. Convert, add, save.
    let Some(src) = source else {
        return tag.save_to_path(path, WriteOptions::default()).map_err(|e| e.to_string());
    };
    let opts = WriteOptions::default();
    match tag_type {
        TagType::Id3v2 => {
            let mut id3 = Id3v2Tag::from(tag.clone());
            id3.insert(Frame::UserText(ExtendedTextFrame::new(
                TextEncoding::UTF8,
                SOURCE_KEY.to_string(),
                src,
            )));
            id3.save_to_path(path, opts).map_err(|e| e.to_string())
        }
        TagType::VorbisComments => {
            let mut vorbis = VorbisComments::from(tag.clone());
            vorbis.insert(SOURCE_KEY.to_string(), src);
            vorbis.save_to_path(path, opts).map_err(|e| e.to_string())
        }
        TagType::Mp4Ilst => {
            let mut ilst = Ilst::from(tag.clone());
            ilst.insert(Atom::new(
                AtomIdent::Freeform {
                    mean: std::borrow::Cow::Borrowed("com.apple.iTunes"),
                    name: std::borrow::Cow::Borrowed(SOURCE_KEY),
                },
                AtomData::UTF8(src),
            ));
            ilst.save_to_path(path, opts).map_err(|e| e.to_string())
        }
        _ => tag.save_to_path(path, opts).map_err(|e| e.to_string()),
    }
}

fn cover_get(path: &str, out: &str) -> Result<bool, String> {
    let file = lofty::read_from_path(Path::new(path)).map_err(|e| e.to_string())?;
    let tag = match file.primary_tag().or_else(|| file.first_tag()) {
        Some(t) => t,
        None => return Ok(false),
    };
    let pic = tag
        .pictures()
        .iter()
        .find(|p| p.pic_type() == PictureType::CoverFront)
        .or_else(|| tag.pictures().first());
    match pic {
        Some(p) => {
            std::fs::write(out, p.data()).map_err(|e| e.to_string())?;
            println!("{}", p.mime_type().map(|m| m.to_string()).unwrap_or_default());
            Ok(true)
        }
        None => Ok(false),
    }
}

fn cover_set(path: &str, cover: &str) -> Result<(), String> {
    let bytes = std::fs::read(cover).map_err(|e| e.to_string())?;
    let picture = Picture::new_unchecked(
        PictureType::CoverFront,
        Some(mime_of(&bytes)),
        Some("Cover".to_string()),
        bytes,
    );
    write_tag(Path::new(path), None, |tag| {
        // One front cover, not a pile: replace whatever was there.
        tag.remove_picture_type(PictureType::CoverFront);
        tag.push_picture(picture);
    })
}

fn tags_set(path: &str, args: &[String]) -> Result<(), String> {
    let mut fields: Vec<(ItemKey, String)> = Vec::new();
    let mut cover: Option<Vec<u8>> = None;
    let mut source: Option<String> = None;
    let mut i = 0;
    while i + 1 < args.len() {
        let value = args[i + 1].clone();
        match args[i].as_str() {
            "--title" => fields.push((ItemKey::TrackTitle, value)),
            "--artist" => fields.push((ItemKey::TrackArtist, value)),
            "--album" => fields.push((ItemKey::AlbumTitle, value)),
            // Both, deliberately: readers look in either, and writing one while
            // the other still holds an old value is how a file ends up claiming
            // two different years.
            "--year" => {
                fields.push((ItemKey::RecordingDate, value.clone()));
                fields.push((ItemKey::Year, value));
            }
            "--track" => fields.push((ItemKey::TrackNumber, value)),
            "--source" => source = Some(value),
            "--cover" => cover = Some(std::fs::read(&value).map_err(|e| e.to_string())?),
            other => return Err(format!("unknown option {other}")),
        }
        i += 2;
    }
    write_tag(Path::new(path), source, |tag| {
        for (key, value) in fields {
            if value.is_empty() {
                tag.remove_key(&key);
            } else {
                tag.insert_text(key, value);
            }
        }
        if let Some(bytes) = cover {
            let picture = Picture::new_unchecked(
                PictureType::CoverFront,
                Some(mime_of(&bytes)),
                Some("Cover".to_string()),
                bytes,
            );
            tag.remove_picture_type(PictureType::CoverFront);
            tag.push_picture(picture);
        }
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: tagtool read|cover-get|cover-set|tags-set ...");
        std::process::exit(2);
    }

    let result: Result<(), String> = match args[0].as_str() {
        "read" => {
            let rows: Vec<serde_json::Value> = args[1..].iter().map(|p| read_one(p)).collect();
            println!("{}", serde_json::to_string(&rows).unwrap_or_else(|_| "[]".into()));
            Ok(())
        }
        "cover-get" if args.len() >= 3 => cover_get(&args[1], &args[2]).map(|found| {
            if !found {
                std::process::exit(3); // no cover is not a failure, but say so
            }
        }),
        "cover-set" if args.len() >= 3 => cover_set(&args[1], &args[2]),
        "tags-set" if args.len() >= 2 => tags_set(&args[1], &args[2..]),
        other => Err(format!("unknown command {other}")),
    };

    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
