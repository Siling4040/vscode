/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Schemas } from '../../../../../base/common/network.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock, upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { AhpJsonlLogger } from '../../../../../platform/agentHost/common/ahpJsonlLogger.js';
import { IAgentHostConnectionsService } from '../../../../../platform/agentHost/common/agentHostConnectionsService.js';
import { remoteAgentHostSessionTypeId } from '../../../../../platform/agentHost/common/agentHostSessionType.js';
import { agentHostAuthority } from '../../../../../platform/agentHost/common/agentHostUri.js';
import { AgentHostAhpJsonlLoggingSettingId, IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import { getAgentHostAhpLogDirectoryMeta, readAgentHostAhpLogDirectory } from '../../../../../platform/agentHost/common/meta/agentHostDebugLogsMeta.js';
import { InitializeResult } from '../../../../../platform/agentHost/common/state/sessionProtocol.js';
import { IRemoteAgentHostService, RemoteAgentHostConnectionStatus } from '../../../../../platform/agentHost/common/remoteAgentHostService.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { IOutputService } from '../../../../services/output/common/output.js';
import { AgentHostLogSourceKind, enumerateAgentHostLogSources, getRemoteConnectionForSession, IAgentHostLogSourceServices } from '../../browser/chatDebug/agentHostLogSources.js';

suite('AgentHostLogSources', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const logsDir = URI.from({ scheme: Schemas.inMemory, path: '/logs' });
	let fileService: FileService;

	setup(async () => {
		fileService = disposables.add(new FileService(new NullLogService()));
		disposables.add(fileService.registerProvider(Schemas.inMemory, disposables.add(new InMemoryFileSystemProvider())));
		await fileService.createFolder(logsDir);
	});

	test('resolves the longest known host authority independently of the provider', () => {
		const connections = ['host', 'host-name'].map(address => ({ address, name: address, status: RemoteAgentHostConnectionStatus.connected }));
		assert.deepStrictEqual(['copilot', 'copilotcli', 'my-agent'].map(provider => getRemoteConnectionForSession(
			URI.from({ scheme: remoteAgentHostSessionTypeId('host-name', provider), path: '/session-1' }),
			connections,
		)?.address), ['host-name', 'host-name', 'host-name']);
	});

	test('validates optional host log-directory metadata without assuming a filesystem scheme', () => {
		const resource = URI.parse('host-diagnostics:/opaque/path');
		assert.deepStrictEqual([
			readAgentHostAhpLogDirectory(upcastPartial<InitializeResult>({ _meta: getAgentHostAhpLogDirectoryMeta(resource) }))?.toString(),
			readAgentHostAhpLogDirectory(undefined),
			readAgentHostAhpLogDirectory(upcastPartial<InitializeResult>({ _meta: {} })),
			readAgentHostAhpLogDirectory(upcastPartial<InitializeResult>({ _meta: { 'vscode.ahpLogDirectory': 42 } })),
			readAgentHostAhpLogDirectory(upcastPartial<InitializeResult>({ _meta: { 'vscode.ahpLogDirectory': 'not-a-uri' } })),
		], [resource.toString(), undefined, undefined, undefined, undefined]);
	});

	test('enumerates address-keyed cloud host AHP logs after the connection catalog entry is removed', async () => {
		const address = 'cloudsandbox:env-1';
		const logger = disposables.add(new AhpJsonlLogger({ logsHome: logsDir, logId: address, connectionId: 'cloud-client', transport: 'webpubsub' }, fileService, new NullLogService()));
		const unrelatedLogger = disposables.add(new AhpJsonlLogger({ logsHome: logsDir, logId: 'cloudsandbox:env-2', connectionId: 'other-client', transport: 'webpubsub' }, fileService, new NullLogService()));
		for (const log of [logger, unrelatedLogger]) {
			log.log({ jsonrpc: '2.0', method: 'test' }, 'c2s');
			await log.flush();
		}
		const services = new class extends mock<IAgentHostLogSourceServices>() {
			override readonly remoteAgentHostService = new class extends mock<IRemoteAgentHostService>() {
				override readonly connections = [];
				override getConnection() { return undefined; }
			}();
			override readonly agentHostConnectionsService = new class extends mock<IAgentHostConnectionsService>() {
				override resolveSessionResourceIdentity() {
					return { connectionAddress: address, connectionAuthority: agentHostAuthority(address), backendSession: URI.parse('host-session-v2:/session-1') };
				}
			}();
			override readonly outputService = new class extends mock<IOutputService>() {
				override getChannelDescriptor(_id: string): undefined {
					return undefined;
				}
			}();
			override readonly fileService = fileService;
			override readonly environmentService = new class extends mock<IEnvironmentService>() {
				override logsHome = logsDir;
			}();
			override readonly logService = new NullLogService();
		}();
		const sources = await enumerateAgentHostLogSources(services, URI.from({
			scheme: remoteAgentHostSessionTypeId(agentHostAuthority(address), 'copilot'),
			path: '/session-1',
		}));
		assert.deepStrictEqual(sources.map(source => ({ kind: source.kind, isRemote: source.isRemote, resource: source.resource?.toString() })), [
			{ kind: AgentHostLogSourceKind.WireLog, isRemote: true, resource: logger.resource.toString() },
		]);
	});

	test('enumerates matching historical AHP logs when logging is disabled', async () => {
		const logId = 'local-client';
		const matchingLoggers = [
			disposables.add(new AhpJsonlLogger({ logsHome: logsDir, logId, connectionId: 'connection-1', transport: 'ipc' }, fileService, new NullLogService())),
			disposables.add(new AhpJsonlLogger({ logsHome: logsDir, logId, connectionId: 'connection-2', transport: 'ipc' }, fileService, new NullLogService())),
		];
		const unrelatedLogger = disposables.add(new AhpJsonlLogger({ logsHome: logsDir, logId: 'another-client', connectionId: 'connection-3', transport: 'ipc' }, fileService, new NullLogService()));
		for (const logger of [...matchingLoggers, unrelatedLogger]) {
			logger.log({ jsonrpc: '2.0', method: 'test' }, 'c2s');
			await logger.flush();
		}

		const services = new class extends mock<IAgentHostLogSourceServices>() {
			override readonly agentHostService = new class extends mock<IAgentHostService>() {
				override readonly clientId = logId;
			}();
			override readonly remoteAgentHostService = new class extends mock<IRemoteAgentHostService>() {
				override readonly connections = [];
			}();
			override readonly outputService = new class extends mock<IOutputService>() {
				override getChannelDescriptor(_id: string): undefined {
					return undefined;
				}
			}();
			override readonly fileService = fileService;
			override readonly configurationService = new TestConfigurationService({ [AgentHostAhpJsonlLoggingSettingId]: false });
			override readonly environmentService = new class extends mock<IEnvironmentService>() {
				override logsHome = logsDir;
			}();
			override readonly logService = new NullLogService();
		}();

		const sources = await enumerateAgentHostLogSources(
			services,
			URI.from({ scheme: 'agent-host-copilotcli', path: '/session-1' }),
		);

		assert.deepStrictEqual(
			sources
				.filter(source => source.kind === AgentHostLogSourceKind.WireLog)
				.map(source => source.resource?.toString())
				.sort(),
			matchingLoggers.map(logger => logger.resource.toString()).sort(),
		);
	});
});
