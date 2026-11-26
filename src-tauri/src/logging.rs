//! Session logs: terminal output written to a text file, with terminal
//! control sequences (colours, cursor movement, titles) removed.

use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::Path;

use anyhow::{Context, Result};

pub struct SessionLog {
    file: BufWriter<File>,
    strip: AnsiStripper,
}

impl SessionLog {
    /// Opens (appending to) `path` and writes `header` as the first line.
    pub fn open(path: &Path, header: &str) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .with_context(|| format!("opening {}", path.display()))?;
        let mut log = Self { file: BufWriter::new(file), strip: AnsiStripper::default() };
        writeln!(log.file, "{header}")?;
        log.file.flush()?;
        Ok(log)
    }

    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        let text = self.strip.feed(bytes);
        if !text.is_empty() {
            self.file.write_all(&text)?;
            self.file.flush()?;
        }
        Ok(())
    }
}

#[derive(Default, Clone, Copy, PartialEq)]
enum State {
    #[default]
    Text,
    Esc,
    /// CSI: ESC [ … final byte.
    Csi,
    /// OSC / DCS / other string: ends with BEL or ESC \.
    Str,
    StrEsc,
}

/// Removes escape sequences and carriage returns from a byte stream; state
/// carries over between chunks so split sequences are handled.
#[derive(Default)]
pub struct AnsiStripper {
    state: State,
}

impl AnsiStripper {
    pub fn feed(&mut self, input: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(input.len());
        for &b in input {
            self.state = match (self.state, b) {
                (State::Text, 0x1b) => State::Esc,
                (State::Text, b'\r') => State::Text,
                // Keep text, newlines and tabs; drop other control characters (bell, …).
                (State::Text, b) => {
                    if b >= 0x20 || b == b'\n' || b == b'\t' {
                        out.push(b);
                    }
                    State::Text
                }
                (State::Esc, b'[') => State::Csi,
                (State::Esc, b']' | b'P' | b'X' | b'^' | b'_') => State::Str,
                // Two-byte sequences (ESC =, ESC 7, ESC ( B …): the byte after
                // an intermediate like '(' is swallowed by staying in Esc.
                (State::Esc, b'(' | b')' | b'*' | b'+' | b'#' | b'%') => State::Esc,
                (State::Esc, _) => State::Text,
                (State::Csi, 0x40..=0x7e) => State::Text,
                (State::Csi, _) => State::Csi,
                (State::Str, 0x07) => State::Text,
                (State::Str, 0x1b) => State::StrEsc,
                (State::Str, _) => State::Str,
                (State::StrEsc, b'\\') => State::Text,
                (State::StrEsc, _) => State::Str,
            };
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(chunks: &[&[u8]]) -> String {
        let mut s = AnsiStripper::default();
        let mut out = Vec::new();
        for c in chunks {
            out.extend(s.feed(c));
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn removes_colours_titles_and_carriage_returns() {
        let raw: &[u8] = b"\x1b]0;user@host: ~\x07\x1b[01;32muser@host\x1b[00m:\x1b[01;34m~\x1b[00m$ ls\r\n\x1b[0m\x1b[01;34mdir\x1b[0m  file\r\n";
        assert_eq!(strip(&[raw]), "user@host:~$ ls\ndir  file\n");
    }

    #[test]
    fn sequences_split_across_chunks() {
        assert_eq!(strip(&[b"a\x1b[3", b"1mred\x1b", b"[0m b\x1b]2;ti", b"tle\x1b", b"\\c"]), "ared bc");
    }

    #[test]
    fn charset_and_keypad_sequences() {
        assert_eq!(strip(&[b"\x1b(Bx\x1b=y\x1b>z\x07"]), "xyz");
    }

    #[test]
    fn writes_header_and_appends() {
        let dir = std::env::temp_dir().join(format!("ca-log-{}", std::process::id()));
        let path = dir.join("s.log");
        let mut log = SessionLog::open(&path, "# first").unwrap();
        log.write(b"\x1b[1mhello\x1b[0m\r\n").unwrap();
        drop(log);
        let mut log = SessionLog::open(&path, "# second").unwrap();
        log.write(b"again\r\n").unwrap();
        drop(log);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# first\nhello\n# second\nagain\n");
        let _ = std::fs::remove_dir_all(dir);
    }
}
