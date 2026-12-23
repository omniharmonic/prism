//! Idempotent tag-schema seeding for newly created local vaults.
//!
//! Mirrors `apps/server/scripts/lib/seed-tag-schemas.ts` so the desktop
//! `vault_create` path provisions starter schemas exactly like the web/server
//! `seedTagSchemas`. The canonical source of truth —
//! `packages/core/src/lib/schemas/tag-schemas.json` — is **bundled at compile
//! time** via `include_str!`, so the schema travels inside the binary and there
//! is no runtime path dependency (a released `.app` has no repo checkout).
//!
//! Safety contract (CRITICAL — never destructive, matching the server):
//!   - absent tag / bare tag with no schema → create with description + fields
//!   - present tag → ADD missing fields / fill an EMPTY description only;
//!                   NEVER overwrite an existing field def or a non-empty description
//!   - already complete → unchanged (no write)
//!
//! Only `description` + `fields` (+ `parent_names`) are seeded; `contentType` /
//! `precedence` are Prism-side renderer concerns and are not vault tag-schema state.
//!
//! Vault compatibility (same rules as the server seeder):
//!   - `indexed: true` is only sent on `string` fields we declare (vault 0.6.x
//!     500s — after a partial write — indexing anything else; 0.7.x 400s).
//!     Fields echoed back from the vault keep `indexed` for the types 0.7.x can
//!     index (string/integer/boolean/reference/date) and lose it otherwise.
//!   - vault ≥0.7.1 gates schema writes behind `vault:<name>:admin`; the PUTs
//!     use `admin_token` when given, and a 403 becomes an actionable error.
//!   - Parachute 0.9 keeps every name with fields under `/types`: schemas are read
//!     from `/tags` and `/types` (merged) and written to `/types/<tag>` (the
//!     shared probe `clients::parachute::vault_has_types`; 0.7.x stays on `/tags`).

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::clients::parachute::{merge_tag_rows, schema_path, vault_has_types};
use crate::error::PrismError;

/// Canonical schema source, bundled at compile time. Path is relative to THIS
/// source file (`apps/desktop/src-tauri/src/commands/`) → repo root → packages/core.
const TAG_SCHEMAS_JSON: &str =
    include_str!("../../../../../packages/core/src/lib/schemas/tag-schemas.json");

#[derive(Deserialize)]
struct SchemasFile {
    #[serde(default)]
    tags: HashMap<String, TagEntry>,
}

#[derive(Deserialize)]
struct TagEntry {
    #[serde(default)]
    description: Option<String>,
    /// Field definitions, passed through (minus non-string `indexed`) to the PUT body.
    #[serde(default)]
    fields: Option<Map<String, Value>>,
    /// Is-a parents (tag hierarchy), set only when the vault tag has none yet.
    #[serde(default)]
    parent_names: Option<Vec<String>>,
}

/// Types vault 0.7.x can index. Anything else carrying `indexed: true` is rejected.
const INDEXABLE_V07: [&str; 5] = ["string", "integer", "boolean", "reference", "date"];

/// Drop `indexed` from every field whose `type` fails `keep`.
fn strip_indexed(fields: &Map<String, Value>, keep: impl Fn(&str) -> bool) -> Map<String, Value> {
    fields
        .iter()
        .map(|(name, def)| {
            let mut def = def.clone();
            if let Some(obj) = def.as_object_mut() {
                let indexed = obj.get("indexed").and_then(Value::as_bool).unwrap_or(false);
                let ty = obj.get("type").and_then(Value::as_str).unwrap_or("");
                if indexed && !keep(ty) {
                    obj.remove("indexed");
                }
            }
            (name.clone(), def)
        })
        .collect()
}

/// Turn a failed schema request into an error an operator can act on.
async fn schema_error(resp: reqwest::Response, what: &str, vault: &str) -> PrismError {
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let error_type = body.get("error_type").and_then(Value::as_str).unwrap_or("");
    if status.as_u16() == 403 && error_type == "insufficient_scope" {
        return PrismError::Parachute(format!(
            "{what}: schema writes need vault:{vault}:admin (vault ≥0.7.1 refuses them with a write token) — \
             mint one with `parachute auth mint-token --scope vault:{vault}:admin --ephemeral`"
        ));
    }
    PrismError::Parachute(format!("{what}: {status} {error_type} {body}"))
}

