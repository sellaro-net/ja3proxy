//! What one request has proven about its own connection, and its connect timeout.
//!
//! Pooled clients serve many requests, so neither fact can live in the client. The connector
//! and the resolver run inside the future of the request that needs a connection; a task-local
//! carries that request's [`Attempt`] to them.

use crate::{
    error::{ErrorCode, ProxyReason, TransportError, from_wreq},
    models::Delivery,
};
use parking_lot::Mutex;
use std::{
    future::Future,
    pin::{Pin, pin},
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tower::{BoxError, Layer, Service};
use wreq::RequestBuilder;

tokio::task_local! {
    static ATTEMPT: Arc<Attempt>;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Connection {
    /// No connector is running for this request: it may be using a pooled connection.
    Unobserved,
    Pending,
    Failed,
    Established,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lookup {
    Waiting,
    Running,
    Done,
}

struct Progress {
    connection: Connection,
    target_lookup: Lookup,
    proxy_lookup: Lookup,
}

pub(super) struct Attempt {
    connect_timeout: Duration,
    /// The request leaves through a proxy whose host differs from the target's.
    proxied: bool,
    /// A TLS handshake with the target follows once the proxy opened the tunnel.
    target_tls: bool,
    progress: Mutex<Progress>,
}

impl Attempt {
    pub(super) fn new(connect_timeout: Duration, proxied: bool, target_tls: bool) -> Self {
        Self {
            connect_timeout,
            proxied,
            target_tls,
            progress: Mutex::new(Progress {
                connection: Connection::Unobserved,
                target_lookup: Lookup::Waiting,
                proxy_lookup: Lookup::Waiting,
            }),
        }
    }

    /// The attempt on whose behalf the current connector or resolver runs.
    pub(super) fn current() -> Option<Arc<Self>> {
        ATTEMPT.try_with(Arc::clone).ok()
    }

    pub(super) fn lookup_started(&self, proxy: bool) {
        self.set_lookup(proxy, Lookup::Running);
    }

    pub(super) fn lookup_finished(&self, proxy: bool) {
        self.set_lookup(proxy, Lookup::Done);
    }

    fn set_lookup(&self, proxy: bool, lookup: Lookup) {
        let mut progress = self.progress.lock();
        if proxy {
            progress.proxy_lookup = lookup;
        } else {
            progress.target_lookup = lookup;
        }
    }

    /// The request is handed to a connection only after its own connector finished or lost
    /// against a pooled connection. While the connector runs, or once it failed, nothing left.
    fn nothing_sent(&self) -> bool {
        matches!(
            self.progress.lock().connection,
            Connection::Pending | Connection::Failed
        )
    }

    /// Name the proxy only if nothing else can be pending. The backend does not report when a
    /// tunnel is open, so with both names resolved an HTTPS target may be the slow party.
    fn timeout_error(&self) -> TransportError {
        let progress = self.progress.lock();
        let target_handshake_possible = self.target_tls
            && progress.target_lookup == Lookup::Done
            && progress.proxy_lookup == Lookup::Done;
        if self.proxied && progress.target_lookup != Lookup::Running && !target_handshake_possible {
            TransportError::from_proxy(ProxyReason::TimedOut)
        } else {
            TransportError::from_code(ErrorCode::Timeout)
        }
    }
}

/// Records the outcome of one connector run, including being dropped unfinished.
struct ConnectorRun {
    attempt: Arc<Attempt>,
    outcome: Connection,
}

impl ConnectorRun {
    fn start(attempt: Arc<Attempt>) -> Self {
        attempt.progress.lock().connection = Connection::Pending;
        Self {
            attempt,
            // A connector dropped mid-way lost against a pooled connection.
            outcome: Connection::Unobserved,
        }
    }

    fn finish(mut self, outcome: Connection) {
        self.outcome = outcome;
    }
}

impl Drop for ConnectorRun {
    fn drop(&mut self) {
        self.attempt.progress.lock().connection = self.outcome;
    }
}

/// Connector layer covering DNS, TCP, proxy negotiation and TLS handshakes.
#[derive(Clone)]
pub(super) struct ConnectLayer;

impl<S> Layer<S> for ConnectLayer {
    type Service = ConnectService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        ConnectService { inner }
    }
}

#[derive(Clone)]
pub(super) struct ConnectService<S> {
    inner: S,
}

impl<S, R> Service<R> for ConnectService<S>
where
    S: Service<R, Error = BoxError>,
    S::Future: Send + 'static,
    S::Response: 'static,
{
    type Response = S::Response;
    type Error = BoxError;
    type Future = Pin<Box<dyn Future<Output = Result<S::Response, BoxError>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), BoxError>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: R) -> Self::Future {
        let connecting = self.inner.call(request);
        let Some(attempt) = Attempt::current() else {
            return Box::pin(connecting);
        };
        let run = ConnectorRun::start(attempt.clone());
        Box::pin(async move {
            let result = tokio::time::timeout(attempt.connect_timeout, connecting)
                .await
                .unwrap_or_else(|_| Err(attempt.timeout_error().into()));
            run.finish(if result.is_ok() {
                Connection::Established
            } else {
                Connection::Failed
            });
            result
        })
    }
}

/// Drive a request to its response headers and keep `report` at what is proven right now.
///
/// The report changes only while the request is polled. Dropping it (cancellation, deadline)
/// therefore leaves the state of the last poll: exactly what was handed over until then.
pub(super) async fn send(
    builder: RequestBuilder,
    attempt: Attempt,
    mut report: impl FnMut(Delivery),
) -> Result<wreq::Response, TransportError> {
    let attempt = Arc::new(attempt);
    let mut sending = pin!(ATTEMPT.scope(attempt.clone(), builder.send()));
    std::future::poll_fn(|cx| {
        // A status read during this poll must not see an outdated "not started".
        report(Delivery::PossiblySent);
        let poll = sending.as_mut().poll(cx);
        if attempt.nothing_sent() {
            report(Delivery::NotStarted);
        }
        poll
    })
    .await
    .map_err(|error| from_wreq(&error))
}
