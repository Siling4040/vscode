/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import { Suite, Context } from 'mocha';
import { dirname, join } from 'path';
import { Application, ApplicationOptions, Logger } from '../../automation';

export interface MockLlmServer {
	readonly port: number;
	readonly url: string;
	requestCount(): number;
	getRequests(): readonly { readonly path: string; readonly method: string; readonly body: unknown }[];
	closeConnections(): void;
	close(): Promise<void>;
}

export function describeRepeat(n: number, description: string, callback: (this: Suite) => void): void {
	for (let i = 0; i < n; i++) {
		describe(`${description} (iteration ${i})`, callback);
	}
}

export function itRepeat(n: number, description: string, callback: (this: Context) => any): void {
	for (let i = 0; i < n; i++) {
		it(`${description} (iteration ${i})`, callback);
	}
}

export function installAllHandlers(logger: Logger, optionsTransform?: (opts: ApplicationOptions) => ApplicationOptions, beforeStart?: (app: Application) => Promise<void> | void) {
	installDiagnosticsHandler(logger);
	installAppBeforeHandler(optionsTransform, beforeStart);
	installAppAfterHandler();
}

export function installDiagnosticsHandler(logger: Logger, appFn?: () => Application | undefined) {

	// Before each suite
	before(async function () {
		const suiteTitle = this.currentTest?.parent?.title;
		logger.log('');
		logger.log(`>>> Suite start: '${suiteTitle ?? 'unknown'}' <<<`);
		logger.log('');
	});

	// Before each test
	beforeEach(async function () {
		const testTitle = this.currentTest?.title;
		logger.log('');
		logger.log(`>>> Test start: '${testTitle ?? 'unknown'}' <<<`);
		logger.log('');

		const app: Application = appFn?.() ?? this.app;
		await app?.startTracing(testTitle ?? 'unknown');
	});

	// After each test
	afterEach(async function () {
		const currentTest = this.currentTest;
		if (!currentTest) {
			return;
		}

		const failed = currentTest.state === 'failed';
		const testTitle = currentTest.title;
		logger.log('');
		if (failed) {
			logger.log(`>>> !!! FAILURE !!! Test end: '${testTitle}' !!! FAILURE !!! <<<`);
		} else {
			logger.log(`>>> Test end: '${testTitle}' <<<`);
		}
		logger.log('');

		const app: Application = appFn?.() ?? this.app;
		await app?.stopTracing(testTitle.replace(/[^a-z0-9\-]/ig, '_'), failed);
	});
}

let logsCounter = 1;
let crashCounter = 1;

export function suiteLogsPath(options: ApplicationOptions, suiteName: string): string {
	return join(dirname(options.logsPath), `${logsCounter++}_suite_${suiteName.replace(/[^a-z0-9\-]/ig, '_')}`);
}

export function suiteCrashPath(options: ApplicationOptions, suiteName: string): string {
	return join(dirname(options.crashesPath), `${crashCounter++}_suite_${suiteName.replace(/[^a-z0-9\-]/ig, '_')}`);
}

function installAppBeforeHandler(optionsTransform?: (opts: ApplicationOptions) => ApplicationOptions, beforeStart?: (app: Application) => Promise<void> | void) {
	before(async function () {
		const suiteName = this.test?.parent?.title ?? 'unknown';

		this.app = createApp({
			...this.defaultOptions,
			logsPath: suiteLogsPath(this.defaultOptions, suiteName),
			crashesPath: suiteCrashPath(this.defaultOptions, suiteName)
		}, optionsTransform);
		await beforeStart?.(this.app);
		await this.app.start();
	});
}

export function installAppAfterHandler(appFn?: () => Application | undefined, joinFn?: () => Promise<unknown>) {
	after(async function () {
		const app: Application = appFn?.() ?? this.app;
		try {
			if (app) {
				await app.stop();
			}
		} finally {
			if (joinFn) {
				await joinFn();
			}
		}
	});
}

export function createApp(options: ApplicationOptions, optionsTransform?: (opts: ApplicationOptions) => ApplicationOptions): Application {
	if (options.userDataDir) {
		options = { ...options, userDataDir: getRandomUserDataDir(options.userDataDir) };
	}

	if (optionsTransform) {
		options = optionsTransform({ ...options });
	}

	const app = new Application(options);

	return app;
}

