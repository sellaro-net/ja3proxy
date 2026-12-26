//! Loopback proofs for the delivery state, the proxy reason and the connect timeout.
use super::{tests::frames, *};
use crate::error::ProxyReason;
use std::net::SocketAddr;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    task::JoinHandle,
    time::timeout,
};

const PARTITION: &str = "delivery-tests";
const LONG: Duration = Duration::from_secs(5);

async fn listen() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    (listener, address)
}

/// A port nobody listens on.
async fn closed_port() -> SocketAddr {
    listen().await.1
}

async fn read_head(socket: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        assert!(bytes.len() < 16_384, "bounded fixture head");
        bytes.push(socket.read_u8().await.unwrap());
    }
    String::from_utf8(bytes).unwrap()
}

/// Accept one connection, run `script`, and hold the socket until the test ends.
fn serve<F>(listener: TcpListener, script: impl FnOnce(TcpStream) -> F + Send + 'static) -> Server
where
    F: Future<Output = TcpStream> + Send + 'static,
{
    Server(tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let _socket = script(socket).await;
        std::future::pending::<()>().await;
    }))
}
struct Server(JoinHandle<()>);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn metadata(url: &str, egress: Value) -> Value {
    json!({
        "requestId": uuid::Uuid::new_v4().to_string(), "partition": PARTITION,
        "url": url, "method": "GET", "headers": [], "hasBody": false,
        "connection": {"egress": egress, "identity": {"tlsProfile": "chrome_133", "emulateHeaders": false}},
        "timeoutMs": 5000, "maxResponseBytes": 1024, "attempt": 0
    })
}
fn direct(url: &str) -> Value {
    metadata(url, json!({"mode": "direct"}))
}
fn proxied(url: &str, proxy: &str) -> Value {
    metadata(url, json!({"mode": "proxy", "url": proxy}))
}

fn request(metadata: &Value) -> Request {
    let mut bytes = protocol::json_frame(1, metadata).unwrap().to_vec();
    bytes.extend_from_slice(&protocol::frame(3, &[]));
    Request::builder()
        .method("POST")
        .uri("/request")
        .header(header::CONTENT_TYPE, protocol::CONTENT_TYPE)
        .body(Body::from(bytes))
        .unwrap()
}

async fn exchange(state: &AppState, metadata: &Value) -> Vec<(u8, Vec<u8>)> {
    let response = request_handler(State(state.clone()), request(metadata))
        .await
        .unwrap();
    timeout(LONG * 2, frames(response)).await.unwrap()
}

async fn failure_with(state: &AppState, metadata: &Value) -> TransportError {
    let output = exchange(state, metadata).await;
    let (kind, payload) = output.last().unwrap();
    assert_eq!(*kind, 4, "expected a transport failure");
    serde_json::from_slice(payload).unwrap()
}

async fn failure(metadata: &Value) -> TransportError {
    failure_with(&AppState::new(Config::for_test()), metadata).await
}

#[track_caller]
fn assert_failure(
    error: &TransportError,
    code: ErrorCode,
    delivery: Delivery,
    reason: Option<ProxyReason>,
) {
    assert_eq!(error.code, code);
    assert_eq!(error.proxy_reason, reason);
    assert_eq!(error.diagnostics.as_ref().unwrap().delivery, delivery);
}

#[tokio::test]
async fn refused_connection_was_not_sent() {
    let error = failure(&direct(&format!("http://{}/", closed_port().await))).await;
    assert_failure(&error, ErrorCode::ConnectError, Delivery::NotStarted, None);
}

#[tokio::test]
async fn failed_target_handshake_was_not_sent() {
    let (listener, address) = listen().await;
    let _server = serve(listener, |mut socket| async {
        let mut hello = [0; 1];
        socket.read_exact(&mut hello).await.unwrap();
        socket.write_all(b"not a TLS record").await.unwrap();
        socket
    });
    let error = failure(&direct(&format!("https://{address}/"))).await;
    assert_failure(&error, ErrorCode::TlsError, Delivery::NotStarted, None);
}

