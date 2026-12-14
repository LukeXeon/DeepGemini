//! Zero-dependency reader for Gemini.app's active local account alias.
//!
//! `~/Library/Application Support/com.google.GeminiMacOS/account_config` stores a
//! compact protobuf payload whose field 4 (wire type 2, length-delimited UTF-8)
//! holds the local account alias (e.g. `user1`, `user2`). Reading this alias lets
//! DeepGemini isolate cached chats, quota state, and session bindings across
//! Gemini account switches without touching any PII or requiring configuration.

use std::path::PathBuf;

use crate::types::home_dir;

const ACCOUNT_CONFIG_REL: &str =
    "Library/Application Support/com.google.GeminiMacOS/account_config";
const ACTIVE_USER_ALIAS_FIELD: u64 = 4;

pub fn account_config_path() -> PathBuf {
    home_dir().join(ACCOUNT_CONFIG_REL)
}

fn read_varint(bytes: &[u8], pos: &mut usize) -> Option<u64> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    while *pos < bytes.len() && shift < 64 {
        let b = bytes[*pos];
        *pos += 1;
        if shift == 63 && b > 1 {
            return None;
        }
        value |= u64::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Some(value);
        }
        shift += 7;
    }
    None
}

/// Parse `active_user_alias` (protobuf field 4, length-delimited UTF-8) from raw bytes.
pub fn parse_active_account_alias(bytes: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    let mut alias: Option<String> = None;
    while pos < bytes.len() {
        let Some(tag) = read_varint(bytes, &mut pos) else {
            break;
        };
        let field_num = tag >> 3;
        let wire_type = tag & 0x7;
        if field_num == 0 {
            break;
        }
        match wire_type {
            0 => {
                if read_varint(bytes, &mut pos).is_none() {
                    break;
                }
            }
            1 => {
                let Some(next) = pos.checked_add(8) else {
                    break;
                };
                if next > bytes.len() {
                    break;
                }
                pos = next;
            }
            2 => {
                let Some(raw_len) = read_varint(bytes, &mut pos) else {
                    break;
                };
                let Ok(len) = usize::try_from(raw_len) else {
                    break;
                };
                let Some(end) = pos.checked_add(len) else {
                    break;
                };
                if end > bytes.len() {
                    break;
                }
                let chunk = &bytes[pos..end];
                pos = end;
                if field_num == ACTIVE_USER_ALIAS_FIELD {
                    if let Ok(s) = std::str::from_utf8(chunk) {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() && trimmed.chars().all(|c| !c.is_control()) {
                            alias = Some(trimmed.to_string());
                        }
                    }
                }
            }
            5 => {
                let Some(next) = pos.checked_add(4) else {
                    break;
                };
                if next > bytes.len() {
                    break;
                }
                pos = next;
            }
            _ => break,
        }
    }
    alias
}

/// Detect the active Gemini.app local account alias from `account_config`, if available.
pub fn detect_active_account_alias() -> Option<String> {
    let bytes = std::fs::read(account_config_path()).ok()?;
    parse_active_account_alias(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_ld_field(field_num: u64, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![((field_num << 3) | 2) as u8];
        out.push(payload.len() as u8);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn parses_field_4_with_trailing_fields() {
        let mut buf = encode_ld_field(4, b"user1");
        buf.extend_from_slice(&encode_ld_field(6, &[0x01, 0x02, 0x03, 0x04]));
        assert_eq!(parse_active_account_alias(&buf).as_deref(), Some("user1"));
    }

    #[test]
    fn last_field_4_wins_per_protobuf_merge_semantics() {
        let mut buf = encode_ld_field(4, b"user1");
        buf.extend_from_slice(&[0x08, 0x2a]); // field 1 varint = 42
        buf.extend_from_slice(&encode_ld_field(4, b"user2"));
        assert_eq!(parse_active_account_alias(&buf).as_deref(), Some("user2"));
    }

    #[test]
    fn ignores_missing_empty_invalid_or_truncated_payloads() {
        assert_eq!(parse_active_account_alias(&[]), None);
        assert_eq!(
            parse_active_account_alias(&encode_ld_field(6, b"other")),
            None
        );
        assert_eq!(
            parse_active_account_alias(&encode_ld_field(4, b"   ")),
            None
        );
        assert_eq!(
            parse_active_account_alias(&encode_ld_field(4, &[0xff, 0xfe])),
            None
        );
        assert_eq!(parse_active_account_alias(&[0x22, 0x10, b'a', b'b']), None);
    }
}