export function getMockLlmServerPath(): string {
	return join(__dirname, '..', '..', '..', 'scripts', 'chat-simulation', 'common', 'mock-llm-server.ts');
}

export function getMockLlmServerUrl(mockServer: MockLlmServer): string {
	const hostname = process.env.VSCODE_SMOKE_TEST_MOCK_HOST;
	if (!hostname) {
		return mockServer.url;
	}

	const url = new URL(mockServer.url);
	url.hostname = hostname;
	return url.toString().replace(/\/$/, '');
}

export function getRandomUserDataDir(baseUserDataDir: string): string {

	// Pick a random user data dir suffix that is not
	// too long to not run into max path length issues
	// https://github.com/microsoft/vscode/issues/34988
	const userDataPathSuffix = [...Array(8)].map(() => Math.random().toString(36)[3]).join('');

	return baseUserDataDir.concat(`-${userDataPathSuffix}`);
}

export function timeout(i: number) {
	return new Promise<void>(resolve => {
		setTimeout(() => {
			resolve();
		}, i);
	});
}

export async function retryWithRestart(app: Application, testFn: () => Promise<unknown>, retries = 3, timeoutMs = 20000): Promise<unknown> {
	let lastError: Error | undefined = undefined;
	for (let i = 0; i < retries; i++) {
		const result = await Promise.race([
			testFn().then(() => true, error => {
				lastError = error;
				return false;
			}),
			timeout(timeoutMs).then(() => false)
		]);

		if (result) {
			return;
		}

		await app.restart();
	}

	throw lastError ?? new Error('retryWithRestart failed with an unknown error');
}

export interface ITask<T> {
	(): T;
}

export async function retry<T>(task: ITask<Promise<T>>, delay: number, retries: number, onBeforeRetry?: () => Promise<unknown>): Promise<T> {
	let lastError: Error | undefined;

	for (let i = 0; i < retries; i++) {
		try {
			if (i > 0 && typeof onBeforeRetry === 'function') {
				try {
					await onBeforeRetry();
				} catch (error) {
					console.warn(`onBeforeRetry failed with: ${error}`);
				}
			}

			return await task();
		} catch (error) {
			lastError = error as Error;

			await timeout(delay);
		}
	}

	throw lastError;
}

export async function dumpFailureDiagnostics(
	app: Application,
	logger: Logger,
	label: string,
	options?: { sendButtonSelector?: string }
): Promise<void> {
	const logsPath = app.logsPath;
	logger.log(`[${label}] dumping failure diagnostics; logsPath=${logsPath}`);

	// 1. List playwright trace + screenshot artifacts persisted for this suite.
	try {
		const entries = await fs.promises.readdir(logsPath);
		const artifacts = entries.filter(e => e.startsWith('playwright-trace-') || e.startsWith('playwright-screenshot-'));
		if (artifacts.length === 0) {
			logger.log(`[${label}] no playwright trace/screenshot artifacts present in ${logsPath}`);
		} else {
			logger.log(`[${label}] playwright artifacts (${artifacts.length}):`);
			for (const a of artifacts.sort()) {
				logger.log(`[${label}]   ${join(logsPath, a)}`);
			}
		}
	} catch (err) {
		logger.log(`[${label}] failed to list playwright artifacts in ${logsPath}: ${err instanceof Error ? err.message : String(err)}`);
	}

	// 2. Capture send-button state (Agents Window flow only).
	const sendButtonSelector = options?.sendButtonSelector;
	if (sendButtonSelector) {
		try {
			const elements = await app.code.driver.getElements(sendButtonSelector, true);
			if (!elements || elements.length === 0) {
				logger.log(`[${label}] send-button selector matched 0 elements: ${sendButtonSelector}`);
			} else {
				for (const el of elements) {
					logger.log(`[${label}] send button: tag=${el.tagName} class='${el.className}' attrs=${JSON.stringify(el.attributes)} text='${(el.textContent ?? '').slice(0, 80)}'`);
				}
			}
		} catch (err) {
			logger.log(`[${label}] failed to query send-button selector '${sendButtonSelector}': ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}
