/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IAgentMetadataSource } from './metadata.js';

/**
 * The permission kinds that carry a rendering consequence. A remote host
 * reports more kinds than these; the rest are left unrecognized so they fall
 * through to the generic tool presentation.
 */
export const enum AgentPermissionRequestKind {
	/** Execute a shell command. */
	Commands = 'commands',
	/** Read a single file. */
	Read = 'read',
	/** Write a single file. */
	Write = 'write',
	/** Open a URL. */
	Url = 'url',
}

export interface IAgentPermissionRequestMeta {
	readonly kind?: AgentPermissionRequestKind;
	readonly fileName?: string;
	readonly url?: string;
}

export function readAgentPermissionRequestMeta(_source: IAgentMetadataSource): IAgentPermissionRequestMeta {
	return {};
}

export function withPermissionDiff(meta: Record<string, unknown> | undefined, diff: string | undefined): Record<string, unknown> | undefined {
	return diff ? { ...meta, permissionRequest: { diff } } : meta;
}
