//! Локальный HTTP streaming proxy для native AAC/MP3 при Web Audio EQ.
//! Отдаёт поток с Access-Control-Allow-Origin: *, чтобы MediaElementSource не молчал.

use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

const MAX_UPSTREAM_URL_LEN: usize = 2048;

fn is_volna_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "volna.top" || h == "hls.volna.top" || h.ends_with(".volna.top")
}

fn upstream_request_headers(upstream: &Url) -> Vec<(&'static str, String)> {
    let mut headers = vec![(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            .to_string(),
    )];

    if upstream
        .host_str()
        .map(is_volna_host)
        .unwrap_or(false)
    {
        headers.push(("Origin", "https://volna.top".to_string()));
        headers.push(("Referer", "https://volna.top/".to_string()));
    }

    headers
}

fn cors_headers() -> &'static str {
    "Access-Control-Allow-Origin: *\r\n\
     Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
     Access-Control-Allow-Headers: Origin, Accept, X-Requested-With, Content-Type, Icy-MetaData, Range\r\n\
     Access-Control-Expose-Headers: Content-Type, Icy-MetaInt, Icy-Br, Icy-Name, Icy-Genre, Icy-Url\r\n"
}

fn parse_stream_url(request_line_path: &str) -> Result<String, String> {
    // path like /stream?u=https%3A%2F%2F...
    let path = request_line_path.split_whitespace().next().unwrap_or("");
    let Some(q) = path.find('?') else {
        return Err("Нет query".to_string());
    };
    let query = &path[q + 1..];
    for pair in query.split('&') {
        let mut it = pair.splitn(2, '=');
        let key = it.next().unwrap_or("");
        let val = it.next().unwrap_or("");
        if key == "u" {
            let decoded = urlencoding::decode(val)
                .map_err(|e| format!("decode: {}", e))?
                .into_owned();
            if decoded.len() > MAX_UPSTREAM_URL_LEN {
                return Err("URL слишком длинный".to_string());
            }
            if !(decoded.starts_with("https://") || decoded.starts_with("http://")) {
                return Err("Только http(s)".to_string());
            }
            return Ok(decoded);
        }
    }
    Err("Параметр u обязателен".to_string())
}

async fn write_simple_response(
    socket: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &str,
) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 {}\r\n\
         Content-Type: {}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         {}\
         \r\n",
        status,
        content_type,
        body.len(),
        cors_headers()
    );
    socket.write_all(header.as_bytes()).await?;
    socket.write_all(body.as_bytes()).await?;
    Ok(())
}

async fn handle_options(socket: &mut TcpStream) -> io::Result<()> {
    let header = format!(
        "HTTP/1.1 204 No Content\r\n\
         Connection: close\r\n\
         {}\
         \r\n",
        cors_headers()
    );
    socket.write_all(header.as_bytes()).await
}

async fn proxy_stream(socket: &mut TcpStream, upstream_url: &str) -> Result<(), String> {
    let parsed = Url::parse(upstream_url).map_err(|e| e.to_string())?;

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .pool_idle_timeout(None)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| e.to_string())?;

    let mut request = client.get(upstream_url);
    for (name, value) in upstream_request_headers(&parsed) {
        request = request.header(name, value);
    }

    let response = request.send().await.map_err(|e| e.to_string())?;
    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("audio/aac")
        .to_string();

    if !status.is_success() {
        let msg = format!("Upstream HTTP {}", status.as_u16());
        let _ = write_simple_response(socket, "502 Bad Gateway", "text/plain; charset=utf-8", &msg)
            .await;
        return Err(msg);
    }

    let header = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {}\r\n\
         Cache-Control: no-cache, no-store\r\n\
         Connection: close\r\n\
         {}\
         \r\n",
        content_type,
        cors_headers()
    );

    socket
        .write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    let mut response = response;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if chunk.is_empty() {
                    continue;
                }
                if socket.write_all(&chunk).await.is_err() {
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }

    let _ = socket.flush().await;
    Ok(())
}

async fn handle_connection(mut socket: TcpStream) {
    let mut buf = vec![0u8; 8192];
    let n = match socket.read(&mut buf).await {
        Ok(0) | Err(_) => return,
        Ok(n) => n,
    };

    let req = String::from_utf8_lossy(&buf[..n]);
    let first_line = req.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    if method == "OPTIONS" {
        let _ = handle_options(&mut socket).await;
        return;
    }

    if method != "GET" && method != "HEAD" {
        let _ = write_simple_response(
            &mut socket,
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            "Method Not Allowed",
        )
        .await;
        return;
    }

    if !path.starts_with("/stream") {
        let _ = write_simple_response(
            &mut socket,
            "404 Not Found",
            "text/plain; charset=utf-8",
            "Not Found",
        )
        .await;
        return;
    }

    let upstream = match parse_stream_url(path) {
        Ok(u) => u,
        Err(e) => {
            let _ = write_simple_response(
                &mut socket,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                &e,
            )
            .await;
            return;
        }
    };

    if method == "HEAD" {
        // Лёгкая проверка доступности без стрима тела
        let header = format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: audio/aac\r\n\
             Cache-Control: no-cache, no-store\r\n\
             Connection: close\r\n\
             {}\
             \r\n",
            cors_headers()
        );
        let _ = socket.write_all(header.as_bytes()).await;
        return;
    }

    if let Err(e) = proxy_stream(&mut socket, &upstream).await {
        eprintln!("media_proxy: {}", e);
    }
}

/// Запустить прокси на 127.0.0.1:0. Возвращает base URL вида http://127.0.0.1:PORT
pub async fn start_media_proxy() -> Result<String, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind media proxy: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {}", e))?
        .port();
    let base = format!("http://127.0.0.1:{}", port);

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((socket, _)) => {
                    tokio::spawn(async move {
                        handle_connection(socket).await;
                    });
                }
                Err(e) => {
                    eprintln!("media_proxy accept: {}", e);
                }
            }
        }
    });

    eprintln!("🔊 Media EQ proxy: {}", base);
    Ok(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn proxy_streams_volna_aac_headers() {
        let base = start_media_proxy().await.expect("start");
        let url = format!(
            "{}/stream?u={}",
            base,
            urlencoding::encode("https://air2.volna.top/vanya.aacp")
        );

        let client = reqwest::Client::new();
        let resp = client
            .get(&url)
            .header("Origin", "http://localhost:1420")
            .send()
            .await
            .expect("get");

        assert!(resp.status().is_success(), "status {}", resp.status());
        let acao = resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok());
        assert_eq!(acao, Some("*"));

        let mut resp = resp;
        let chunk = resp.chunk().await.expect("chunk").expect("some bytes");
        assert!(!chunk.is_empty(), "empty body");
    }
}
