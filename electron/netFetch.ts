/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import type { ClientRequestConstructorOptions, IncomingMessage, Net, Session } from 'electron';

/** Chromium's network errors, as the codes Node reports, which is what the engine's advice and retries look for. */
const ERROR_CODES: Record<string, string> = {
	ERR_CONNECTION_REFUSED: 'ECONNREFUSED',
	ERR_CONNECTION_RESET: 'ECONNRESET',
	ERR_CONNECTION_CLOSED: 'ECONNRESET',
	ERR_CONNECTION_ABORTED: 'ECONNRESET',
	ERR_EMPTY_RESPONSE: 'ECONNRESET',
	ERR_NETWORK_CHANGED: 'ECONNRESET',
	ERR_HTTP2_PROTOCOL_ERROR: 'ECONNRESET',
	ERR_CONNECTION_TIMED_OUT: 'ETIMEDOUT',
	ERR_TIMED_OUT: 'ETIMEDOUT',
	ERR_NAME_NOT_RESOLVED: 'ENOTFOUND',
	ERR_INTERNET_DISCONNECTED: 'ENETUNREACH',
	ERR_NETWORK_ACCESS_DENIED: 'EACCES',
	ERR_ADDRESS_UNREACHABLE: 'EHOSTUNREACH',
	ERR_CERT_AUTHORITY_INVALID: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	ERR_CERT_DATE_INVALID: 'CERT_HAS_EXPIRED',
	ERR_CERT_COMMON_NAME_INVALID: 'ERR_TLS_CERT_ALTNAME_INVALID',
	ERR_SSL_PROTOCOL_ERROR: 'EPROTO',
};

