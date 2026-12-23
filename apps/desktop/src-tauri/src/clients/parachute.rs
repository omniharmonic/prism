use std::sync::RwLock;
use reqwest::{Client, RequestBuilder};
use crate::error::PrismError;
use crate::models::note::*;
use crate::models::link::*;

/// HTTP client for Parachute Vault 0.5.x API.
///
/// Every per-vault resource lives under a vault-scoped root:
/// `GET/POST/PATCH/DELETE {server_root}/vault/{vault}/api/...`. The unscoped
/// `/api/...` surface was removed in vault 0.4.x — there is no fallback.
/// All mutations (tags, links) flow through `PATCH .../notes/:id`.
/// Search is absorbed into `GET .../notes?search=...`.
/// Stats come from `GET .../vault?include_stats=true`.
///
/// `server_root` is kept separately from the api base so the cross-vault,
/// unauthenticated `GET /health` liveness probe hits the server root rather
/// than the vault-scoped path.
///
/// The `api_key` AND the connection target (`server_root` / `base_url`) are wrapped
/// in `RwLock` so they can be updated at runtime — both when the user changes the
/// key in Settings (`set_api_key`) and when the active vault is switched in the
/// multi-vault registry (`set_vault`) — without restarting the app. Every request
/// reads the current values through the lock.
struct VaultConn {
    /// e.g. `http://localhost:1940` — used for the root `/health` probe.
    server_root: String,
    /// e.g. `http://localhost:1940/vault/default/api` — the REST base.
    base_url: String,
}

pub struct ParachuteClient {
    conn: RwLock<VaultConn>,
    api_key: RwLock<Option<String>>,
    client: Client,
}

impl ParachuteClient {
    pub fn new(base_url: &str, vault: &str, api_key: Option<String>) -> Self {
        let (server_root, api_url) = Self::compute_urls(base_url, vault);
        Self {
            conn: RwLock::new(VaultConn { server_root, base_url: api_url }),
            api_key: RwLock::new(api_key),
            client: Client::new(),
        }
    }

    /// Derive `(server_root, base_url)` from a configured URL + vault name.
    /// Normalizes to the bare server root, tolerating a configured URL that still
    /// carries a legacy `/api` suffix or a trailing slash.
    fn compute_urls(base_url: &str, vault: &str) -> (String, String) {
        let root = base_url.trim_end_matches('/');
        let root = root.strip_suffix("/api").unwrap_or(root);
        let server_root = root.to_string();
        let api_url = format!("{}/vault/{}/api", server_root, vault);
        (server_root, api_url)
    }

    /// Current vault-scoped REST base, read through the lock.
    fn base_url(&self) -> String {
        self.conn.read().map(|c| c.base_url.clone()).unwrap_or_default()
    }

    /// Current server root (for the `/health` probe), read through the lock.
    fn server_root(&self) -> String {
        self.conn.read().map(|c| c.server_root.clone()).unwrap_or_default()
    }

    /// Update the API key at runtime (called when user changes config).
    pub fn set_api_key(&self, key: Option<String>) {
        if let Ok(mut guard) = self.api_key.write() {
            *guard = key;
        }
    }

    /// Repoint the live client at a different vault with NO app restart. Recomputes
    /// `server_root`/`base_url` from `url` + `vault` and swaps in `token`. Used by
    /// the multi-vault switcher (`vault_set_active`) and by Settings edits.
    pub fn set_vault(&self, url: &str, vault: &str, token: Option<String>) {
        let (server_root, api_url) = Self::compute_urls(url, vault);
        if let Ok(mut c) = self.conn.write() {
            c.server_root = server_root;
            c.base_url = api_url;
        }
        if let Ok(mut g) = self.api_key.write() {
            *g = token;
        }
    }

    fn authed(&self, req: RequestBuilder) -> RequestBuilder {
        let key = self.api_key.read().ok().and_then(|g| g.clone());
        if let Some(key) = key {
            req.header("Authorization", format!("Bearer {}", key))
        } else {
            log::warn!("ParachuteClient: making request WITHOUT api_key");
            req
        }
    }

    pub async fn health(&self) -> Result<serde_json::Value, PrismError> {
        // /health is a cross-vault, unauthenticated liveness probe at the
        // server root — never under the vault-scoped /vault/{name}/api path.
        let url = format!("{}/health", self.server_root());
        let resp = self.client.get(&url).send().await?.json().await?;
        Ok(resp)
    }

    /// List or query notes. v2: `GET /api/notes` with query params.
    ///
    /// Defaults to `sort=desc` so the newest notes are always returned first —
    /// without this, parachute defaults to ascending and any cap on `limit`
    /// silently hides the most recent content as the vault grows.
    pub async fn list_notes(&self, params: &ListNotesParams) -> Result<Vec<Note>, PrismError> {
        let mut qp: Vec<(&str, String)> = vec![("sort", "desc".into())];
        if params.include_content {
            qp.push(("include_content", "true".into()));
        }
        if let Some(ref tag) = params.tag {
            qp.push(("tag", tag.clone()));
        }
        if let Some(ref path) = params.path {
            qp.push(("path", path.clone()));
        }
        self.list_rows("list_notes", qp, params.limit.unwrap_or(50000), params.offset.unwrap_or(0)).await
    }