#[tokio::test]
async fn connect_timeout_covers_an_unanswered_tcp_connection() {
    // A full accept queue drops further SYNs: the connection neither opens nor fails.
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = socket.listen(1).unwrap();
    let address = listener.local_addr().unwrap();
    let mut queued = Vec::new();
    while let Ok(socket) = timeout(Duration::from_millis(200), TcpStream::connect(address)).await {
        queued.push(socket.unwrap());
        assert!(queued.len() < 64, "the accept queue must fill up");
    }

    let mut metadata = direct(&format!("http://{address}/"));
    metadata["connectTimeoutMs"] = json!(150);
    let error = failure(&metadata).await;
    assert_failure(&error, ErrorCode::Timeout, Delivery::NotStarted, None);
    let elapsed = error.diagnostics.unwrap().total_ms;
    assert!((150..2_000).contains(&elapsed), "{elapsed}");
}

#[tokio::test]
async fn connect_timeout_covers_the_target_handshake() {
    let (listener, address) = listen().await;
    let _server = serve(listener, |socket| async { socket });
    let mut metadata = direct(&format!("https://{address}/"));
    metadata["connectTimeoutMs"] = json!(150);
    let error = failure(&metadata).await;
    assert_failure(&error, ErrorCode::Timeout, Delivery::NotStarted, None);
}

#[tokio::test]
async fn total_deadline_and_cancellation_while_connecting_were_not_sent() {
    let (listener, address) = listen().await;
    let _server = serve(listener, |socket| async { socket });
    let mut metadata = direct(&format!("https://{address}/"));
    metadata["timeoutMs"] = json!(150);
    // The total budget wins although the connect timeout is longer.
    metadata["connectTimeoutMs"] = json!(4_000);
    let error = failure(&metadata).await;
    assert_failure(&error, ErrorCode::Timeout, Delivery::NotStarted, None);

    let (listener, address) = listen().await;
    let (accepted, connecting) = tokio::sync::oneshot::channel();
    let _server = serve(listener, |mut socket| async {
        let mut hello = [0; 1];
        socket.read_exact(&mut hello).await.unwrap();
        accepted.send(()).unwrap();
        socket
    });
    let state = AppState::new(Config::for_test());
    let metadata = direct(&format!("https://{address}/"));
    let response = request_handler(State(state.clone()), request(&metadata))
        .await
        .unwrap();
    connecting.await.unwrap();
    let id = metadata["requestId"].as_str().unwrap();
    let record = state.registry.get(PRINCIPAL, PARTITION, id).unwrap();
    record.cancel.cancel();
    let output = timeout(LONG, frames(response)).await.unwrap();
    let error: TransportError = serde_json::from_slice(&output.last().unwrap().1).unwrap();
    assert_failure(&error, ErrorCode::Cancelled, Delivery::NotStarted, None);
}

#[tokio::test]
async fn failures_after_the_request_was_written_stay_possibly_sent() {
    let (listener, address) = listen().await;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_head(&mut socket).await;
    });
    let error = failure(&direct(&format!("http://{address}/"))).await;
    server.await.unwrap();
    assert_eq!(error.diagnostics.unwrap().delivery, Delivery::PossiblySent);

    let (listener, address) = listen().await;
    let _server = serve(listener, |mut socket| async {
        read_head(&mut socket).await;
        socket
    });
    let mut metadata = direct(&format!("http://{address}/"));
    metadata["timeoutMs"] = json!(300);
    let error = failure(&metadata).await;
    assert_failure(&error, ErrorCode::Timeout, Delivery::PossiblySent, None);
}

#[tokio::test]
async fn connect_timeout_does_not_limit_a_slow_response() {
    let (listener, address) = listen().await;
    let _server = serve(listener, |mut socket| async {
        read_head(&mut socket).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .await
            .unwrap();
        socket
    });
    let mut metadata = direct(&format!("http://{address}/"));
    metadata["connectTimeoutMs"] = json!(200);
    let output = exchange(&AppState::new(Config::for_test()), &metadata).await;
    assert_eq!(output.last().unwrap().0, 3);
}

