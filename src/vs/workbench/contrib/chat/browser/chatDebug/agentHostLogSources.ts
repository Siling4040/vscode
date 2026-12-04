/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { isAhpLogFileFor } from '../../../../../platform/agentHost/common/ahpJsonlLogger.js';
import { IAgentHostConnectionsService, LOCAL_AGENT_HOST_SCHEME_PREFIX } from '../../../../../platform/agentHost/common/agentHostConnectionsService.js';
import { findRemoteAgentHostSessionTypeAuthority, isRemoteAgentHostSessionType } from '../../../../../platform/agentHost/common/agentHostSessionType.js';
import { localize } from '../../../../../nls.js';
import { agentHostAuthority, toAgentHostUri } from '../../../../../platform/agentHost/common/agentHostUri.js';
import { IAgentConnection, IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import { readAgentHostAhpLogDirectory } from '../../../../../platform/agentHost/common/meta/agentHostDebugLogsMeta.js';
import { AGENT_HOST_LOG_OUTPUT_CHANNEL_ID, IRemoteAgentHostConnectionInfo, IRemoteAgentHostService, remoteAgentHostLogOutputChannelId } from '../../../../../platform/agentHost/common/remoteAgentHostService.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { FileOperationResult, IFileService, toFileOperationResult, type IFileStatWithMetadata } from '../../../../../platform/files/common/files.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { IProductService } from '../../../../../platform/product/common/productService.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { IOutputService } from '../../../../services/output/common/output.js';

/** Output channel ID for the current window's renderer log. */
const WINDOW_LOG_CHANNEL_ID = 'rendererLog';
/** Output channel ID for the shared process compound log. */
const SHARED_PROCESS_LOG_CHANNEL_ID = 'shared';
/** Default cap for the amount of text loaded into the inline raw-log viewer. */
export const DEFAULT_RAW_LOG_VIEW_CAP_BYTES = 2 * 1024 * 1024;

/**
 * Discriminates the kind of agent-host log a {@link IAgentHostLogSource}
 * points at, so the viewer can pick the appropriate reader and syntax.
 */
export const enum AgentHostLogSourceKind {
	/** The AHP JSON-RPC wire log, owned by the window or Mission Control host. */
	WireLog = 'wire',
	/** A VS Code output channel (agent host process, renderer, shared). */
	ProcessChannel = 'processChannel',
	/** The remote machine's `agenthost.log`, downloaded on demand. */
	RemoteProcessLog = 'remoteProcessLog',
}

/**
 * Describes one raw log source available for an agent-host session. Descriptors
 * are cheap to enumerate; the actual (bounded) content is read lazily via
 * {@link readAgentHostLogSourceContent} when the user selects the source.
 */
export interface IAgentHostLogSource {
	readonly id: string;
	readonly label: string;
	readonly kind: AgentHostLogSourceKind;
	readonly isRemote: boolean;
	/** File resource for file-backed sources (events, wire log). */
	readonly resource?: URI;
	/** Output channel id for channel-backed sources. */
	readonly channelId?: string;
	/** Remote connection for lazily downloading `agenthost.log`. */
	readonly remoteConnection?: IRemoteAgentHostConnectionInfo;
}

/** Bag of services required to enumerate and read agent-host log sources. */
export interface IAgentHostLogSourceServices {
	readonly agentHostService: IAgentHostService;
	readonly agentHostConnectionsService: IAgentHostConnectionsService;
	readonly remoteAgentHostService: IRemoteAgentHostService;
	readonly outputService: IOutputService;
	readonly fileService: IFileService;
	readonly textModelService: ITextModelService;
	readonly configurationService: IConfigurationService;
	readonly environmentService: IEnvironmentService;
	readonly productService: IProductService;
	readonly logService: ILogService;
}

/** Result of a bounded raw-log read. */
export interface IAgentHostLogContent {
	readonly text: string;
	/** Total size of the underlying source in bytes, when known. */
	readonly totalBytes: number | undefined;
	/** True when only the tail of the source was loaded. */
	readonly truncated: boolean;
	/** Full-fidelity resource to open in an editor, when the source is file-backed. */
	readonly fileResource?: URI;
}

/**
 * Returns whether the session belongs to a local or remote agent host, independently of its provider.
 */
export function isAgentHostSession(resource: URI | undefined): boolean {
	if (!resource) {
		return false;
	}
	return resource.scheme.startsWith(LOCAL_AGENT_HOST_SCHEME_PREFIX) || isRemoteAgentHostSessionType(resource.scheme);
}

/**
 * Resolves the remote agent-host connection that backs a given remote session
 * URI, or `undefined` for local/unknown sessions.
 */
export function getRemoteConnectionForSession(sessionResource: URI, connections: readonly IRemoteAgentHostConnectionInfo[]): IRemoteAgentHostConnectionInfo | undefined {
	const authority = findRemoteAgentHostSessionTypeAuthority(sessionResource.scheme, connections.map(connection => agentHostAuthority(connection.address)));
	return authority ? connections.find(connection => agentHostAuthority(connection.address) === authority) : undefined;
}

/**
 * Enumerates the raw log sources available for a given agent-host session.
 * Cheap: performs at most a couple of directory stats and never reads file
 * contents. Returns an empty array for non-agent-host sessions.
 */
export async function enumerateAgentHostLogSources(
	services: IAgentHostLogSourceServices,
	sessionResource: URI | undefined,
): Promise<IAgentHostLogSource[]> {
	if (!isAgentHostSession(sessionResource) || !sessionResource) {
		return [];
	}

	const { agentHostService, agentHostConnectionsService, remoteAgentHostService, outputService, fileService, environmentService } = services;
	const isLocal = sessionResource.scheme.startsWith(LOCAL_AGENT_HOST_SCHEME_PREFIX);
	const remoteConnection = isLocal ? undefined : getRemoteConnectionForSession(sessionResource, remoteAgentHostService.connections);
	const remoteAddress = isLocal ? undefined : agentHostConnectionsService.resolveSessionResourceIdentity(sessionResource)?.connectionAddress ?? remoteConnection?.address;

	const sources: IAgentHostLogSource[] = [];

	// 2. Existing AHP wire log(s). The setting controls logger creation, not whether historical files remain discoverable.
	const ahpLogId = isLocal ? agentHostService.clientId : remoteAddress;
	const wireFiles = await listAgentHostWireLogFiles(fileService, joinPath(environmentService.logsHome, 'ahp'), ahpLogId, services.logService);
	wireFiles.forEach((file, index) => {
		sources.push({
			id: `wire:${file.resource.toString()}`,
			label: index === 0
				? localize('agentHostLogs.wire', "AHP Log")
				: localize('agentHostLogs.wireN', "AHP Log — {0}", file.name),
			kind: AgentHostLogSourceKind.WireLog,
			isRemote: !isLocal,
			resource: file.resource,
		});
	});

	// 3. Agent host process log (output channel) + window/shared logs.
	const channelIds: string[] = [];
	if (isLocal) {
		channelIds.push(AGENT_HOST_LOG_OUTPUT_CHANNEL_ID);
	} else if (remoteAddress) {
		channelIds.push(remoteAgentHostLogOutputChannelId(remoteAddress));
	}
	channelIds.push(WINDOW_LOG_CHANNEL_ID, SHARED_PROCESS_LOG_CHANNEL_ID);
	for (const channelId of channelIds) {
		const descriptor = outputService.getChannelDescriptor(channelId);
		if (!descriptor) {
			continue;
		}
		sources.push({
			id: `channel:${channelId}`,
			label: localize('agentHostLogs.channel', "{0} (Log)", descriptor.label),
			kind: AgentHostLogSourceKind.ProcessChannel,
			isRemote: !isLocal,
			channelId,
		});
	}

	// 4. Remote agenthost.log (downloaded on demand).
	if (remoteConnection?.defaultDirectory) {
		sources.push({
			id: 'remoteProcessLog',
			label: localize('agentHostLogs.remoteProcess', "Remote Agent Host Log (agenthost.log)"),
			kind: AgentHostLogSourceKind.RemoteProcessLog,
			isRemote: true,
			remoteConnection,
		});
	}

	return sources;
}

/**
 * Reads the (bounded) content of a log source. File-backed sources are tailed
 * to at most `capBytes`; the returned {@link IAgentHostLogContent.fileResource}
 * lets callers offer an "open full file" affordance.
 */
export async function readAgentHostLogSourceContent(
	source: IAgentHostLogSource,
	services: IAgentHostLogSourceServices,
	capBytes: number = DEFAULT_RAW_LOG_VIEW_CAP_BYTES,
): Promise<IAgentHostLogContent | undefined> {
	const { fileService, outputService, textModelService, productService } = services;

	switch (source.kind) {
		case AgentHostLogSourceKind.WireLog: {
			if (!source.resource) {
				return undefined;
			}
			return readFileTail(fileService, source.resource, capBytes);
		}
		case AgentHostLogSourceKind.ProcessChannel: {
			if (!source.channelId) {
				return undefined;
			}
			const channel = outputService.getChannel(source.channelId);
			if (!channel) {
				return undefined;
			}
			const modelRef = await textModelService.createModelReference(channel.uri);
			try {
				const value = modelRef.object.textEditorModel.getValue();
				return tailString(value, capBytes);
			} finally {
				modelRef.dispose();
			}
		}
		case AgentHostLogSourceKind.RemoteProcessLog: {
			if (!source.remoteConnection) {
				return undefined;
			}
			const value = await readRemoteAgentHostLog(source.remoteConnection, productService.serverDataFolderName, fileService);
			return value === undefined ? undefined : tailString(value, capBytes);
		}
	}
}

export function getAgentHostWireLogDirectory(connection: IAgentConnection): URI | undefined {
	const directory = readAgentHostAhpLogDirectory(connection.initializeResult.get());
	return directory ? connection.resourceUris.fromAgentHost(directory) : undefined;
}

export async function listAgentHostWireLogFiles(
	fileService: IFileService,
	directory: URI,
	logId: string | undefined,
	logService: ILogService,
): Promise<{ resource: URI; name: string; mtime: number; size: number }[]> {
	if (!logId) {
		return [];
	}
	let children: IFileStatWithMetadata[] | undefined;
	try {
		children = (await fileService.resolve(directory, { resolveMetadata: true })).children;
	} catch (error) {
		if (!(error instanceof Error) || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
			logService.warn('[AgentHostLogSources] Failed to list AHP logs', directory.toString(), error);
		}
		return [];
	}
	const files = (children ?? [])
		.filter(child => child.isFile && !child.isSymbolicLink && isAhpLogFileFor(logId, child.name))
		.map(child => ({ resource: child.resource, name: child.name, mtime: child.mtime ?? 0, size: child.size }));

	// Newest first.
	return files.sort((a, b) => b.mtime - a.mtime);
}

/** Reads at most `capBytes` from the tail of a file. */
async function readFileTail(fileService: IFileService, resource: URI, capBytes: number): Promise<IAgentHostLogContent> {
	let size: number | undefined;
	try {
		size = (await fileService.resolve(resource, { resolveMetadata: true })).size;
	} catch {
		size = undefined;
	}

	if (size !== undefined && size > capBytes) {
		const content = await fileService.readFile(resource, { position: size - capBytes, length: capBytes });
		let text = content.value.toString();
		// Drop the leading partial line so the view starts on a record boundary.
		const firstNewline = text.indexOf('\n');
		if (firstNewline >= 0) {
			text = text.slice(firstNewline + 1);
		}
		return { text, totalBytes: size, truncated: true, fileResource: resource };
	}

	const content = await fileService.readFile(resource, { limits: { size: capBytes } });
	return { text: content.value.toString(), totalBytes: size, truncated: false, fileResource: resource };
}

/** Returns at most `capBytes` worth of text from the tail of a string. */
function tailString(value: string, capBytes: number): IAgentHostLogContent {
	if (value.length <= capBytes) {
		return { text: value, totalBytes: value.length, truncated: false };
	}
	let text = value.slice(value.length - capBytes);
	const firstNewline = text.indexOf('\n');
	if (firstNewline >= 0) {
		text = text.slice(firstNewline + 1);
	}
	return { text, totalBytes: value.length, truncated: true };
}

/**
 * Reads the remote agent host's `agenthost.log` from the remote machine via the
 * `vscode-agent-host://` filesystem proxy. The CLI launches the server with its
 * default data dir at `<home>/<serverDataFolderName>/data/logs/<datestamp>/`,
 * so we list the logs directory and pick the most recent date-stamped folder.
 */
export async function readRemoteAgentHostLog(
	connection: IRemoteAgentHostConnectionInfo,
	serverDataFolderName: string | undefined,
	fileService: IFileService,
): Promise<string | undefined> {
	const homePath = connection.defaultDirectory;
	if (!homePath) {
		return undefined;
	}
	const authority = agentHostAuthority(connection.address);
	// eslint-disable-next-line local/code-agent-host-uri-mapping -- addresses the remote host's log filesystem through the Agent Host filesystem provider
	const homeUri = toAgentHostUri(URI.from({ scheme: 'file', path: homePath }), authority);

	// Possible server data folder candidates. The renderer's own
	// `serverDataFolderName` (which the user is running) is the most likely
	// match, but the remote agent host may have been launched by a different
	// quality of CLI. Dev builds also append `-dev`, which won't exist on
	// any real built remote, so we strip that suffix as well.
	const candidates = new Set<string>();
	if (serverDataFolderName) {
		candidates.add(serverDataFolderName);
		if (serverDataFolderName.endsWith('-dev')) {
			candidates.add(serverDataFolderName.slice(0, -'-dev'.length));
		}
	}
	candidates.add('.vscode-server');
	candidates.add('.vscode-server-insiders');
	candidates.add('.vscode-server-oss');
	candidates.add('.vscode-server-exploration');

	// Enumerate every `<home>/<candidate>/data/logs/<datestamp>/agenthost.log`
	// across all candidates and pick the one with the newest mtime. This avoids
	// picking up a stale stable-quality folder when an insiders folder has a
	// more recent log (or vice versa).
	let best: { uri: URI; mtime: number } | undefined;
	for (const folderName of candidates) {
		const logsDirUri = joinPath(homeUri, folderName, 'data', 'logs');
		let entries;
		try {
			const stat = await fileService.resolve(logsDirUri, { resolveMetadata: true });
			entries = stat.children;
		} catch {
			continue;
		}
		if (!entries) {
			continue;
		}
		for (const dir of entries) {
			if (!dir.isDirectory) {
				continue;
			}
			const logUri = joinPath(dir.resource, 'agenthost.log');
			let logStat;
			try {
				logStat = await fileService.resolve(logUri, { resolveMetadata: true });
			} catch {
				continue;
			}
			const mtime = logStat.mtime ?? 0;
			if (!best || mtime > best.mtime) {
				best = { uri: logUri, mtime };
			}
		}
	}

	if (!best) {
		return undefined;
	}
	const content = await fileService.readFile(best.uri);
	return content.value.toString();
}