    /// `GET /notes`, always the whole answer. The Rust twin of `fetchWholeList` in
    /// `packages/core/src/lib/parachute/list-all.ts`, which explains the paging.
    ///
    /// Vault 0.9 returns at most 1,000 notes per list, answers 200 and only says so in a header;
    /// 0.7.x has no such maximum. The request goes out as asked; only a list the vault really cut
    /// is read in cursor pages and put back in the order asked for (`sort` in `qp`, by creation
    /// time). A page that fails fails the call: a short list is never returned.
    async fn list_rows<T: serde::de::DeserializeOwned>(
        &self,
        what: &str,
        qp: Vec<(&str, String)>,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<T>, PrismError> {
        let url = format!("{}/notes", self.base_url());
        let mut first = qp.clone();
        first.push(("limit", limit.to_string()));
        // 0.9 refuses any `offset` beside a limit over its maximum, 0 included.
        if offset > 0 {
            first.push(("offset", offset.to_string()));
        }
        let resp = self.authed(self.client.get(&url)).query(&first).send().await?;
        let status = resp.status();
        let lowered = lowered_limit(resp.headers());
        let text = resp.text().await?;
        let large = limit > VAULT_LIST_MAX;
        if !status.is_success() {
            let refused = large && offset > 0 && status.as_u16() == 400
                && serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|b| b["field"] == "limit");
            if !refused {
                log::error!("{} {} — body: {} — api_key_present: {}", what, status, text, self.api_key.read().ok().map(|g| g.is_some()).unwrap_or(false));
                return Err(PrismError::Parachute(format!("{} failed: {}", what, status)));
            }
        } else {
            let rows: Vec<T> = serde_json::from_str(&text)
                .map_err(|e| PrismError::Parachute(format!("JSON parse error: {} (response size: {} bytes)", e, text.len())))?;
            // It says it lowered the limit on every request over its maximum, also when nothing is missing.
            if !lowered.is_some_and(|max| rows.len() as u64 >= max) {
                return Ok(rows);
            }
        }

        let desc = qp.iter().any(|(k, v)| *k == "sort" && v == "desc");
        let mut base: Vec<(&str, String)> = qp.into_iter().filter(|(k, _)| *k != "sort").collect();
        base.push(("limit", VAULT_LIST_MAX.to_string()));
        let mut rows: std::collections::HashMap<String, serde_json::Value> = std::collections::HashMap::new();
        let mut cursor = String::new();
        let mut ended = false;
        for _ in 0..MAX_LIST_PAGES {
            let mut q = base.clone();
            q.push(("cursor", cursor.clone()));
            let resp = self.authed(self.client.get(&url)).query(&q).send().await?;
            if !resp.status().is_success() {
                return Err(PrismError::Parachute(format!("{} failed on a page: {}", what, resp.status())));
            }
            let page: serde_json::Value = resp.json().await?;
            match read_list_page(&page, &cursor, &mut rows)? {
                Some(next) => cursor = next,
                None => { ended = true; break; }
            }
        }
        if !ended {
            return Err(PrismError::Parachute(format!("{}: too many pages", what)));
        }
        rows_in_order(rows, desc)?
            .into_iter()
            .skip(offset as usize)
            .take(limit as usize)
            .map(|v| serde_json::from_value(v).map_err(|e| PrismError::Parachute(format!("JSON parse error: {}", e))))
            .collect()
    }

    /// Fetch EVERY note carrying a tag.
    ///
    /// The meeting↔transcript linker and the calendar-event dedup lookup must see
    /// all candidates: a fixed `limit` silently drops notes once a tag grows past
    /// it (the `meeting` tag already exceeds 500, `email` exceeds 1000), and the
    /// list is server-sorted `desc`, so a capped fetch keeps only the newest and
    /// can never link an older meeting. Metadata is included; content is not.
    pub async fn list_all_by_tag(&self, tag: &str) -> Result<Vec<Note>, PrismError> {
        const ALL: u32 = 1_000_000;
        self.list_notes(&ListNotesParams {
            tag: Some(tag.to_string()),
            limit: Some(ALL),
            include_content: false,
            ..Default::default()
        }).await
    }

    /// Lean variant of `list_notes` for tree/index views. Same endpoint, but
    /// deserializes into `NoteTreeEntry` (id/path/tags/metadata only) so the
    /// Rust→JS payload skips content/timestamps/preview/byteSize. Used by
    /// ProjectTree, which renders ~13k+ entries on app start.
    pub async fn list_tree(&self) -> Result<Vec<NoteTreeEntry>, PrismError> {
        self.list_rows("list_tree", vec![("sort", "desc".into())], 50_000, 0).await
    }

