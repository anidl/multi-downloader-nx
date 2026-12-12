import * as yamlCfg from './module.cfg-loader';
import * as yargs from './module.app-args';
import { console } from './log';
import { argvC } from './module.app-args';
import { Agent, ProxyAgent, fetch, RequestInit } from 'undici';

const http1Agent = new Agent({
	connections: 16,
	// 30s: atravessa rajadas de perda de pacotes na rota sem quebrar a conexão (padrão do undici é 10s)
	connect: { ALPNProtocols: ['http/1.1'], timeout: 30000 },
	allowH2: false
});

export type FetchParams = Partial<RequestInit & CustomParams>;

export type Params = {
	method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	headers?: Record<string, string>;
	body?: BodyInit | undefined;
	binary?: boolean;
	followRedirect?: 'follow' | 'error' | 'manual';
};

type CustomParams = {
	useProxy: boolean;
	// tentativas extras em erro de rede sem resposta HTTP (padrão 2; 0 desativa)
	retries?: number;
};

// Erros em que a requisição com certeza NÃO chegou ao servidor: repetir é seguro para qualquer método
const NOT_SENT_CODES = new Set([
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_REQ_RETRY',
	'ENOTFOUND',
	'EAI_AGAIN',
	'EAI_FAIL',
	'EAI_NONAME',
	'ECONNREFUSED',
	'EHOSTUNREACH',
	'EHOSTDOWN',
	'ENETUNREACH',
	'ENETDOWN',
	'EADDRNOTAVAIL'
]);

// Erros que repetir não resolve (certificado, cancelamento)
const NO_RETRY_CODES = new Set([
	'ABORT_ERR',
	'UND_ERR_ABORTED',
	'EPROTO',
	'ERR_TLS_CERT_ALTNAME_INVALID',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN'
]);

type NetworkError = {
	name: string;
	message: string;
	code?: string;
	cause?: unknown;
	res?: Response;
};

// códigos ao longo da cadeia de causas do erro de rede
function networkCodes(error: unknown): string[] {
	const codes: string[] = [];
	let e = error as NetworkError | undefined;
	for (let i = 0; e && i < 5; i++) {
		if (typeof e.code === 'string' && !codes.includes(e.code)) codes.push(e.code);
		e = e.cause as NetworkError | undefined;
	}
	return codes;
}

// descreve a causa real do erro de rede (ex.: "UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (...)")
function describeNetworkError(error: unknown): string {
	const partes: string[] = [];
	let e = error as NetworkError | undefined;
	for (let i = 0; e && i < 5; i++) {
		const codigo = typeof e.code === 'string' ? e.code : undefined;
		if (e.message && e.message !== 'fetch failed') {
			partes.push(codigo && codigo !== e.message ? `${codigo}: ${e.message}` : e.message);
		} else if (codigo) {
			partes.push(codigo);
		}
		e = e.cause as NetworkError | undefined;
	}
	return partes.join(' <- ') || 'unknown network error';
}

export type GetDataResponse = {
	ok: boolean;
	res?: Response;
	headers?: Record<string, string>;
	// corpo da resposta em respostas com erro HTTP (já consumido pelo log), para inspeção do chamador
	bodyText?: string;
	error?: {
		name: string;
	} & TypeError & {
			res?: Response;
		};
};

// function hasDisplay(): boolean {
// 	if (process.platform === 'linux') {
// 		return !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
// 	}
// 	// Win and Mac true by default
// 	return true;
// }

// req
export class Req {
	private debug: boolean;
	public argv: typeof argvC;

	constructor() {
		const cfg = yamlCfg.loadCfg();
		this.argv = yargs.appArgv(cfg.cli, process.env.isGUI ? true : false);
		this.debug = this.argv.debug ?? false;
	}