/** Headers the network stack writes itself; setting them is refused or meaningless, in Node's `fetch` too. */
const MANAGED_HEADERS = new Set(['connection', 'content-length', 'host', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
/** Headers that must not follow a redirect to another origin. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const MAX_REDIRECTS = 20;
/** Response bytes held before the socket is told to wait for the reader. */
const BUFFER_BYTES = 256 * 1024;

/** Wraps a Chromium error the way Node's `fetch` reports one: a TypeError whose cause carries the code. */
function networkError(message: string, err: unknown): TypeError {
	const detail = err instanceof Error ? err.message : String(err);
	const name = /net::(ERR_\w+)/.exec(detail)?.[1];
	return new TypeError(message, { cause: Object.assign(new Error(detail), { code: name ? ERROR_CODES[name] ?? name : undefined }) });
}

/** Whether a URL points at this machine. */
function isLoopback(url: URL): boolean {
	return /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname);
}

/**
 * A `fetch` over Chromium's network stack. It uses the system's proxy settings (a proxy script
 * included) and the certificates the operating system trusts, so the app works on a corporate
 * network wherever the browser does. Node's `fetch` ignores both.
 *
 * It otherwise behaves like Node's: no cookies are stored or sent, nothing is cached,
 * redirects drop credentials when the origin changes, and failures are the same TypeErrors.
 * Addresses on this machine keep using Node's own: neither a proxy nor a certificate matters
 * there, and Chromium allows only six connections at a time to one HTTP/1.1 server, which
 * parallel chats against a local model would run into.
 */
export function createNetFetch(net: Pick<Net, 'request'>, engineSession: () => Session, nodeFetch: typeof fetch = globalThis.fetch): typeof fetch {
	/** One request without following a redirect. */
	const send = (url: URL, method: string, headers: Headers, body: Buffer | undefined, signal: AbortSignal) => new Promise<Response>((resolve, reject) => {
		const options: ClientRequestConstructorOptions = { url: url.href, method, session: engineSession(), redirect: 'manual', cache: 'no-store' };
		const request = net.request(options);
		let streamError: ((err: unknown) => void) | undefined;
		const onAbort = () => {
			reject(signal.reason);
			streamError?.(signal.reason);
			request.abort();
		};
		const done = () => signal.removeEventListener('abort', onAbort);
		signal.addEventListener('abort', onAbort, { once: true });

		headers.forEach((value, name) => {
			if (!MANAGED_HEADERS.has(name)) {
				request.setHeader(name, value);
			}
		});
		request.on('redirect', (status, _method, location, responseHeaders) => {
			const out = new Headers();
			for (const [name, value] of Object.entries(responseHeaders)) {
				for (const v of Array.isArray(value) ? value : [value]) {
					out.append(name, v);
				}
			}
			if (!out.has('location')) {
				out.set('location', location);
			}
			done();
			resolve(new Response(null, { status, headers: out }));
			// Not following it here ends the request with an error, which nobody is waiting for any more.
		});
		request.on('response', (message: IncomingMessage) => {
			const out = new Headers();
			for (let i = 0; i + 1 < message.rawHeaders.length; i += 2) {
				out.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
			}
			// Electron's type leaves out that this is a Node readable stream.
			const source = message as unknown as NodeJS.ReadableStream & { destroy(): void };
			const empty = NULL_BODY.has(message.statusCode) || method === 'HEAD';
			let ended = false;
			const stream = empty ? null : new ReadableStream<Uint8Array>({
				start(controller) {
					const end = (run: () => void) => { if (!ended) { ended = true; done(); run(); } };
					streamError = err => end(() => controller.error(err));
					source.on('data', (chunk: Buffer) => {
						if (ended) { return; }
						controller.enqueue(new Uint8Array(chunk));
						if ((controller.desiredSize ?? 0) <= 0) { source.pause(); }
					});
					source.on('end', () => end(() => controller.close()));
					source.on('error', err => streamError?.(networkError('terminated', err)));
					source.on('aborted', () => streamError?.(networkError('terminated', 'net::ERR_CONNECTION_CLOSED')));
				},
				pull() { source.resume(); },
				cancel() { ended = true; done(); request.abort(); },
			}, new ByteLengthQueuingStrategy({ highWaterMark: BUFFER_BYTES }));
			if (empty) {
				done();
				source.resume();
			}
			resolve(new Response(stream, { status: message.statusCode, statusText: message.statusMessage, headers: out }));
		});
		request.on('error', err => {
			done();
			reject(networkError('fetch failed', err));
			streamError?.(networkError('terminated', err));
		});
		request.end(body);
	});

	return async (input, init) => {
		const target = input instanceof Request ? input.url : String(input);
		if (!URL.canParse(target) || !/^https?:$/.test(new URL(target).protocol) || isLoopback(new URL(target))) {
			return nodeFetch(input, init);
		}
		const request = new Request(input, init);
		let url = new URL(request.url);
		// The caller's own signal: the one on `request` only forwards to it while `request` itself
		// is still in memory, which it need not be halfway through a long reply.
		const signal = init?.signal ?? (input instanceof Request ? input.signal : request.signal);
		signal.throwIfAborted();
		let method = request.method;
		let body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
		const headers = new Headers(request.headers);
		// What Node's fetch sends; Chromium would otherwise announce the app's own browser engine.
		if (!headers.has('user-agent')) { headers.set('user-agent', 'node'); }
		if (!headers.has('accept')) { headers.set('accept', '*/*'); }
		for (let hops = 0; ; hops++) {
			signal.throwIfAborted();
			const response = isLoopback(url)
				? await nodeFetch(url, { method, headers, body: body as BodyInit | undefined, signal, redirect: 'manual' })
				: await send(url, method, headers, body, signal);
			const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
			if (location === null || request.redirect === 'manual') {
				Object.defineProperties(response, { url: { value: url.href }, redirected: { value: hops > 0 } });
				return response;
			}
			if (request.redirect === 'error' || hops >= MAX_REDIRECTS) {
				throw new TypeError('fetch failed', { cause: new Error(request.redirect === 'error' ? 'unexpected redirect' : 'redirect count exceeded') });
			}
			void response.body?.cancel().catch(() => undefined);
			const next = new URL(location, url);
			if (!/^https?:$/.test(next.protocol)) {
				throw new TypeError('fetch failed', { cause: new Error('URL scheme must be a HTTP(S) scheme') });
			}
			if (next.origin !== url.origin) {
				CREDENTIAL_HEADERS.forEach(name => headers.delete(name));
			}
			if ((response.status === 303 && method !== 'GET' && method !== 'HEAD') || ((response.status === 301 || response.status === 302) && method === 'POST')) {
				method = 'GET';
				body = undefined;
				['content-type', 'content-encoding', 'content-language', 'content-location'].forEach(name => headers.delete(name));
			}
			url = next;
		}
	};
}