    /// Get a single note by ID or path. v2: `GET /api/notes/:id`.
    pub async fn get_note(&self, id: &str) -> Result<Note, PrismError> {
        let resp = self.authed(self.client.get(format!("{}/notes/{}", self.base_url(), id)))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_note failed: {}", resp.status())));
        }
        Ok(resp.json().await?)
    }

    pub async fn create_note(&self, params: &CreateNoteParams) -> Result<Note, PrismError> {
        // Refuse empty pathless creates. A note with no content AND no path is
        // never legitimate — it shows up as an "Unsorted" empty entry in the
        // tree and fattens list_tree responses with garbage. We had a leak
        // (parachute-vault#213) where ~7k of these accumulated overnight from
        // a buggy MCP caller; this guard makes Prism unable to contribute.
        let has_content = !params.content.trim().is_empty();
        let has_path = params.path.as_deref().map(|p| !p.trim().is_empty()).unwrap_or(false);
        if !has_content && !has_path {
            return Err(PrismError::Parachute(
                "create_note refused: empty content and missing path".into()
            ));
        }
        log::debug!(
            "create_note: path={:?} content_len={} tags={:?}",
            params.path,
            params.content.len(),
            params.tags,
        );
        let resp = self.authed(self.client.post(format!("{}/notes", self.base_url())).json(params))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("create_note failed: {}", resp.status())));
        }
        Ok(resp.json().await?)
    }

    pub async fn update_note(&self, id: &str, params: &UpdateNoteParams) -> Result<Note, PrismError> {
        // Mandatory optimistic-concurrency guard (vault 0.4.0+): a PATCH that
        // touches content/metadata/path/tags/links must carry `if_updated_at`
        // or `force:true`, else 428. The editor path passes `if_updated_at`
        // (real lost-update protection on the contended note). Any caller that
        // supplies neither — background sync, which is the sole writer of its
        // own notes — gets `force:true` injected here so it never 428s.
        let mut body = serde_json::to_value(params)
            .map_err(|e| PrismError::Parachute(format!("update_note serialize error: {}", e)))?;
        if params.if_updated_at.is_none() && params.force.is_none() {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("force".into(), serde_json::Value::Bool(true));
            }
        }
        replace_object_fields(&mut body);
        let resp = self.authed(self.client.patch(format!("{}/notes/{}", self.base_url(), id)).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            // 428 = missing if_updated_at/force; 409 = stale if_updated_at.
            log::error!("update_note {} {} — body: {}", id, status, body);
            return Err(PrismError::Parachute(format!("update_note failed: {} — {}", status, body)));
        }
        Ok(resp.json().await?)
    }

    pub async fn delete_note(&self, id: &str) -> Result<(), PrismError> {
        let resp = self.authed(self.client.delete(format!("{}/notes/{}", self.base_url(), id)))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("delete_note failed: {}", resp.status())));
        }
        Ok(())
    }

    // ---- version history (vault ≥ 0.7.9) ----------------------------------
    // Rows pass through as raw JSON; the TS client normalizes them. Errors carry
    // a stable marker the TS side maps to typed errors: `history_unavailable`
    // (a 0.6.x vault 404s /versions even for a note that exists) and
    // `history_conflict` (409/428 — the note changed since it was reviewed).

    async fn history_response(resp: reqwest::Response, what: &str) -> Result<serde_json::Value, PrismError> {
        let status = resp.status();
        if status.is_success() {
            return Ok(resp.json().await?);
        }
        let body = resp.text().await.unwrap_or_default();
        if status.as_u16() == 404 && what == "list" {
            return Err(PrismError::Parachute("history_unavailable".into()));
        }
        if status.as_u16() == 409 || status.as_u16() == 428 {
            return Err(PrismError::Parachute(format!("history_conflict: {}", body)));
        }
        Err(PrismError::Parachute(format!("note history {} failed: {} — {}", what, status, body)))
    }

    pub async fn list_note_versions(&self, id: &str, limit: u32, offset: u32) -> Result<serde_json::Value, PrismError> {
        let resp = self
            .authed(self.client.get(format!("{}/notes/{}/versions", self.base_url(), id)))
            .query(&[("limit", limit.to_string()), ("offset", offset.to_string())])
            .send()
            .await?;
        Self::history_response(resp, "list").await
    }

    pub async fn get_note_version(&self, id: &str, version_ix: u32) -> Result<serde_json::Value, PrismError> {
        let resp = self
            .authed(self.client.get(format!("{}/notes/{}/versions/{}", self.base_url(), id, version_ix)))
            .send()
            .await?;
        Self::history_response(resp, "get").await
    }

    /// The vault refuses a restore without the reviewed `if_updated_at` (even with `force`).
    pub async fn restore_note_version(&self, id: &str, version_ix: u32, if_updated_at: &str) -> Result<Note, PrismError> {
        let body = serde_json::json!({ "version_ix": version_ix, "if_updated_at": if_updated_at });
        let resp = self
            .authed(self.client.post(format!("{}/notes/{}/restore", self.base_url(), id)).json(&body))
            .send()
            .await?;
        let value = Self::history_response(resp, "restore").await?;
        serde_json::from_value(value).map_err(|e| PrismError::Parachute(format!("restore response: {}", e)))
    }

    /// Search notes. v2: absorbed into `GET /api/notes?search=...`.
    pub async fn search(&self, query: &str, tags: &[String], limit: u32) -> Result<Vec<Note>, PrismError> {
        let url = format!("{}/notes", self.base_url());
        let mut qp: Vec<(&str, String)> = vec![
            ("search", query.into()),
            ("limit", limit.to_string()),
            ("include_content", "true".into()),
        ];
        for tag in tags {
            qp.push(("tag", tag.clone()));
        }
        let resp = self.authed(self.client.get(&url)).query(&qp).send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("search failed: {}", resp.status())));
        }
        Ok(resp.json().await?)
    }

    /// List all tags. `GET /api/tags`, plus `GET /api/types` on Parachute 0.9, which lists
    /// only plain tags at `/tags` (every name with fields is a type). Vault 0.7.x: unchanged.
    pub async fn get_tags(&self) -> Result<Vec<TagCount>, PrismError> {
        let base = self.base_url();
        let resp = self.authed(self.client.get(format!("{}/tags", base)))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_tags failed: {}", resp.status())));
        }
        let tags: Vec<serde_json::Value> = resp.json().await?;
        let key = self.api_key.read().ok().and_then(|g| g.clone());
        let types = if vault_has_types(&self.client, &base, key.as_deref()).await {
            let resp = self.authed(self.client.get(format!("{}/types", base))).send().await?;
            if !resp.status().is_success() {
                return Err(PrismError::Parachute(format!("get_tags (types) failed: {}", resp.status())));
            }
            resp.json().await?
        } else {
            Vec::new()
        };
        serde_json::from_value(serde_json::Value::Array(merge_tag_rows(tags, types)))
            .map_err(|e| PrismError::Parachute(format!("get_tags response: {}", e)))
    }

    /// Add tags to a note. `PATCH .../notes/:id` with `tags.add`.
    /// `force: true` — tag set-ops are sole-writer/idempotent and carry no
    /// contended `updatedAt`; without it the mandatory concurrency check 428s.
    pub async fn add_tags(&self, id: &str, tags: &[String]) -> Result<(), PrismError> {
        let body = serde_json::json!({ "tags": { "add": tags }, "force": true });
        let resp = self.authed(self.client.patch(format!("{}/notes/{}", self.base_url(), id)).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("add_tags failed: {}", resp.status())));
        }
        Ok(())
    }

    /// Remove tags from a note. `PATCH .../notes/:id` with `tags.remove`.
    pub async fn remove_tags(&self, id: &str, tags: &[String]) -> Result<(), PrismError> {
        let body = serde_json::json!({ "tags": { "remove": tags }, "force": true });
        let resp = self.authed(self.client.patch(format!("{}/notes/{}", self.base_url(), id)).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("remove_tags failed: {}", resp.status())));
        }
        Ok(())
    }

    /// Get links for a note. v2: `GET /api/notes/:id?include_links=true`.
    /// The response includes inbound and outbound links on the note object.
    pub async fn get_links(&self, params: &GetLinksParams) -> Result<Vec<Link>, PrismError> {
        let note_id = params.note_id.as_ref()
            .ok_or_else(|| PrismError::Parachute("get_links requires note_id".into()))?;
        let url = format!("{}/notes/{}", self.base_url(), note_id);
        let resp = self.authed(self.client.get(&url))
            .query(&[("include_links", "true")])
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_links failed: {}", resp.status())));
        }
        // Parse response and extract links array
        let note: serde_json::Value = resp.json().await?;
        let links_json = note.get("links").cloned().unwrap_or(serde_json::json!([]));
        let links: Vec<Link> = if links_json.is_object() {
            // Vault 0.9: grouped, and cut to a few per group. Read them all, in slices.
            let id = note.get("id").and_then(|v| v.as_str()).unwrap_or(note_id).to_string();
            let mut all = self.link_slices(&id, "out", 0).await?;
            all.extend(self.link_slices(&id, "in", 0).await?);
            dedupe_links(all)
        } else {
            serde_json::from_value(links_json)
                .map_err(|e| PrismError::Parachute(format!("links parse error: {}", e)))?
        };
        // Filter by relationship if requested
        let filtered = if let Some(ref rel) = params.relationship {
            links.into_iter().filter(|l| l.relationship == *rel).collect()
        } else {
            links
        };
        Ok(filtered)
    }

    /// Every link of a note one way, from a 0.9 vault: `include_links` as a slice
    /// (`{items, next_offset?}`), page by page. The Rust twin of `restOf` in
    /// `packages/core/src/lib/parachute/vault-links.ts`; a cut list is an error.
    async fn link_slices(&self, note_id: &str, direction: &str, from: u64) -> Result<Vec<Link>, PrismError> {
        let url = format!("{}/notes/{}", self.base_url(), note_id);
        let mut out = Vec::new();
        let mut offset: u64 = from;
        loop {
            let slice = serde_json::json!({ "direction": direction, "limit": 100, "offset": offset }).to_string();
            let resp = self.authed(self.client.get(&url))
                .query(&[("include_content", "false"), ("include_metadata", "false"), ("include_links", slice.as_str())])
                .send().await?;
            if !resp.status().is_success() {
                return Err(PrismError::Parachute(format!("get_links failed: {}", resp.status())));
            }
            let note: serde_json::Value = resp.json().await?;
            match read_link_slice(note_id, direction, offset, &note["links"], &mut out)? {
                Some(next) => offset = next,
                None => return Ok(out),
            }
        }
    }

    /// Create a link. v2: `PATCH /api/notes/:source_id` with `links.add`.
    pub async fn create_link(&self, params: &CreateLinkParams) -> Result<Link, PrismError> {
        let body = serde_json::json!({
            "links": {
                "add": [{
                    "target": params.target_id,
                    "relationship": params.relationship,
                }]
            },
            "force": true
        });
        let resp = self.authed(self.client.patch(format!("{}/notes/{}", self.base_url(), params.source_id)).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            let err = resp.text().await.unwrap_or_default();
            return Err(PrismError::Parachute(format!("create_link failed: {}", err)));
        }
        // Response is the updated note; synthesize a Link for return shape compatibility.
        Ok(Link {
            source_id: params.source_id.clone(),
            target_id: params.target_id.clone(),
            relationship: params.relationship.clone(),
            metadata: params.metadata.clone(),
            created_at: None,
        })
    }

    /// Delete a link. v2: `PATCH /api/notes/:source_id` with `links.remove`.
    pub async fn delete_link(&self, params: &DeleteLinkParams) -> Result<(), PrismError> {
        let body = serde_json::json!({
            "links": {
                "remove": [{
                    "target": params.target_id,
                    "relationship": params.relationship,
                }]
            },
            "force": true
        });
        let resp = self.authed(self.client.patch(format!("{}/notes/{}", self.base_url(), params.source_id)).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("delete_link failed: {}", resp.status())));
        }
        Ok(())
    }

    /// Get the full graph. v2: `GET /api/notes?format=graph&include_links=true`.
    /// Response shape: `{ nodes: [...], edges: [...] }`.
    ///
    /// Semantic note: the API only honors a neighborhood scope via the
    /// bracket-style `near[note_id]` / `near[depth]` params (depth default 2,
    /// capped at 5). Without `center_id`, the response is the full graph.
    pub async fn get_graph(&self, params: &GetGraphParams) -> Result<Graph, PrismError> {
        let url = format!("{}/notes", self.base_url());
        let mut qp: Vec<(&str, String)> = vec![
            ("format", "graph".into()),
            ("include_links", "true".into()),
            ("limit", GRAPH_LIMIT.to_string()),
        ];
        if let Some(ref center_id) = params.center_id {
            qp.push(("near[note_id]", center_id.clone()));
            if let Some(depth) = params.depth {
                qp.push(("near[depth]", depth.to_string()));
            }
        }
        // If the caller passed `depth` without `center_id`, it's silently
        // dropped — a depth bound is only meaningful with a neighborhood anchor.
        let resp = self.authed(self.client.get(&url)).query(&qp).send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_graph failed: {}", resp.status())));
        }
        let lowered = lowered_limit(resp.headers());
        let graph: Graph = resp.json().await?;
        if !lowered.is_some_and(|max| graph.nodes.len() as u64 >= max) {
            return Ok(graph);
        }
        // Vault 0.9 cut it. A neighbourhood has no pages; the full graph is built from the note list.
        if params.center_id.is_some() {
            return Err(PrismError::Parachute("get_graph: the vault returned only part of the neighbourhood".into()));
        }
        let slice = serde_json::json!({ "direction": "out", "limit": 100 }).to_string();
        let notes: Vec<serde_json::Value> = self.list_rows("get_graph", vec![
            ("include_content", "false".into()),
            ("include_metadata", "false".into()),
            ("include_links", slice),
        ], GRAPH_LIMIT, 0).await?;
        let mut links = Vec::new();
        for n in &notes {
            let id = n["id"].as_str().unwrap_or_default();
            if let Some(next) = read_link_slice(id, "out", 0, &n["links"], &mut links)? {
                links.extend(self.link_slices(id, "out", next).await?);
            }
        }
        let nodes: Vec<GraphNode> = notes.into_iter()
            .map(|n| serde_json::from_value(n).map_err(|e| PrismError::Parachute(format!("JSON parse error: {}", e))))
            .collect::<Result<_, _>>()?;
        let ids: std::collections::HashSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
        let edges = dedupe_links(links).into_iter()
            .filter(|l| ids.contains(l.target_id.as_str()))
            .map(|l| GraphEdge { source: l.source_id, target: l.target_id, relationship: l.relationship })
            .collect();
        Ok(Graph { nodes, edges })
    }

    /// Get vault stats. v2: `GET /api/vault?include_stats=true`.
    pub async fn get_stats(&self) -> Result<VaultStats, PrismError> {
        let url = format!("{}/vault", self.base_url());
        let resp = self.authed(self.client.get(&url))
            .query(&[("include_stats", "true")])
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_stats failed: {}", resp.status())));
        }
        let full: serde_json::Value = resp.json().await?;
        let stats_obj = full.get("stats").cloned().unwrap_or(serde_json::json!({}));
        let stats: VaultStats = serde_json::from_value(stats_obj)
            .map_err(|e| PrismError::Parachute(format!("stats parse error: {}", e)))?;
        Ok(stats)
    }

    /// Get vault info including description. v2: `GET /api/vault`.
    pub async fn get_vault_info(&self) -> Result<VaultInfo, PrismError> {
        let url = format!("{}/vault", self.base_url());
        let resp = self.authed(self.client.get(&url))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("get_vault_info failed: {}", resp.status())));
        }
        Ok(resp.json().await?)
    }

    /// Update vault description. v2: `PATCH /api/vault`.
    pub async fn update_vault_description(&self, description: &str) -> Result<VaultInfo, PrismError> {
        let url = format!("{}/vault", self.base_url());
        let body = serde_json::json!({ "description": description });
        let resp = self.authed(self.client.patch(&url).json(&body))
            .send().await?;
        if !resp.status().is_success() {
            return Err(PrismError::Parachute(format!("update_vault_description failed: {}", resp.status())));
        }
        Ok(resp.json().await?)
    }
}

