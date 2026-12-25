//! Windows DPAPI (`CryptUnprotectData`, CurrentUser scope) helper for decrypting
//! Cursor CLI's `%APPDATA%\Cursor\auth.dpapi` credential envelope.

use base64::Engine;

/// Parse Cursor CLI's `auth.dpapi` JSON envelope (`{"version":1,"dpapi":"<base64>"}`)
/// and return the trimmed base64 ciphertext string.
pub fn parse_cursor_dpapi_envelope_b64(text: &str) -> Result<String, String> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let value: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|e| format!("invalid auth.dpapi JSON: {e}"))?;
    let version = value.get("version").and_then(|v| v.as_u64());
    if version != Some(1) {
        return Err(format!(
            "unsupported auth.dpapi version: {:?}",
            value.get("version")
        ));
    }
    let dpapi = value
        .get("dpapi")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "auth.dpapi missing non-empty \"dpapi\" field".to_string())?;
    Ok(dpapi.to_string())
}

/// Decrypt raw Windows DPAPI bytes for the current user (`CRYPTPROTECT_UI_FORBIDDEN`, no entropy).
#[cfg(windows)]
pub fn unprotect_current_user_bytes(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use core::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn GetLastError() -> u32;
    }

    if ciphertext.is_empty() {
        return Err("DPAPI ciphertext is empty".to_string());
    }
    let cb_data = u32::try_from(ciphertext.len())
        .map_err(|_| "DPAPI ciphertext exceeds u32::MAX bytes".to_string())?;

    let mut in_buf = ciphertext.to_vec();
    let in_blob = DataBlob {
        cb_data,
        pb_data: in_buf.as_mut_ptr(),
    };
    let mut out_blob = DataBlob {
        cb_data: 0,
        pb_data: ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    if ok == 0 {
        let code = unsafe { GetLastError() };
        return Err(format!("CryptUnprotectData failed (Win32 error 0x{code:08x})"));
    }

    let plaintext = if out_blob.pb_data.is_null() || out_blob.cb_data == 0 {
        Vec::new()
    } else {
        let len = out_blob.cb_data as usize;
        let bytes = unsafe { std::slice::from_raw_parts(out_blob.pb_data, len).to_vec() };
        unsafe {
            ptr::write_bytes(out_blob.pb_data, 0, len);
            LocalFree(out_blob.pb_data as *mut c_void);
        }
        bytes
    };

    Ok(plaintext)
}

#[cfg(not(windows))]
pub fn unprotect_current_user_bytes(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("Windows DPAPI is only available on Windows".to_string())
}

/// Base64-decode a Windows DPAPI blob and decrypt it to a UTF-8 string for the current user.
pub fn unprotect_current_user_b64_utf8(b64: &str) -> Result<String, String> {
    let compact: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err("DPAPI base64 payload is empty".to_string());
    }
    let ciphertext = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|e| format!("invalid base64 in DPAPI payload: {e}"))?;
    let plaintext = unprotect_current_user_bytes(&ciphertext)?;
    String::from_utf8(plaintext).map_err(|e| format!("decrypted DPAPI payload is not UTF-8: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_cursor_dpapi_envelope() {
        let b64 = parse_cursor_dpapi_envelope_b64(r#"{"version":1,"dpapi":"AQAAANCMnd8="}"#)
            .expect("valid v1 envelope");
        assert_eq!(b64, "AQAAANCMnd8=");

        let with_bom =
            parse_cursor_dpapi_envelope_b64("\u{feff} { \"version\": 1, \"dpapi\": \"  YWJj  \" } ")
                .expect("BOM + whitespace");
        assert_eq!(with_bom, "YWJj");
    }

    #[test]
    fn rejects_invalid_cursor_dpapi_envelopes() {
        assert!(parse_cursor_dpapi_envelope_b64(r#"{"version":2,"dpapi":"YWJj"}"#).is_err());
        assert!(parse_cursor_dpapi_envelope_b64(r#"{"dpapi":"YWJj"}"#).is_err());
        assert!(parse_cursor_dpapi_envelope_b64(r#"{"version":1,"dpapi":"   "}"#).is_err());
        assert!(parse_cursor_dpapi_envelope_b64("not json").is_err());
    }

    #[test]
    fn rejects_empty_and_invalid_base64() {
        assert!(unprotect_current_user_b64_utf8("   ").is_err());
        assert!(unprotect_current_user_b64_utf8("not!valid!base64").is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_reports_unavailable_without_panicking() {
        let err = unprotect_current_user_b64_utf8("YWJj").unwrap_err();
        assert!(err.contains("only available on Windows"));
    }

    #[cfg(windows)]
    #[test]
    fn round_trips_current_user_dpapi_on_windows() {
        use core::ffi::c_void;
        use std::ptr;

        #[repr(C)]
        struct DataBlob {
            cb_data: u32,
            pb_data: *mut u8,
        }

        const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

        #[link(name = "crypt32")]
        unsafe extern "system" {
            fn CryptProtectData(
                p_data_in: *const DataBlob,
                sz_data_descr: *const u16,
                p_optional_entropy: *const DataBlob,
                pv_reserved: *mut c_void,
                p_prompt_struct: *mut c_void,
                dw_flags: u32,
                p_data_out: *mut DataBlob,
            ) -> i32;
        }

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        }

        let secret = r#"{"accessToken":"jwt.access.tok","refreshToken":"jwt.refresh.tok"}"#;
        let mut raw = secret.as_bytes().to_vec();
        let in_blob = DataBlob {
            cb_data: raw.len() as u32,
            pb_data: raw.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        assert_ne!(ok, 0, "CryptProtectData failed");
        let protected = unsafe {
            let bytes =
                std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize).to_vec();
            LocalFree(out_blob.pb_data as *mut c_void);
            bytes
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&protected);
        let decrypted = unprotect_current_user_b64_utf8(&b64).expect("decrypt round-trip");
        assert_eq!(decrypted, secret);
    }
}
