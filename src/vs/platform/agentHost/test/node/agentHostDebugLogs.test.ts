/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { randomBytes } from 'crypto';
import { mkdtemp, mkdir, readdir, rm, truncate, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { URI } from '../../../../base/common/uri.js';
import { join } from '../../../../base/common/path.js';
import { joinPath } from '../../../../base/common/resources.js';
import { buffer } from '../../../../base/node/zip.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { AgentHostDebugLogsCollector } from '../../node/agentHostDebugLogs.js';
import { AGENT_HOST_DEBUG_LOGS_CHUNK_BYTES, AGENT_HOST_DEBUG_LOGS_MAX_ENTRIES } from '../../common/agentService.js';
import { buildChatUri } from '../../common/state/sessionState.js';
import { DeferredPromise } from '../../../../base/common/async.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Event } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';

suite('AgentHostDebugLogsCollector', () => {
	const emptyProvider = { id: 'test', collectDebugLogs: async () => false };
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	let testRoot: string;

	setup(async () => {
		testRoot = await mkdtemp(join(tmpdir(), 'agent-host-debug-logs-test-'));
	});

	teardown(async () => {
		// The collector's disposal cleans retained artifacts without awaiting
		// (`dispose` is synchronous), and that teardown runs first. So this
		// delete can race a still-running recursive delete of the same tree,
		// which Windows reports as `EPERM` on `rmdir`. `maxRetries` is Node's
		// built-in backoff for exactly those errors.
		await rm(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});

	test('creates a flat archive from provider and host logs', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		const session = URI.parse('test:/session-1');
		const chat = URI.parse(buildChatUri(session, 'peer-1'));
		let collectedTarget: { session: string | undefined; chat: string | undefined } | undefined;
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		await writeFile(join(logsHome, 'agenthost.log'), 'agent host');
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const result = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (session, outputDirectory, chat) => {
				collectedTarget = { session: session?.toString(), chat: chat?.toString() };
				await writeFile(join(outputDirectory.fsPath, 'events.jsonl'), 'event');
				return true;
			},
		}], session, 'archive', chat);

		assert.deepStrictEqual({
			kind: result.kind,
			providerLogsIncluded: result.providerLogsIncluded,
			collectedTarget,
			sizesArePositive: result.size > 0 && result.uncompressedSize > 0,
			events: (await buffer(result.resource.fsPath, 'events.jsonl')).toString(),
			agentHost: (await buffer(result.resource.fsPath, 'agenthost.log')).toString(),
		}, {
			kind: 'archive',
			providerLogsIncluded: true,
			collectedTarget: { session: session.toString(), chat: chat.toString() },
			sizesArePositive: true,
			events: 'event',
			agentHost: 'agent host',
		});
	});

	test('cancels collection before compression and cleans provider staging', async () => {
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(outputRoot);
		const started = new DeferredPromise<void>();
		const finish = new DeferredPromise<void>();
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(join(testRoot, 'logs')),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));
		const collection = collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, target) => {
				started.complete();
				await finish.p;
				await writeFile(join(target.fsPath, 'events.jsonl'), 'events');
				return true;
			},
		}], undefined, 'archive', undefined, 'cancel-me');
		await started.p;
		collector.cancel('cancel-me');
		finish.complete();
		await assert.rejects(collection, isCancellationError);
		assert.deepStrictEqual(await readdir(outputRoot), []);
	});

	test('reports compression progress through the complete uncompressed byte count', async () => {
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(outputRoot);
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(join(testRoot, 'logs')),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));
		const progress: { bytes: number; total: number; message: string }[] = [];
		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, target) => {
				await writeFile(join(target.fsPath, 'events.jsonl'), 'event\n'.repeat(100));
				return true;
			},
		}], undefined, 'archive', undefined, 'progress', (bytes, total, message) => progress.push({ bytes, total, message }));
		assert.deepStrictEqual({
			lastBytes: progress.at(-1)?.bytes,
			lastTotal: progress.at(-1)?.total,
			uncompressedSize: artifact.uncompressedSize,
			compressionReported: progress.at(-1)?.message.startsWith('Compressing'),
		}, { lastBytes: 600, lastTotal: 600, uncompressedSize: 600, compressionReported: true });
	});

	test('collects a directory artifact larger than the previous 256 MiB limit', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		const largeLogSize = 300 * 1024 * 1024;
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const result = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				const largeLog = join(outputDirectory.fsPath, 'large.log');
				await writeFile(largeLog, '');
				await truncate(largeLog, largeLogSize);
				return true;
			},
		}], URI.parse('test:/session-1'), 'directory');

		assert.deepStrictEqual({
			size: result.size,
			uncompressedSize: result.uncompressedSize,
			entries: result.entries,
		}, {
			size: largeLogSize,
			uncompressedSize: largeLogSize,
			entries: [{ path: 'large.log', size: largeLogSize }],
		});
		await collector.cleanup();
	});

	test('rejects and cleans an artifact with too many files', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		await assert.rejects(collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				for (let i = 0; i <= AGENT_HOST_DEBUG_LOGS_MAX_ENTRIES; i++) {
					await writeFile(join(outputDirectory.fsPath, `${i}.log`), '');
				}
				return true;
			},
		}], URI.parse('test:/session-1'), 'archive'), /too many files/);
		assert.deepStrictEqual(await readdir(outputRoot), []);
	});

	test('streams an archive artifact in bounded chunks and refuses foreign paths', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				// Incompressible, so the resulting archive spans several chunks.
				await writeFile(join(outputDirectory.fsPath, 'events.jsonl'), randomBytes(3 * 1024 * 1024));
				return true;
			},
		}], URI.parse('test:/session-1'), 'archive');

		const chunks: number[] = [];
		let position = 0;
		let eof = false;
		while (!eof) {
			const chunk = await collector.readArtifactChunk(artifact.resource, position);
			chunks.push(chunk.data.byteLength);
			position += chunk.data.byteLength;
			eof = chunk.eof;
		}

		const outsider = join(testRoot, 'outsider.txt');
		await writeFile(outsider, 'secret');

		assert.deepStrictEqual({
			transferred: position,
			matchesDeclaredSize: position === artifact.size,
			everyChunkBounded: chunks.every(size => size <= AGENT_HOST_DEBUG_LOGS_CHUNK_BYTES),
			chunkCountAboveOne: chunks.length > 1,
			foreignRead: await collector.readArtifactChunk(URI.file(outsider), 0).then(() => 'resolved', () => 'rejected'),
			negativePosition: await collector.readArtifactChunk(artifact.resource, -1).then(() => 'resolved', () => 'rejected'),
			// The artifact URI must survive a protocol round-trip, which is how
			// a remote client sends it back (and which normalizes drive casing).
			afterUriRoundTrip: (await collector.readArtifactChunk(URI.parse(artifact.resource.toString(), true), 0)).data.byteLength > 0,
		}, {
			transferred: artifact.size,
			matchesDeclaredSize: true,
			everyChunkBounded: true,
			chunkCountAboveOne: true,
			foreignRead: 'rejected',
			negativePosition: 'rejected',
			afterUriRoundTrip: true,
		});
	});

	test('streams only files enumerated in a retained directory artifact', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				await mkdir(join(outputDirectory.fsPath, 'nested'));
				await writeFile(join(outputDirectory.fsPath, 'nested', 'debug.log'), 'directory artifact');
				return true;
			},
		}], URI.parse('test:/session-1'), 'directory');
		const file = joinPath(artifact.resource, 'nested', 'debug.log');
		const chunk = await collector.readArtifactChunk(file, 0);
		const foreignFile = URI.file(join(testRoot, 'foreign.log'));
		await writeFile(foreignFile.fsPath, 'foreign');

		assert.deepStrictEqual({
			data: chunk.data.toString(),
			eof: chunk.eof,
			rootRead: await collector.readArtifactChunk(artifact.resource, 0).then(() => 'resolved', () => 'rejected'),
			foreignRead: await collector.readArtifactChunk(foreignFile, 0).then(() => 'resolved', () => 'rejected'),
		}, {
			data: 'directory artifact',
			eof: true,
			rootRead: 'rejected',
			foreignRead: 'rejected',
		});
	});

	test('accepts a large compressible archive', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const result = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				// Highly compressible, like real log text.
				for (let i = 0; i < 3; i++) {
					await writeFile(join(outputDirectory.fsPath, `big-${i}.log`), Buffer.alloc(8 * 1024 * 1024));
				}
				return true;
			},
		}], URI.parse('test:/session-1'), 'archive');

		assert.deepStrictEqual({
			uncompressedSize: result.uncompressedSize,
			archiveUnderLimit: result.size < result.uncompressedSize,
		}, {
			uncompressedSize: 24 * 1024 * 1024,
			archiveUnderLimit: true,
		});
	});

	test('preserves provider logs larger than 10 MiB', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const head = Buffer.alloc(12 * 1024 * 1024, 'A');
		const tail = Buffer.from('THE-INTERESTING-END');
		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, outputDirectory) => {
				await writeFile(join(outputDirectory.fsPath, 'huge.log'), Buffer.concat([head, tail]));
				return true;
			},
		}], URI.parse('test:/session-1'), 'archive');

		const kept = await buffer(artifact.resource.fsPath, 'huge.log');
		assert.deepStrictEqual({
			size: kept.length,
			keptTheTail: kept.subarray(kept.length - tail.length).toString(),
		}, {
			size: head.length + tail.length,
			keptTheTail: 'THE-INTERESTING-END',
		});
	});

	test('includes all rotated Agent Host process logs', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		await writeFile(join(logsHome, 'agenthost.log'), 'current');
		await writeFile(join(logsHome, 'agenthost.1.log'), 'previous');
		await writeFile(join(logsHome, 'agenthost.5.log'), 'oldest');
		await writeFile(join(logsHome, 'agenthost-server.log'), 'server current');
		await writeFile(join(logsHome, 'agenthost-server.1.log'), 'server previous');
		await writeFile(join(logsHome, 'agenthost.old.log'), 'not a rotated log');
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const artifact = await collector.collect([emptyProvider], URI.parse('test:/session-1'), 'archive');

		assert.deepStrictEqual({
			paths: artifact.entries.map(entry => entry.path).sort(),
			current: (await buffer(artifact.resource.fsPath, 'agenthost.log')).toString(),
			previous: (await buffer(artifact.resource.fsPath, 'agenthost.1.log')).toString(),
			oldest: (await buffer(artifact.resource.fsPath, 'agenthost.5.log')).toString(),
			serverCurrent: (await buffer(artifact.resource.fsPath, 'agenthost-server.log')).toString(),
			serverPrevious: (await buffer(artifact.resource.fsPath, 'agenthost-server.1.log')).toString(),
		}, {
			paths: ['agenthost-server.1.log', 'agenthost-server.log', 'agenthost.1.log', 'agenthost.5.log', 'agenthost.log'],
			current: 'current',
			previous: 'previous',
			oldest: 'oldest',
			serverCurrent: 'server current',
			serverPrevious: 'server previous',
		});
	});

	test('propagates provider collection failures and cleans staging', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		await assert.rejects(collector.collect([{
			id: 'test',
			collectDebugLogs: async () => { throw new Error('SDK collection failed'); },
		}], URI.parse('test:/session-1'), 'archive'), /SDK collection failed/);
		assert.deepStrictEqual(await readdir(outputRoot), []);
	});

	test('collects host-wide logs without a session', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		await writeFile(join(logsHome, 'agenthost.log'), 'agent host');
		let receivedSession: URI | undefined;
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (session, outputDirectory) => {
				receivedSession = session;
				await writeFile(join(outputDirectory.fsPath, 'process.log'), 'process');
				return true;
			},
		}], undefined, 'archive');

		assert.deepStrictEqual({
			receivedSession,
			agentHost: (await buffer(artifact.resource.fsPath, 'agenthost.log')).toString(),
			process: (await buffer(artifact.resource.fsPath, 'process.log')).toString(),
		}, {
			receivedSession: undefined,
			agentHost: 'agent host',
			process: 'process',
		});
	});

	test('expires an abandoned artifact', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService(), 5));

		const expired = Event.toPromise(collector.onDidExpireArtifact);
		const artifact = await collector.collect([emptyProvider], URI.parse('test:/session-1'), 'directory');
		assert.deepStrictEqual({
			expired: (await expired).fsPath,
			remaining: await readdir(outputRoot),
		}, {
			expired: artifact.resource.fsPath,
			remaining: [],
		});
	});

	test('renews an artifact lease on each read and expires after inactivity', async () => {
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(outputRoot);
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(join(testRoot, 'logs')),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService(), 1000));
		const clock = sinon.useFakeTimers();
		disposables.add(toDisposable(() => clock.restore()));
		const artifact = await collector.collect([{
			id: 'test',
			collectDebugLogs: async (_session, target) => {
				await writeFile(join(target.fsPath, 'events.jsonl'), 'events');
				return true;
			},
		}], undefined, 'directory');
		const source = joinPath(artifact.resource, 'events.jsonl');
		clock.tick(600);
		await collector.readArtifactChunk(source, 0);
		clock.tick(600);
		assert.strictEqual((await collector.readArtifactChunk(source, 0)).data.toString(), 'events');
		clock.tick(1100);
		await assert.rejects(collector.readArtifactChunk(source, 0), /Unknown or expired/);
	});
	test('removes retained artifacts when disposed', async () => {
		const logsHome = join(testRoot, 'logs');
		const outputRoot = join(testRoot, 'tmp');
		await mkdir(logsHome, { recursive: true });
		await mkdir(outputRoot, { recursive: true });
		const collector = disposables.add(new AgentHostDebugLogsCollector({
			logsHome: URI.file(logsHome),
			tmpDir: URI.file(outputRoot),
		}, new NullLogService()));

		await collector.collect([emptyProvider], URI.parse('test:/session-1'), 'directory');
		const cleanup = sinon.spy(collector, 'cleanup');
		collector.dispose();
		await Promise.all(cleanup.returnValues);
		assert.deepStrictEqual(await readdir(outputRoot), []);
	});
});