	async getData(durl: string, params: Partial<RequestInit & CustomParams> = {}): Promise<GetDataResponse> {
		const options: RequestInit = {
			method: params.method ? params.method : 'GET'
		};
		if (params.headers) {
			options.headers = params.headers;
		}
		if (params.body) {
			options.body = params.body;
		}
		if (typeof params.redirect == 'string') {
			options.redirect = params.redirect;
		}

		// Proxy Handler
		let dispatcher: Agent | ProxyAgent = http1Agent;
		const validProxy = this.argv.proxy ? this.isValidProxyUrl(this.argv.proxy) : false;
		if ((params.useProxy || this.argv.proxyAll) && this.argv.proxy && validProxy) {
			dispatcher = new ProxyAgent({
				uri: this.argv.proxy,
				connections: 16,
				connect: { ALPNProtocols: ['http/1.1'], timeout: 30000 },
				allowH2: false
			});
		} else if ((params.useProxy || this.argv.proxyAll) && this.argv.proxy && !validProxy) {
			console.warn('[Fetch] Provided invalid Proxy URL, not proxying traffic.');
		}

		// Debug
		if (this.debug) {
			console.debug('[DEBUG] FETCH OPTIONS:');
			console.debug(options);
		}

		try {
			const res = await fetch(durl, { ...options, dispatcher });
			let bodyText: string | undefined;
			if (!res.ok) {
				console.error(`${res.status}: ${res.statusText}`);
				const body = await res.text();
				bodyText = body;
				const docTitle = body.match(/<title>(.*)<\/title>/);
				if (body && docTitle) {
					// if (docTitle[1] === 'Just a moment...' && durl.includes('crunchyroll') && hasDisplay()) {
					// 	console.warn('Cloudflare triggered, trying to get cookies...');

					// 	const { page } = await connect({
					// 		headless: false,
					// 		turnstile: true
					// 	});

					// 	await page.goto('https://www.crunchyroll.com/', {
					// 		waitUntil: 'networkidle2'
					// 	});

					// 	await page.waitForRequest('https://www.crunchyroll.com/auth/v1/token');

					// 	const cookies = await page.cookies();

					// 	await page.close();

					// 	params.headers = {
					// 		...params.headers,
					// 		Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
					// 		'Set-Cookie': cookies.map((c) => `${c.name}=${c.value}`).join('; ')
					// 	};

					// 	(params as any).headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

					// 	return await this.getData(durl, params);
					// } else {
					// 	console.error(docTitle[1]);
					// }

					console.error(docTitle[1]);
				} else {
					console.error(body);
				}
			}
			return {
				ok: res.ok,
				res: res as any,
				headers: params.headers as Record<string, string>,
				bodyText
			};
		} catch (_error) {
			const error = _error as NetworkError & TypeError;
			// sem resposta HTTP = erro de rede: repete quando é seguro (timeout de conexão é intermitente)
			const retries = params.retries ?? 2;
			if (!error.res && retries > 0 && this.canRetry(error, params.method ?? 'GET')) {
				console.warn(`[Fetch] Network error (${describeNetworkError(error)}), retrying (${retries} left)...`);
				await new Promise((resolve) => setTimeout(resolve, 1000 * Math.max(1, 3 - retries)));
				return this.getData(durl, { ...params, retries: retries - 1 });
			}
			if (error.res && error.res.status && error.res.statusText) {
				console.error(`${error.name} ${error.res.status}: ${error.res.statusText}`);
			} else {
				if (!error.res) {
					// "TypeError: fetch failed" sozinho não diz nada: guarda a causa real no erro
					error.message = `${error.message} (${describeNetworkError(error)})`;
				}
				console.error(`${error.name}: ${error.res?.statusText || error.message}`);
			}
			if (error.res) {
				const body = await error.res.text();
				const docTitle = body.match(/<title>(.*)<\/title>/);
				if (body && docTitle) {
					console.error(docTitle[1]);
				}
			}
			return {
				ok: false,
				error
			};
		}
	}

	// se dá para repetir a requisição depois de um erro de rede
	private canRetry(error: NetworkError, method: string): boolean {
		const codes = networkCodes(error);
		if (codes.some((c) => NO_RETRY_CODES.has(c))) return false;
		// requisição que não chegou ao servidor se repete em qualquer método;
		// nos demais casos só métodos idempotentes (repetir um POST pode duplicar o efeito no servidor)
		if (codes.some((c) => NOT_SENT_CODES.has(c))) return true;
		// case-insensitive: o código usa 'head' minúsculo em alguns pontos
		return ['GET', 'HEAD', 'DELETE', 'PUT'].includes(method.toUpperCase());
	}

	private isValidProxyUrl(proxyUrl: string): boolean {
		try {
			if (!proxyUrl.match(/^(https?|socks4|socks5):\/\//)) {
				return false;
			}

			const url = new URL(proxyUrl);

			if (!url.hostname) return false;

			if (!['http:', 'https:'].includes(url.protocol)) {
				return false;
			}

			if (url.port && (!/^\d+$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535)) {
				return false;
			}

			return true;
		} catch {
			return false;
		}
	}
}