// ── Parachute 0.9 compatibility: lists over its maximum ──────────────────────

/// What vault 0.9 returns at most per list, and so the page size.
const VAULT_LIST_MAX: u32 = 1000;
/// A runaway guard: two million notes.
const MAX_LIST_PAGES: u32 = 2000;
/// Nodes in the full graph.
const GRAPH_LIMIT: u32 = 10_000;

/// The vault's own maximum, when it says it lowered this request's `limit`; else None.
/// The header is percent-encoded JSON: `[{"code":"limit_clamped","requested":N,"limit":1000}]`.
fn lowered_limit(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers.get("x-parachute-warnings")?.to_str().ok()?;
    if !raw.contains("limit_clamped") {
        return None;
    }
    let text = urlencoding::decode(raw).map(|t| t.into_owned()).unwrap_or_else(|_| raw.to_string());
    let limit = serde_json::from_str::<serde_json::Value>(&text).ok().and_then(|w| {
        w.as_array()?.iter().find(|x| x["code"] == "limit_clamped")?["limit"].as_u64()
    });
    Some(limit.unwrap_or(VAULT_LIST_MAX as u64))
}

/// Add one cursor page to `rows` (a note seen before changed meanwhile: its later copy counts).
/// Returns the next cursor, or None at the end, which only an empty page is.
fn read_list_page(
    page: &serde_json::Value,
    cursor: &str,
    rows: &mut std::collections::HashMap<String, serde_json::Value>,
) -> Result<Option<String>, PrismError> {
    let bad = || PrismError::Parachute("the vault gave an unexpected answer to a page read".into());
    let notes = page["notes"].as_array().ok_or_else(bad)?;
    if notes.is_empty() {
        return Ok(None);
    }
    for n in notes {
        rows.insert(n["id"].as_str().ok_or_else(bad)?.to_string(), n.clone());
    }
    match page["next_cursor"].as_str() {
        Some(next) if next != cursor => Ok(Some(next.to_string())),
        _ => Err(PrismError::Parachute("the vault's paging did not advance".into())),
    }
}