#[test]
fn connect_timeout_is_positive_and_within_the_service_limit() {
    let config = Config::for_test();
    for (value, valid) in [
        (0, false),
        (1, true),
        (config.max_timeout_ms, true),
        (config.max_timeout_ms + 1, false),
    ] {
        let mut metadata = direct("https://example.com/");
        metadata["connectTimeoutMs"] = json!(value);
        let metadata: RequestMetadata = serde_json::from_value(metadata).unwrap();
        assert_eq!(
            validate_metadata(&metadata, &config).is_ok(),
            valid,
            "{value}"
        );
    }
}

async fn context(state: &AppState, egress: Value) -> String {
    let spec = serde_json::from_value(json!({
        "partition": PARTITION, "cookieMode": "external", "allowedOrigins": [],
        "connection": {"egress": egress, "identity": {"tlsProfile": "chrome_133", "emulateHeaders": false}}
    }))
    .unwrap();
    state
        .contexts
        .create(PRINCIPAL, spec)
        .await
        .unwrap()
        .context_id
}
fn in_context(url: &str, id: &str) -> Value {
    let mut metadata = direct(url);
    metadata["connection"] = Value::Null;
    metadata["contextId"] = json!(id);
    metadata
}

#[tokio::test]
async fn reused_connection_counts_as_possibly_sent() {
    let (listener, address) = listen().await;
    let _server = serve(listener, |mut socket| async {
        read_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .await
            .unwrap();
        // The second request arrives on the same socket and is never answered.
        read_head(&mut socket).await;
        socket
    });
    let state = AppState::new(Config::for_test());
    let id = context(&state, json!({"mode": "direct"})).await;
    let url = format!("http://{address}/");
    assert_eq!(
        exchange(&state, &in_context(&url, &id))
            .await
            .last()
            .unwrap()
            .0,
        3
    );
    let mut second = in_context(&url, &id);
    second["timeoutMs"] = json!(300);
    let error = failure_with(&state, &second).await;
    assert_failure(&error, ErrorCode::Timeout, Delivery::PossiblySent, None);
}

/// The connector of the second request is still running when the first one returns its socket.
/// The request leaves on that socket, so the unfinished connector proves nothing.
#[tokio::test]
async fn pooled_connection_overtaking_the_connector_counts_as_possibly_sent() {
    let (listener, proxy) = listen().await;
    let (written, second_written) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut pooled, _) = listener.accept().await.unwrap();
        read_head(&mut pooled).await;
        pooled
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await
            .unwrap();
        read_head(&mut pooled).await;
        pooled
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n")
            .await
            .unwrap();
        let (mut delayed, _) = listener.accept().await.unwrap();
        assert!(read_head(&mut delayed).await.starts_with("CONNECT "));
        pooled.write_all(b"ok").await.unwrap();
        assert!(read_head(&mut pooled).await.starts_with("GET /second "));
        written.send(()).unwrap();
        std::future::pending::<()>().await;
        drop((pooled, delayed));
    });
    let _server = Server(server);
    let mut config = Config::for_test();
    config.max_concurrent_per_partition = 2;
    let state = AppState::new(config);
    let id = context(
        &state,
        json!({"mode": "proxy", "url": format!("http://{proxy}")}),
    )
    .await;
    let first = request_handler(
        State(state.clone()),
        request(&in_context("http://127.0.0.2/first", &id)),
    )
    .await
    .unwrap();
    let second = in_context("http://127.0.0.2/second", &id);
    let response = request_handler(State(state.clone()), request(&second))
        .await
        .unwrap();
    let (first, _) = tokio::join!(frames(first), second_written);
    assert_eq!(first.last().unwrap().0, 3);
    let record = state
        .registry
        .get(PRINCIPAL, PARTITION, second["requestId"].as_str().unwrap())
        .unwrap();
    record.cancel.cancel();
    let output = timeout(LONG, frames(response)).await.unwrap();
    let error: TransportError = serde_json::from_slice(&output.last().unwrap().1).unwrap();
    assert_failure(&error, ErrorCode::Cancelled, Delivery::PossiblySent, None);
}