/// What the seed did, for logging. (Not returned across the IPC boundary.)
#[derive(Debug, Default)]
pub struct SeedSummary {
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub unchanged: usize,
}

fn non_empty(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|t| !t.is_empty())
}

/// Provision tag schemas on a freshly minted vault. Idempotent + additive — safe
/// to run repeatedly. `server_root` is the bare hub root (no `/vault/...`), e.g.
/// `http://localhost:1940`.
pub async fn seed_tag_schemas(
    server_root: &str,
    vault: &str,
    token: &str,
    admin_token: Option<&str>,
) -> Result<SeedSummary, PrismError> {
    let write_token = admin_token.unwrap_or(token);
    let desired: SchemasFile = serde_json::from_str(TAG_SCHEMAS_JSON)
        .map_err(|e| PrismError::Config(format!("bundled tag-schemas.json is invalid: {e}")))?;

    let base = format!("{}/vault/{}/api", server_root.trim_end_matches('/'), vault);
    let client = reqwest::Client::new();

    // 1. Read existing schemas (name → (description, fields)). On Parachute 0.9 the
    //    names with fields are types, listed at /types only: read both and merge.
    let has_types = vault_has_types(&client, &base, Some(token)).await;
    let mut lists: Vec<Vec<Value>> = Vec::new();
    for space in if has_types { &["tags", "types"][..] } else { &["tags"][..] } {
        let resp = client
            .get(format!("{base}/{space}?include_schema=true"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(schema_error(resp, &format!("GET /{space}"), vault).await);
        }
        lists.push(resp.json().await?);
    }
    let types_list = if has_types { lists.pop().unwrap_or_default() } else { Vec::new() };
    let existing_list = merge_tag_rows(lists.pop().unwrap_or_default(), types_list);
    let mut existing: HashMap<String, (String, Map<String, Value>, bool)> = HashMap::new();
    for t in existing_list {
        let name = t.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let desc = t
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let fields = t
            .get("fields")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let has_parents = t
            .get("parent_names")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        existing.insert(name, (desc, strip_indexed(&fields, |t| INDEXABLE_V07.contains(&t)), has_parents));
    }

    let mut summary = SeedSummary::default();

    // 2. Per desired tag: create if absent/bare, else additive merge.
    for (tag, entry) in &desired.tags {
        let desired_desc = non_empty(&entry.description).unwrap_or("").to_string();
        let desired_fields = strip_indexed(&entry.fields.clone().unwrap_or_default(), |t| t == "string");
        let desired_parents = entry.parent_names.clone().unwrap_or_default();

        let cur = existing.get(tag);
        let has_schema = cur
            .map(|(d, f, _)| !d.trim().is_empty() || !f.is_empty())
            .unwrap_or(false);

        let (final_desc, final_fields, changed, is_create, send_parents) = if !has_schema {
            // Absent or bare → create. Skip entirely if there's nothing to seed.
            if desired_desc.is_empty() && desired_fields.is_empty() && desired_parents.is_empty() {
                summary.unchanged += 1;
                continue;
            }
            (desired_desc, desired_fields, true, true, !desired_parents.is_empty())
        } else {
            // Present with a schema → additive merge only.
            let (cur_desc, cur_fields, cur_has_parents) = cur.unwrap();
            // parent_names: only when the vault tag has none (never clobber a hierarchy).
            let add_parents = !cur_has_parents && !desired_parents.is_empty();
            let mut merged = cur_fields.clone();
            let mut added_any = false;
            for (fname, fdef) in &desired_fields {
                if !merged.contains_key(fname) {
                    merged.insert(fname.clone(), fdef.clone());
                    added_any = true;
                }
                // else: field already defined — NEVER overwrite.
            }
            let cur_desc_ne = cur_desc.trim();
            let fill_desc = cur_desc_ne.is_empty() && !desired_desc.is_empty();
            let final_desc = if cur_desc_ne.is_empty() {
                desired_desc
            } else {
                cur_desc_ne.to_string()
            };
            (final_desc, merged, added_any || fill_desc || add_parents, false, add_parents)
        };

        if !changed {
            summary.unchanged += 1;
            continue;
        }

        let mut body = json!({ "description": final_desc, "fields": final_fields });
        if send_parents {
            body["parent_names"] = json!(desired_parents);
        }
        let path = schema_path(has_types, tag);
        let resp = client
            .put(format!("{base}{path}"))
            .header("Authorization", format!("Bearer {write_token}"))
            .json(&body)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(schema_error(resp, &format!("PUT {path}"), vault).await);
        }

        if is_create {
            summary.created.push(tag.clone());
        } else {
            summary.updated.push(tag.clone());
        }
    }

    Ok(summary)
}