/// The server's order: creation time, then id.
fn rows_in_order(
    rows: std::collections::HashMap<String, serde_json::Value>,
    desc: bool,
) -> Result<Vec<serde_json::Value>, PrismError> {
    let mut keyed = rows.into_iter()
        .map(|(id, v)| match v["createdAt"].as_str().map(str::to_string) {
            Some(at) => Ok(((at, id), v)),
            None => Err(PrismError::Parachute("a listed note has no creation time; cannot order the list".into())),
        })
        .collect::<Result<Vec<_>, _>>()?;
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    if desc {
        keyed.reverse();
    }
    Ok(keyed.into_iter().map(|(_, v)| v).collect())
}

// ── Parachute 0.9 compatibility: tags vs types ───────────────────────────────
//
// Links (vault 0.9): see `packages/core/src/lib/parachute/vault-links.ts`.

/// Append one 0.9 slice's links to `out`. Returns the next offset, or None at the end.
/// A link out of the vault (`href`, no id) is skipped: 0.7.x never listed those.
fn read_link_slice(
    note_id: &str,
    direction: &str,
    offset: u64,
    slice: &serde_json::Value,
    out: &mut Vec<Link>,
) -> Result<Option<u64>, PrismError> {
    let items = slice["items"].as_array()
        .ok_or_else(|| PrismError::Parachute("get_links: unexpected answer from the vault".into()))?;
    for item in items {
        let (Some(other), Some(rel)) = (item["id"].as_str(), item["relationship"].as_str()) else { continue };
        let (source, target) = if direction == "out" { (note_id, other) } else { (other, note_id) };
        out.push(Link {
            source_id: source.to_string(),
            target_id: target.to_string(),
            relationship: rel.to_string(),
            metadata: item.get("metadata").cloned(),
            created_at: None,
        });
    }
    match slice["next_offset"].as_u64() {
        Some(next) if next > offset => Ok(Some(next)),
        Some(_) => Err(PrismError::Parachute("get_links: the vault's paging did not advance".into())),
        None if slice["more"].as_bool() == Some(true) =>
            Err(PrismError::Parachute("get_links: the vault did not list every link".into())),
        None => Ok(None),
    }
}

