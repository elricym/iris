// Credentials stay inside the backend. The web document receives only AuthInfo.
// OAuth uses fresh loopback ports, state, PKCE, and pinned HTTPS service domains.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    os::unix::fs::{MetadataExt, PermissionsExt},
    thread,
};
use url::Url;

const GOOGLE_TOKEN: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE: &str = "https://oauth2.googleapis.com/revoke";
pub const MCP: &str = "https://mcp.notion.com/mcp";
pub fn backend() -> Result<&'static str> {
    // Unit tests never access the login keychain, even on an opted-in Mac.
    if cfg!(test) {
        return Ok("file");
    }
    match env::var("IRIS_CREDENTIAL_STORE").as_deref() {
        Ok("keychain") => Ok("keychain"),
        Err(_) | Ok("file" | "") => Ok("file"),
        _ => bail!("Unknown credential store"),
    }
}
fn secret_path(app: &App, id: &str) -> Result<PathBuf> {
    ensure!(
        matches!(id, "notion" | "gdrive" | "client"),
        "Unknown credential"
    );
    let dir = app.config.join("credentials");
    for part in dir.ancestors() {
        ensure!(
            !part.is_symlink() && !part.join(".git").exists(),
            "Credential directory must be private and outside Git"
        );
    }
    fs::create_dir_all(&dir)?;
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() },
        "Unsafe credentials directory"
    );
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    let file = dir.join(format!("{id}.json"));
    if let Ok(meta) = file.symlink_metadata() {
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.mode() & 0o077 == 0,
            "Credential file is not private"
        );
    }
    Ok(file)
}
pub fn read(app: &App, key: &str) -> Json {
    if backend()? == "keychain" {
        #[cfg(target_os = "macos")]
        {
            use security_framework::passwords::get_generic_password;
            return match get_generic_password("com.iris.nsh.rust", key) {
                Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
                Err(e) if e.code() == -25300 => Ok(Value::Null),
                Err(e) => Err(e.into()),
            };
        }
        #[cfg(not(target_os = "macos"))]
        bail!("Keychain unavailable")
    }
    if !app.config.join("credentials").exists() {
        return Ok(Value::Null);
    }
    let path = secret_path(app, key)?;
    if !path.exists() {
        return Ok(Value::Null);
    }
    ensure!(
        path.metadata()?.len() <= 1 << 20,
        "Invalid credential length"
    );
    read_json(&path)
}
pub fn save(app: &App, key: &str, v: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(v)?;
    ensure!(bytes.len() <= 1 << 20, "Credential length limit exceeded");
    if backend()? == "keychain" {
        #[cfg(target_os = "macos")]
        {
            use security_framework::passwords::{delete_generic_password, set_generic_password};
            if v.is_null() {
                if let Err(e) = delete_generic_password("com.iris.nsh.rust", key)
                    && e.code() != -25300
                {
                    return Err(e.into());
                }
            } else {
                set_generic_password("com.iris.nsh.rust", key, &bytes)?;
            }
            return Ok(());
        }
        #[cfg(not(target_os = "macos"))]
        bail!("Keychain unavailable")
    }
    let dst = secret_path(app, key)?;
    if v.is_null() {
        if dst.exists() {
            fs::remove_file(dst)?;
        }
    } else {
        atomic(&dst, &bytes)?;
    }
    Ok(())
}
pub fn client(app: &App) -> Json {
    let saved = read(app, "client")?;
    if saved.is_object() {
        return Ok(saved);
    }
    let id = env::var("IRIS_GDRIVE_CLIENT_ID").unwrap_or_default();
    let secret = env::var("IRIS_GDRIVE_CLIENT_SECRET").unwrap_or_default();
    if !id.is_empty() && !secret.is_empty() {
        return Ok(json!({"id":id,"secret":secret,"source":"env"}));
    }
    if let (Some(id), Some(secret)) = (
        option_env!("IRIS_GDRIVE_CLIENT_ID"),
        option_env!("IRIS_GDRIVE_CLIENT_SECRET"),
    ) && !id.is_empty()
        && !secret.is_empty()
    {
        return Ok(json!({"id":id,"secret":secret,"source":"builtin"}));
    }
    Ok(Value::Null)
}
pub fn client_settings(app: &App, op: Method, a: &[Value]) -> Json {
    if op == Method::ConfigureGDriveOAuthClient {
        let raw = string(&a[0]).trim();
        let data: Value = if raw.is_empty() {
            json!({"client_id":a[1],"client_secret":a[2]})
        } else {
            serde_json::from_str(raw).map_err(|_| anyhow::anyhow!("Invalid credentials.json"))?
        };
        ensure!(data["web"].is_null(), "Choose a Desktop OAuth client");
        let v = if data["installed"].is_object() {
            &data["installed"]
        } else {
            &data
        };
        let id = v["client_id"]
            .as_str()
            .or(v["clientId"].as_str())
            .unwrap_or("")
            .trim();
        let secret = v["client_secret"]
            .as_str()
            .or(v["clientSecret"].as_str())
            .unwrap_or("")
            .trim();
        ensure!(
            id.ends_with(".apps.googleusercontent.com") && !secret.is_empty(),
            "Invalid Google Desktop client"
        );
        save(
            app,
            "client",
            &json!({"id":id,"secret":secret,"source":"custom"}),
        )?;
    } else if op == Method::ClearGDriveOAuthClient {
        save(app, "client", &Value::Null)?
    }
    let v = client(app)?;
    let hint = string(&v["id"]).chars().take(7).collect::<String>();
    Ok(
        json!({"configured":v.is_object(),"source":string(&v["source"]),"clientIdHint":if hint.is_empty(){hint}else{format!("{hint}…")}}),
    )
}
fn approved(raw: &str, google: bool) -> Result<Url> {
    let u = Url::parse(raw)?;
    let host = u.host_str().unwrap_or_default();
    let permitted = if google {
        matches!(host, "oauth2.googleapis.com" | "accounts.google.com")
    } else {
        matches!(
            host,
            "mcp.notion.com" | "www.notion.so" | "api.notion.com" | "notion.so" | "www.notion.com"
        )
    };
    ensure!(
        u.scheme() == "https"
            && permitted
            && u.port().is_none()
            && u.username().is_empty()
            && u.password().is_none()
            && u.fragment().is_none(),
        "Unexpected authorization endpoint"
    );
    Ok(u)
}
fn fetch(request: reqwest::blocking::RequestBuilder) -> Json {
    let response = request.send().map_err(|e| e.without_url())?;
    ensure!(
        response.status().is_success(),
        "Authorization HTTP {}",
        response.status()
    );
    Ok(serde_json::from_slice(&body(response, 1 << 20)?)?)
}
fn metadata(http: &Client) -> Json {
    let mut issuer = "https://mcp.notion.com".to_owned();
    for suffix in ["/mcp", ""] {
        if let Ok(doc) = fetch(http.get(format!(
            "https://mcp.notion.com/.well-known/oauth-protected-resource{suffix}"
        ))) {
            ensure!(
                matches!(
                    string(&doc["resource"]).trim_end_matches('/'),
                    MCP | "https://mcp.notion.com"
                ),
                "Resource mismatch"
            );
            issuer = string(&doc["authorization_servers"][0])
                .trim_end_matches('/')
                .to_string();
            break;
        }
    }
    let base = approved(&issuer, false)?;
    let mut meta = fetch(http.get(format!(
        "{}/.well-known/oauth-authorization-server{}",
        base.origin().ascii_serialization(),
        base.path().trim_end_matches('/')
    )))?;
    ensure!(
        string(&meta["issuer"]).trim_end_matches('/') == issuer,
        "MCP issuer mismatch"
    );
    for field in [
        "authorization_endpoint",
        "registration_endpoint",
        "token_endpoint",
    ] {
        approved(string(&meta[field]), false)?;
    }
    if meta["code_challenge_methods_supported"].is_array() {
        ensure!(
            list(&meta["code_challenge_methods_supported"])
                .iter()
                .any(|m| m == "S256"),
            "PKCE S256 required"
        );
    }
    meta["resource"] = json!(MCP);
    Ok(meta)
}
fn nonce() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}
fn callback(
    listener: TcpListener,
    state: &str,
    issuer: &str,
    cancel: &Cancel,
) -> Result<(String, Vec<String>)> {
    listener.set_nonblocking(true)?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(180) {
        check(cancel)?;
        let (mut socket, peer) = match listener.accept() {
            Ok(v) => v,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(60));
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        if !peer.ip().is_loopback() {
            continue;
        }
        socket.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut first = String::new();
        if BufReader::new((&socket).take(16384))
            .read_line(&mut first)
            .is_err()
        {
            continue;
        }
        let Some(raw) = first
            .strip_prefix("GET ")
            .and_then(|s| s.split_whitespace().next())
        else {
            continue;
        };
        let Ok(url) = Url::parse(&format!("http://{}{}", listener.local_addr()?, raw)) else {
            continue;
        };
        let fields: HashMap<_, _> = url.query_pairs().collect();
        if url.path() != "/callback" || fields.get("state").is_none_or(|v| v != state) {
            let _ = socket.write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nInvalid callback",
            );
            continue;
        }
        let _=socket.write_all(b"HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nReturn to Iris to see the result.");
        ensure!(!fields.contains_key("error"), "Authorization canceled");
        if let Some(iss) = fields.get("iss")
            && !issuer.is_empty()
        {
            ensure!(
                iss.trim_end_matches('/') == issuer.trim_end_matches('/'),
                "Wrong issuer"
            )
        }
        let code = fields
            .get("code")
            .filter(|c| !c.is_empty())
            .context("No authorization code")?
            .to_string();
        let ids = fields
            .get("picked_file_ids")
            .into_iter()
            .flat_map(|s| s.split(','))
            .filter_map(|s| normalize("gdrive", s).ok())
            .collect();
        return Ok((code, ids));
    }
    bail!("Authorization timed out")
}
fn apply_token(grant: &mut Value, reply: &Value) -> Result<()> {
    ensure!(
        !string(&reply["access_token"]).is_empty(),
        "No access token returned"
    );
    for k in ["access_token", "refresh_token", "scope"] {
        if !string(&reply[k]).is_empty() {
            grant[k] = reply[k].clone()
        }
    }
    grant["expires"] =
        json!(chrono::Utc::now().timestamp() + reply["expires_in"].as_i64().unwrap_or(3600));
    Ok(())
}
pub fn authorize(
    app: &App,
    provider: &str,
    mode: &str,
    secret: &str,
    cancel: &Cancel,
) -> Result<(Value, Vec<String>)> {
    let http = client_http()?;
    let google = provider == "gdrive";
    let mut grant = json!({"method":mode,"scopeKey":nonce()});
    let mut ids = vec![];
    if !google && mode == "rest-token" {
        let token = secret.trim();
        ensure!(
            token.starts_with("ntn_") || token.starts_with("secret_"),
            "Invalid Notion token"
        );
        grant["access_token"] = json!(token);
    } else {
        ensure!(
            matches!(
                (google, mode),
                (true, "google-picker" | "google-oauth") | (false, "mcp-oauth")
            ),
            "Invalid sign-in mode"
        );
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let redirect = format!("http://{}/callback", listener.local_addr()?);
        let mut url = if google {
            let client = client(app)?;
            ensure!(
                !string(&client["id"]).is_empty(),
                "Configure a Google Desktop OAuth client first"
            );
            grant["client_id"] = client["id"].clone();
            grant["client_secret"] = client["secret"].clone();
            grant["token_uri"] = json!(GOOGLE_TOKEN);
            grant["revoke_uri"] = json!(GOOGLE_REVOKE);
            let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")?;
            let picker = mode == "google-picker";
            url.query_pairs_mut()
                .append_pair(
                    "scope",
                    if picker {
                        "https://www.googleapis.com/auth/drive.file"
                    } else {
                        "https://www.googleapis.com/auth/drive.readonly"
                    },
                )
                .append_pair("access_type", "offline")
                .append_pair("prompt", "consent");
            if picker {
                url.query_pairs_mut()
                    .append_pair("trigger_onepick", "true")
                    .append_pair("allow_multiple", "true");
            }
            url
        } else {
            let meta = metadata(&http)?;
            let registration=fetch(http.post(string(&meta["registration_endpoint"])).json(&json!({
              "client_name":"Iris","redirect_uris":[redirect],"grant_types":["authorization_code","refresh_token"],
              "response_types":["code"],"token_endpoint_auth_method":"none"
            })))?;
            grant["client_id"] = registration["client_id"].clone();
            grant["token_uri"] = meta["token_endpoint"].clone();
            grant["revoke_uri"] = meta["revocation_endpoint"].clone();
            grant["issuer"] = meta["issuer"].clone();
            let mut url = approved(string(&meta["authorization_endpoint"]), false)?;
            url.query_pairs_mut().append_pair("resource", MCP);
            url
        };
        let state = nonce();
        let verifier = nonce();
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let cid = string(&grant["client_id"]);
        ensure!(!cid.is_empty(), "Missing OAuth client ID");
        url.query_pairs_mut()
            .append_pair("client_id", cid)
            .append_pair("redirect_uri", &redirect)
            .append_pair("response_type", "code")
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        check(cancel)?;
        crate::document::external(url.as_str())?;
        let (code, picked) = callback(listener, &state, string(&grant["issuer"]), cancel)?;
        ids = picked;
        let mut fields = vec![
            ("grant_type", "authorization_code"),
            ("client_id", cid),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("code_verifier", &verifier),
        ];
        if google {
            fields.push(("client_secret", string(&grant["client_secret"])))
        } else {
            fields.push(("resource", MCP))
        }
        let reply = fetch(
            http.post(approved(string(&grant["token_uri"]), google)?)
                .form(&fields),
        )?;
        apply_token(&mut grant, &reply)?;
    }
    let mut client = Remote::new(provider, &grant, cancel)?;
    if google {
        let info = client.google(
            "about",
            &[("fields", "user(displayName,emailAddress,permissionId)")],
        )?;
        let user = &info["user"];
        grant["account"] = user["permissionId"].clone();
        grant["accountLabel"] = user["emailAddress"].clone();
        grant["workspaceName"] = user["displayName"].clone();
    } else if mode == "rest-token" {
        let me = client.notion("users/me", None)?;
        grant["workspaceName"] = me["bot"]["workspace_name"].clone();
        grant["account"] = me["id"].clone();
    } else {
        let tools = client.mcp("tools/list", json!({}))?;
        for tool in ["notion-fetch", "notion-search"] {
            ensure!(
                list(&tools["tools"]).iter().any(|v| v["name"] == tool),
                "Required Notion tool unavailable"
            )
        }
        grant["workspaceName"] = json!("Notion");
    }
    check(cancel)?;
    Ok((grant, ids))
}
pub fn refresh(provider: &str, grant: &mut Value) -> Result<()> {
    let google = provider == "gdrive";
    let mut fields = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", string(&grant["refresh_token"])),
        ("client_id", string(&grant["client_id"])),
    ];
    ensure!(!fields[1].1.is_empty(), "Sign in again");
    if google {
        fields.push(("client_secret", string(&grant["client_secret"])))
    } else {
        fields.push(("resource", MCP))
    }
    let reply = fetch(
        client_http()?
            .post(approved(string(&grant["token_uri"]), google)?)
            .form(&fields),
    )?;
    apply_token(grant, &reply)
}
pub fn revoke(provider: &str, grant: &Value) -> Result<bool> {
    let google = provider == "gdrive";
    let uri = string(&grant["revoke_uri"]);
    if uri.is_empty() {
        return Ok(false);
    }
    let token = grant["refresh_token"]
        .as_str()
        .unwrap_or(string(&grant["access_token"]));
    let mut fields = vec![("token", token)];
    if !google {
        fields.push(("client_id", string(&grant["client_id"])));
    }
    Ok(client_http()?
        .post(approved(uri, google)?)
        .form(&fields)
        .send()
        .map_err(|e| e.without_url())?
        .status()
        .is_success())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn oauth_endpoints_reject_unexpected_origins() {
        for url in [
            "http://mcp.notion.com",
            "https://mcp.notion.com.invalid",
            "https://x@mcp.notion.com",
            "https://mcp.notion.com:444",
            "https://127.0.0.1",
        ] {
            assert!(approved(url, false).is_err());
        }
        assert!(approved(GOOGLE_TOKEN, true).is_ok());
        assert!(approved(MCP, true).is_err());
    }
    #[test]
    fn callback_rejects_bad_state_before_returning_selected_ids() -> Result<()> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let addr = listener.local_addr()?;
        let request = thread::spawn(move || {
            for state in ["wrong", "right"] {
                let mut conn = std::net::TcpStream::connect(addr).unwrap();
                write!(conn,"GET /callback?code=temporary&state={state}&picked_file_ids=AbCDef_1234%2Cabcde123456 HTTP/1.0\r\n\r\n").unwrap();
                let mut buf = [0; 100];
                let n = conn.read(&mut buf).unwrap();
                assert!(buf[..n].starts_with(if state == "right" {
                    b"HTTP/1.1 200"
                } else {
                    b"HTTP/1.1 400"
                }));
            }
        });
        let (code, ids) = callback(listener, "right", "", &Cancel::default())?;
        request.join().unwrap();
        assert_eq!(code, "temporary");
        assert_eq!(ids, ["AbCDef_1234", "abcde123456"]);
        Ok(())
    }
}