#[tokio::test]
async fn http_proxy_refusals_were_not_sent_and_reveal_nothing() {
    // The backend keeps the CONNECT status private: 407 and 403 are the same typed error.
    for status in ["407 Proxy Authentication Required", "403 Forbidden"] {
        let (listener, address) = listen().await;
        let _server = serve(listener, move |mut socket| async move {
            read_head(&mut socket).await;
            socket
                .write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").as_bytes())
                .await
                .unwrap();
            socket
        });
        let error = failure(&proxied(
            "https://127.0.0.2/?query=hidden",
            &format!("http://fixture-user:fixture-password@{address}"),
        ))
        .await;
        assert_failure(&error, ErrorCode::ProxyError, Delivery::NotStarted, None);
        let serialized = serde_json::to_string(&error).unwrap();
        for secret in ["fixture-user", "fixture-password", "127.0.0", "hidden"] {
            assert!(!serialized.contains(secret), "{serialized}");
        }
    }
}

#[tokio::test]
async fn unreachable_proxy_is_named() {
    for scheme in ["http", "socks4", "socks5"] {
        let proxy = format!("{scheme}://{}", closed_port().await);
        let error = failure(&proxied("https://127.0.0.2/", &proxy)).await;
        assert_failure(
            &error,
            ErrorCode::ProxyError,
            Delivery::NotStarted,
            Some(ProxyReason::Unreachable),
        );
    }
}

#[tokio::test]
async fn socks_replies_name_the_reason() {
    // (replies to greeting, credentials and connect; expected reason)
    let cases: [(&[&[u8]], Option<ProxyReason>); 5] = [
        (&[&[5, 0xff]], Some(ProxyReason::CredentialsRejected)),
        (&[&[5, 2], &[1, 1]], Some(ProxyReason::CredentialsRejected)),
        (
            &[&[5, 2], &[1, 0], &[5, 2, 0, 1, 0, 0, 0, 0, 0, 0]],
            Some(ProxyReason::TargetRefused),
        ),
        (
            &[&[5, 2], &[1, 0], &[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]],
            Some(ProxyReason::TargetRefused),
        ),
        // Not SOCKS at all: a proxy failure without a known reason.
        (&[&[9, 9]], None),
    ];
    for (replies, reason) in cases {
        let (listener, address) = listen().await;
        let _server = serve(listener, move |mut socket| async move {
            let mut buffer = [0; 512];
            for reply in replies {
                assert_ne!(socket.read(&mut buffer).await.unwrap(), 0);
                socket.write_all(reply).await.unwrap();
            }
            socket
        });
        let error = failure(&proxied(
            "https://127.0.0.2/",
            &format!("socks5://fixture-user:fixture-password@{address}"),
        ))
        .await;
        assert_failure(&error, ErrorCode::ProxyError, Delivery::NotStarted, reason);
    }
}

#[tokio::test]
async fn silent_proxy_times_out_by_name_only_when_the_target_cannot_be_the_cause() {
    for (target, code, reason) in [
        (
            "http://127.0.0.2/",
            ErrorCode::ProxyError,
            Some(ProxyReason::TimedOut),
        ),
        // The tunnel might be open and the target's TLS handshake pending.
        ("https://127.0.0.2/", ErrorCode::Timeout, None),
    ] {
        let (listener, address) = listen().await;
        let _server = serve(listener, |socket| async { socket });
        let mut metadata = proxied(target, &format!("http://{address}"));
        metadata["connectTimeoutMs"] = json!(150);
        let error = failure(&metadata).await;
        assert_failure(&error, code, Delivery::NotStarted, reason);
    }
}