/// One entry per (source, target, relationship): 0.9 lists a self-link both ways.
fn dedupe_links(links: Vec<Link>) -> Vec<Link> {
    let mut seen = std::collections::HashSet::new();
    links.into_iter()
        .filter(|l| seen.insert((l.source_id.clone(), l.target_id.clone(), l.relationship.clone())))
        .collect()
}

// The Rust twin of `packages/core/src/lib/parachute/vault-types.ts`. Parachute 0.9
// (schema 34) keeps every name with fields, parents or relationships under
// `/api/types`; `/api/tags` lists plain tags only, and a schema PUT to
// `/api/tags/<name>` answers 422 `use_types_endpoint`. Vault 0.7.x has no
// `/api/types` (404). One probe decides which world a vault is in; the answer is
// cached per API base for a few minutes so an upgrade under a running app is seen.

const TYPES_TTL: std::time::Duration = std::time::Duration::from_secs(5 * 60);

fn types_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, (bool, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (bool, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// What a `GET <api>/types` answer says: `Some(true)` a 200 with a JSON list (0.9),
/// `Some(false)` a 404 (0.7.x), `None` anything else (decide nothing, remember nothing).
pub(crate) fn types_answer(status: u16, body: Option<&serde_json::Value>) -> Option<bool> {
    match status {
        404 => Some(false),
        200 => body.map(|b| b.is_array()).filter(|is| *is),
        _ => None,
    }
}

/// Does the vault at `api_base` (`<root>/vault/<name>/api`) have Parachute 0.9's
/// `/types`? False on 0.7.x, and (uncached) when the probe gets no clear answer.
pub async fn vault_has_types(client: &Client, api_base: &str, token: Option<&str>) -> bool {
    let key = api_base.trim_end_matches('/').to_string();
    if let Ok(cache) = types_cache().lock() {
        if let Some((value, at)) = cache.get(&key) {
            if at.elapsed() < TYPES_TTL {
                return *value;
            }
        }
    }
    let mut req = client.get(format!("{key}/types"));
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {t}"));
    }
    let answer = match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body = if status == 200 { resp.json::<serde_json::Value>().await.ok() } else { None };
            types_answer(status, body.as_ref())
        }
        Err(_) => None,
    };
    if let Some(value) = answer {
        if let Ok(mut cache) = types_cache().lock() {
            cache.insert(key, (value, std::time::Instant::now()));
        }
    }
    answer.unwrap_or(false)
}

/// Forget cached probe answers (tests).
#[cfg(test)]
pub(crate) fn forget_vault_types() {
    if let Ok(mut cache) = types_cache().lock() {
        cache.clear();
    }
}

/// The path (under `<api>`) a tag's schema is written to: `/types/<name>` on 0.9, `/tags/<name>` before.
pub fn schema_path(has_types: bool, tag: &str) -> String {
    format!("/{}/{}", if has_types { "types" } else { "tags" }, urlencoding::encode(tag))
}