#[cfg(test)]
mod tests {
    //! The seed against a fake vault on loopback, once shaped like 0.7.9 (no `/types`)
    //! and once like 0.9.1 (`/types` holds every schema; `/tags/<name>` with fields 422s).
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    type Log = Arc<Mutex<Vec<(String, String)>>>;

    /// Serve canned answers; records `(method, path-with-query)` of every request.
    async fn fake_vault(v091: bool) -> (String, Log) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", listener.local_addr().unwrap());
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let seen = seen.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    // Read the head, then Content-Length bytes of body.
                    let (head_end, len) = loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..i]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                                .unwrap_or(0);
                            break (i + 4, len);
                        }
                    };
                    while buf.len() < head_end + len {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let mut parts = head.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    seen.lock().unwrap().push((method.clone(), path.clone()));
                    let api = "/vault/default/api";
                    let (status, body) = match (method.as_str(), path.as_str()) {
                        ("GET", p) if p == format!("{api}/tags?include_schema=true") => {
                            if v091 {
                                (200, r#"[{"name":"misc","count":1,"description":null}]"#)
                            } else {
                                (200, r#"[{"name":"person","count":2,"description":"A person","fields":{"email":{"type":"string"}}}]"#)
                            }
                        }
                        ("GET", p) if v091 && p.starts_with(&format!("{api}/types")) => {
                            (200, r#"[{"name":"person","count":2,"description":"A person","fields":{"email":{"type":"string"}},"parent_names":null}]"#)
                        }
                        ("PUT", p) if v091 && p.starts_with(&format!("{api}/tags/")) => {
                            (422, r#"{"error":"use PUT /api/types","error_type":"use_types_endpoint"}"#)
                        }
                        ("PUT", _) => (200, "{}"),
                        _ => (404, r#"{"error":"Not found"}"#),
                    };
                    let reply = format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });
        (root, log)
    }

    fn puts(log: &Log) -> Vec<String> {
        log.lock().unwrap().iter().filter(|(m, _)| m == "PUT").map(|(_, p)| p.clone()).collect()
    }

    #[tokio::test]
    async fn seeds_through_tags_on_079() {
        crate::clients::parachute::forget_vault_types();
        let (root, log) = fake_vault(false).await;
        let summary = seed_tag_schemas(&root, "default", "t", None).await.expect("seed on 0.7.9");
        let puts = puts(&log);
        assert!(!puts.is_empty());
        assert!(puts.iter().all(|p| p.starts_with("/vault/default/api/tags/")), "{puts:?}");
        // `person` already has a description and the field it shares; it is not re-created.
        assert!(!summary.created.contains(&"person".to_string()));
    }

    #[tokio::test]
    async fn seeds_through_types_on_091() {
        crate::clients::parachute::forget_vault_types();
        let (root, log) = fake_vault(true).await;
        let summary = seed_tag_schemas(&root, "default", "t", None).await.expect("seed on 0.9.1");
        let puts = puts(&log);
        assert!(!puts.is_empty());
        assert!(puts.iter().all(|p| p.starts_with("/vault/default/api/types/")), "{puts:?}");
        // The schema read from /types counts: `person` is not created again.
        assert!(!summary.created.contains(&"person".to_string()));
        assert!(log.lock().unwrap().iter().any(|(m, p)| m == "GET" && p == "/vault/default/api/types?include_schema=true"));
    }
}