fn row_name(row: &serde_json::Value) -> String {
    row.get("name")
        .or_else(|| row.get("tag"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// One list from `/tags` rows and `/types` rows: a type row replaces a tag row of the
/// same name in place (it carries the fields); other types follow in their own order.
pub fn merge_tag_rows(tags: Vec<serde_json::Value>, types: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    if types.is_empty() {
        return tags;
    }
    let mut type_rows: Vec<(String, Option<serde_json::Value>)> =
        types.into_iter().map(|t| (row_name(&t), Some(t))).filter(|(n, _)| !n.is_empty()).collect();
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for t in tags {
        let name = row_name(&t);
        if !seen.insert(name.clone()) {
            continue;
        }
        match type_rows.iter_mut().find(|(n, _)| *n == name).and_then(|(_, row)| row.take()) {
            Some(row) => out.push(row),
            None => out.push(t),
        }
    }
    for (name, row) in type_rows {
        if let Some(row) = row {
            if seen.insert(name) {
                out.push(row);
            }
        }
    }
    out
}

#[cfg(test)]
mod types_compat_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn probe_answers() {
        assert_eq!(types_answer(404, None), Some(false));
        assert_eq!(types_answer(200, Some(&json!([{"name": "person", "count": 3}]))), Some(true));
        assert_eq!(types_answer(200, Some(&json!([]))), Some(true));
        assert_eq!(types_answer(200, Some(&json!({"error": "x"}))), None);
        assert_eq!(types_answer(200, None), None);
        assert_eq!(types_answer(401, None), None);
        assert_eq!(types_answer(500, None), None);
    }

    #[test]
    fn merge_keeps_079_lists_unchanged() {
        let tags = vec![json!({"name": "a", "count": 1}), json!({"name": "b", "count": 2})];
        assert_eq!(merge_tag_rows(tags.clone(), vec![]), tags);
    }

    #[test]
    fn merge_adds_types_and_prefers_the_type_row() {
        let tags = vec![json!({"name": "misc", "count": 1}), json!({"name": "person", "count": 9})];
        let types = vec![
            json!({"name": "person", "count": 4, "fields": {"email": {"type": "string"}}}),
            json!({"name": "task", "count": 2}),
        ];
        let out = merge_tag_rows(tags, types);
        let names: Vec<String> = out.iter().map(row_name).collect();
        assert_eq!(names, vec!["misc", "person", "task"]);
        assert_eq!(out[1]["count"], 4);
        assert!(out[1]["fields"].is_object());
    }

    #[test]
    fn schema_paths() {
        assert_eq!(schema_path(false, "a b"), "/tags/a%20b");
        assert_eq!(schema_path(true, "person"), "/types/person");
    }
}

/// Prism's own settings objects, always written whole (TS twin: `WHOLE_OBJECT_FIELDS` in
/// vault-links.ts, which says why a field such as a person's `channels` must not be here).
const WHOLE_OBJECT_FIELDS: [&str; 3] = ["prism_database", "prism_board", "prism_template_props"];

/// Vault 0.7.x replaced an object field whole; 0.9 merges objects at every depth, so what was
/// taken out of a settings object would silently stay. `replace_fields` asks 0.9 for the old
/// meaning; 0.7.x ignores it.
fn replace_object_fields(body: &mut serde_json::Value) {
    let fields: Vec<serde_json::Value> = WHOLE_OBJECT_FIELDS
        .iter()
        .filter(|k| body.get("metadata").and_then(|m| m.get(**k)).is_some_and(|v| v.is_object()))
        .map(|k| (*k).into())
        .collect();
    if let (false, Some(obj)) = (fields.is_empty(), body.as_object_mut()) {
        obj.insert("replace_fields".into(), fields.into());
    }
}

#[cfg(test)]
mod link_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_objects_are_replaced_whole_and_nothing_else() {
        let mut body = json!({ "metadata": { "prism_board": { "x": 1 }, "prism_database": null, "channels": { "matrix": "m" } }, "force": true });
        replace_object_fields(&mut body);
        assert_eq!(body["replace_fields"], json!(["prism_board"]));
        let mut plain = json!({ "content": "x" });
        replace_object_fields(&mut plain);
        assert_eq!(plain, json!({ "content": "x" }));
    }

    #[test]
    fn slices_become_flat_links_and_self_links_count_once() {
        let mut out = Vec::new();
        let next = read_link_slice("n", "out", 0, &json!({ "direction": "out", "next_offset": 100, "items": [
            { "id": "p", "path": "x", "relationship": "attended-by", "via": "direct" },
            { "id": "n", "relationship": "self", "via": "direct" },
            { "href": "https://example.test", "relationship": "wikilink", "via": "body" },
        ] }), &mut out).unwrap();
        assert_eq!(next, Some(100));
        assert_eq!(read_link_slice("n", "in", 0, &json!({ "items": [
            { "id": "n", "relationship": "self" }, { "id": "q", "relationship": "wikilink" },
        ] }), &mut out).unwrap(), None);
        let flat: Vec<_> = dedupe_links(out).into_iter().map(|l| (l.source_id, l.target_id, l.relationship)).collect();
        let t = |a: &str, b: &str, r: &str| (a.to_string(), b.to_string(), r.to_string());
        assert_eq!(flat, vec![t("n", "p", "attended-by"), t("n", "n", "self"), t("q", "n", "wikilink")]);
    }

    #[test]
    fn a_cut_or_stuck_slice_is_an_error() {
        let mut out = Vec::new();
        assert!(read_link_slice("n", "out", 0, &json!({ "items": [], "more": true }), &mut out).is_err());
        assert!(read_link_slice("n", "out", 100, &json!({ "items": [], "next_offset": 100 }), &mut out).is_err());
        assert!(read_link_slice("n", "out", 0, &json!([]), &mut out).is_err());
    }
}

#[cfg(test)]
mod list_tests {
    use super::*;
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};

    /// A vault with `n` notes. `cap`: 0.9's maximum. Creation order is the reverse of change order.
    /// `fail_page`: that cursor page (from 1) answers 500. `twice`: the first note of page 1 comes
    /// round again, changed, on the last page.
    struct Fake { n: usize, cap: Option<usize>, fail_page: usize, twice: bool }

    fn serve(f: Fake) -> (ParachuteClient, Arc<Mutex<Vec<String>>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut buf = vec![0u8; 16384];
                let got = stream.read(&mut buf).unwrap();
                let head = String::from_utf8_lossy(&buf[..got]).to_string();
                let target = head.split(' ').nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push(target.clone());
                let u = reqwest::Url::parse(&format!("http://x{}", target)).unwrap();
                let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
                let (status, warn, body) = answer(&f, &q);
                let text = body.to_string();
                let warn = if warn { format!("X-Parachute-Warnings: {}\r\n", urlencoding::encode(r#"[{"code":"limit_clamped","limit":1000}]"#)) } else { String::new() };
                let _ = write!(stream, "HTTP/1.1 {} X\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}", status, warn, text.len(), text);
            }
        });
        (ParachuteClient::new(&base, "default", Some("t".into())), seen)
    }

    fn note(i: usize, n: usize) -> Value {
        json!({ "id": format!("n{:05}", i), "path": format!("p/{}", i), "createdAt": format!("2026-01-01T00:00:{:05}Z", n - i), "tags": [],
                "links": { "direction": "out", "items": [{ "id": format!("n{:05}", (i + 1) % n), "relationship": "r" }] } })
    }

    fn answer(f: &Fake, q: &std::collections::HashMap<String, String>) -> (u16, bool, Value) {
        let limit: usize = q["limit"].parse().unwrap();
        let over = f.cap.is_some_and(|c| limit > c);
        let take = f.cap.map_or(limit, |c| limit.min(c));
        if let Some(cursor) = q.get("cursor") {
            assert!(!q.contains_key("sort") && !q.contains_key("offset") && !over);
            let from: usize = cursor.parse().unwrap_or(0);
            if f.fail_page > 0 && from / take + 1 == f.fail_page { return (500, false, json!({})); }
            let mut rows: Vec<Value> = (from..f.n.min(from + take)).map(|i| note(i, f.n)).collect();
            if f.twice && !rows.is_empty() && from + take >= f.n {
                let mut again = note(0, f.n);
                again["path"] = json!("p/changed");
                rows.push(again);
            }
            let next = from + rows.len();
            return (200, false, json!({ "notes": rows, "next_cursor": next.to_string() }));
        }
        if over && q.contains_key("offset") {
            return (400, false, json!({ "code": "INVALID_QUERY", "field": "limit" }));
        }
        let offset: usize = q.get("offset").map_or(0, |o| o.parse().unwrap());
        let mut rows: Vec<Value> = (0..f.n).rev().map(|i| note(i, f.n)).collect(); // oldest first
        if q.get("sort").map(String::as_str) == Some("desc") { rows.reverse(); }
        let rows: Vec<Value> = rows.into_iter().skip(offset).take(take).collect();
        if q.get("format").map(String::as_str) == Some("graph") {
            return (200, over, json!({ "nodes": rows, "edges": [] }));
        }
        (200, over, json!(rows))
    }

    fn fake(n: usize, cap: Option<usize>) -> Fake { Fake { n, cap, fail_page: 0, twice: false } }
    fn all() -> ListNotesParams { ListNotesParams::default() }
    fn ids(notes: &[Note]) -> Vec<&str> { notes.iter().map(|n| n.id.as_str()).collect() }

    #[tokio::test]
    async fn a_capped_vault_gives_the_same_list_as_an_uncapped_one() {
        for n in [999, 1000, 2000, 2500] {
            let (old, old_seen) = serve(fake(n, None));
            let (new, _) = serve(fake(n, Some(1000)));
            let want = old.list_notes(&all()).await.unwrap();
            assert_eq!(want.len(), n);
            assert_eq!(ids(&new.list_notes(&all()).await.unwrap()), ids(&want));
            assert_eq!(new.list_tree().await.unwrap().len(), n);
            assert_eq!(new.list_all_by_tag("t").await.unwrap().len(), n);
            assert_eq!(old_seen.lock().unwrap().len(), 1, "an uncapped vault is asked once");
            let part = ListNotesParams { limit: Some(1500), offset: Some(700), ..Default::default() };
            assert_eq!(ids(&new.list_notes(&part).await.unwrap()), ids(&old.list_notes(&part).await.unwrap()));
        }
    }

    #[tokio::test]
    async fn one_request_when_nothing_is_missing() {
        let (c, seen) = serve(fake(2500, Some(1000)));
        assert_eq!(c.list_notes(&ListNotesParams { limit: Some(1000), offset: Some(20), ..Default::default() }).await.unwrap().len(), 1000);
        assert_eq!(seen.lock().unwrap().len(), 1);
        let (c, seen) = serve(fake(40, Some(1000)));
        assert_eq!(c.list_notes(&all()).await.unwrap().len(), 40);
        assert_eq!(seen.lock().unwrap().len(), 1, "the limit was lowered, but the list is whole");
    }

    #[tokio::test]
    async fn a_failed_page_fails_the_call() {
        for page in 1..=3 {
            let (c, _) = serve(Fake { n: 2500, cap: Some(1000), fail_page: page, twice: false });
            assert!(c.list_notes(&all()).await.is_err(), "page {}", page);
        }
    }

    #[tokio::test]
    async fn a_note_changed_during_the_walk_is_listed_once_as_it_is_now() {
        let (c, _) = serve(Fake { n: 2500, cap: Some(1000), fail_page: 0, twice: true });
        let notes = c.list_notes(&all()).await.unwrap();
        assert_eq!(notes.len(), 2500);
        assert_eq!(notes.iter().filter(|n| n.id == "n00000").map(|n| n.path.as_deref()).collect::<Vec<_>>(), [Some("p/changed")]);
    }

    #[tokio::test]
    async fn the_graph_is_built_from_pages_when_cut() {
        let (c, _) = serve(fake(2500, Some(1000)));
        let g = c.get_graph(&GetGraphParams { center_id: None, depth: None }).await.unwrap();
        assert_eq!((g.nodes.len(), g.edges.len()), (2500, 2500));
        assert!(c.get_graph(&GetGraphParams { center_id: Some("n00000".into()), depth: None }).await.is_err());
    }

    #[test]
    fn paging_that_does_not_advance_is_an_error() {
        let mut rows = Default::default();
        assert!(read_list_page(&json!({ "notes": [{ "id": "a" }], "next_cursor": "x" }), "x", &mut rows).is_err());
        assert!(read_list_page(&json!({ "notes": [{ "id": "a" }], "next_cursor": null }), "", &mut rows).is_err());
        assert!(read_list_page(&json!([]), "", &mut rows).is_err());
        assert_eq!(read_list_page(&json!({ "notes": [], "next_cursor": "x" }), "x", &mut rows).unwrap(), None);
    }
}
